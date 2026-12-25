import { chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import * as z from "zod";
import type { SlackFile, SlackMessage } from "./slack-event.ts";
import { PendingQuestionSchema, type PendingQuestion } from "./t3.ts";

/**
 * received: saved, and the launch may or may not have reached T3 Code.
 * launched: the thread exists, and that may not be announced in Slack yet.
 * waiting: the start is announced in Slack.
 * stopping: a `stop` command is ending the run, and reports it.
 * done: the last reply is in Slack.
 */
export type Status = "received" | "launched" | "waiting" | "stopping" | "done";

const StoredFileSchema = z.object({
  id: z.string(),
  name: z.string(),
  mimetype: z.string(),
  size: z.number(),
  urlPrivateDownload: z.string().optional(),
});

export interface StoredRequest {
  readonly channel: string;
  readonly ts: string;
  readonly threadTs: string;
  /** Null after the launch, because recovery needs the text only before it. */
  readonly text: string | null;
  readonly files?: ReadonlyArray<SlackFile>;
  readonly status: Status;
  readonly machine: string | null;
  readonly project: string | null;
  readonly environmentId: string | null;
  readonly threadId: string | null;
  readonly runId: string | null;
  readonly statusTs: string | null;
  readonly statusText: string | null;
}

export type RequestKey = Pick<StoredRequest, "channel" | "ts">;

export interface Launched {
  readonly machine: string;
  readonly project: string | null;
  readonly environmentId: string;
  readonly threadId: string;
  readonly runId: string;
}

export interface SessionTarget {
  readonly channel: string;
  readonly threadTs: string;
  readonly machine: string;
  readonly environmentId: string;
  readonly threadId: string;
}

export interface StoredPendingQuestion {
  readonly channel: string;
  readonly threadTs: string;
  readonly machine: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly requestId: string;
  readonly questions: ReadonlyArray<PendingQuestion>;
}

interface RawRequestRow {
  readonly channel: string;
  readonly ts: string;
  readonly threadTs: string;
  readonly text: string | null;
  readonly files: string | null;
  readonly status: Status;
  readonly machine: string | null;
  readonly project: string | null;
  readonly environmentId: string | null;
  readonly threadId: string | null;
  readonly runId: string | null;
  readonly statusTs: string | null;
  readonly statusText: string | null;
}

function hydrateRequest(row: RawRequestRow): StoredRequest {
  const files =
    row.files === null
      ? undefined
      : z.array(StoredFileSchema).parse(JSON.parse(row.files));
  return {
    channel: row.channel,
    ts: row.ts,
    threadTs: row.threadTs,
    text: row.text,
    ...(files === undefined || files.length === 0 ? {} : { files }),
    status: row.status,
    machine: row.machine,
    project: row.project,
    environmentId: row.environmentId,
    threadId: row.threadId,
    runId: row.runId,
    statusTs: row.statusTs,
    statusText: row.statusText,
  };
}

export class Store {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS requests (
        channel TEXT NOT NULL,
        ts TEXT NOT NULL,
        threadTs TEXT NOT NULL,
        text TEXT,
        files TEXT,
        status TEXT NOT NULL,
        machine TEXT,
        project TEXT,
        environmentId TEXT,
        threadId TEXT,
        runId TEXT,
        statusTs TEXT,
        statusText TEXT,
        PRIMARY KEY (channel, ts)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS reminders (key TEXT PRIMARY KEY) STRICT;
      CREATE TABLE IF NOT EXISTS posted_runs (
        environmentId TEXT NOT NULL,
        threadId TEXT NOT NULL,
        runId TEXT NOT NULL,
        PRIMARY KEY (environmentId, threadId, runId)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pending_questions (
        channel TEXT NOT NULL,
        threadTs TEXT NOT NULL,
        machine TEXT NOT NULL,
        environmentId TEXT NOT NULL,
        threadId TEXT NOT NULL,
        requestId TEXT NOT NULL,
        questionsJson TEXT NOT NULL,
        PRIMARY KEY (channel, threadTs)
      ) STRICT;
    `);
    this.#migrateColumns();
  }

  #migrateColumns(): void {
    const columns = new Set(
      (this.#db.prepare(`PRAGMA table_info(requests)`).all() as { name: string }[]).map(
        (column) => column.name,
      ),
    );
    for (const column of ["files", "statusTs", "statusText"]) {
      if (!columns.has(column)) {
        this.#db.exec(`ALTER TABLE requests ADD COLUMN ${column} TEXT`);
      }
    }
  }

  /** False when Slack already delivered this message. */
  add({ channel, ts, threadTs, text, files }: SlackMessage): boolean {
    const serializedFiles =
      files !== undefined && files.length > 0 ? JSON.stringify(files) : null;
    const { changes } = this.#db
      .prepare(
        `INSERT INTO requests (channel, ts, threadTs, text, files, status)
         VALUES (?, ?, ?, ?, ?, 'received') ON CONFLICT DO NOTHING`,
      )
      .run(channel, ts, threadTs, text, serializedFiles);
    return changes === 1;
  }

  saveLaunch(
    { channel, ts }: RequestKey,
    launched: Launched,
    status: "launched" | "waiting" = "launched",
  ): void {
    this.#db
      .prepare(
        `UPDATE requests SET status = ?, text = NULL, files = NULL, machine = ?, project = ?,
           environmentId = ?, threadId = ?, runId = ?
         WHERE channel = ? AND ts = ?`,
      )
      .run(
        status,
        launched.machine,
        launched.project,
        launched.environmentId,
        launched.threadId,
        launched.runId,
        channel,
        ts,
      );
  }

  saveStatusMessage({ channel, ts }: RequestKey, statusTs: string, statusText: string): void {
    this.#db
      .prepare(`UPDATE requests SET statusTs = ?, statusText = ? WHERE channel = ? AND ts = ?`)
      .run(statusTs, statusText, channel, ts);
  }

  updateRunId({ channel, ts }: RequestKey, runId: string): void {
    this.#db
      .prepare(`UPDATE requests SET runId = ? WHERE channel = ? AND ts = ?`)
      .run(runId, channel, ts);
  }

  finish({ channel, ts }: RequestKey): void {
    this.#db
      .prepare(
        `UPDATE requests SET status = 'done', text = NULL, files = NULL WHERE channel = ? AND ts = ?`,
      )
      .run(channel, ts);
  }

  /** Each move applies only from its own status, because a run and a `stop` can overlap. */
  #move(keys: ReadonlyArray<RequestKey>, from: Status, to: Status): void {
    const update = this.#db.prepare(
      `UPDATE requests SET status = ? WHERE channel = ? AND ts = ? AND status = ?`,
    );
    for (const { channel, ts } of keys) update.run(to, channel, ts, from);
  }

  markAnnounced(key: RequestKey): void {
    this.#move([key], "launched", "waiting");
  }

  markStopping(keys: ReadonlyArray<RequestKey>): void {
    this.#move(keys, "launched", "stopping");
    this.#move(keys, "waiting", "stopping");
  }

  undoStopping(keys: ReadonlyArray<RequestKey>): void {
    this.#move(keys, "stopping", "waiting");
  }

  isStopping({ channel, ts }: RequestKey): boolean {
    return (
      this.#db
        .prepare(`SELECT 1 FROM requests WHERE channel = ? AND ts = ? AND status = 'stopping'`)
        .get(channel, ts) !== undefined
    );
  }

  /** The unfinished runs in this Slack thread. */
  activeRuns(channel: string, threadTs: string): (Launched & RequestKey)[] {
    return this.#db
      .prepare(
        `SELECT channel, ts, machine, project, environmentId, threadId, runId FROM requests
         WHERE channel = ? AND threadTs = ? AND status IN ('launched', 'waiting', 'stopping')
         ORDER BY ts`,
      )
      .all(channel, threadTs) as unknown as (Launched & RequestKey)[];
  }

  /** Whether another request in this Slack thread has not reached T3 Code yet. */
  isLaunching(channel: string, threadTs: string, exceptTs: string): boolean {
    return (
      this.#db
        .prepare(
          `SELECT 1 FROM requests
           WHERE channel = ? AND threadTs = ? AND ts <> ? AND status = 'received'`,
        )
        .get(channel, threadTs, exceptTs) !== undefined
    );
  }

  /** The newest request in this Slack thread that has a T3 Code thread. */
  latestSession(channel: string, threadTs: string): (Launched & { ts: string }) | undefined {
    return this.#db
      .prepare(
        `SELECT ts, machine, project, environmentId, threadId, runId FROM requests
         WHERE channel = ? AND threadTs = ? AND threadId IS NOT NULL
         ORDER BY ts DESC LIMIT 1`,
      )
      .get(channel, threadTs) as (Launched & { ts: string }) | undefined;
  }

  unfinished(): StoredRequest[] {
    const rows = this.#db
      .prepare(`SELECT * FROM requests WHERE status <> 'done' ORDER BY ts`)
      .all() as unknown as RawRequestRow[];
    return rows.map(hydrateRequest);
  }

  knownEnvironments(): string[] {
    const rows = this.#db
      .prepare(`SELECT DISTINCT environmentId FROM requests WHERE environmentId IS NOT NULL`)
      .all() as { environmentId: string }[];
    return rows.map((row) => row.environmentId);
  }

  sessionsByThreadIds(
    environmentId: string,
    threadIds: ReadonlyArray<string>,
  ): SessionTarget[] {
    if (threadIds.length === 0) return [];
    const placeholders = threadIds.map(() => "?").join(", ");
    return this.#db
      .prepare(
        `SELECT channel, threadTs, machine, environmentId, threadId
         FROM requests
         WHERE environmentId = ? AND threadId IN (${placeholders})
         GROUP BY threadId
         ORDER BY MAX(ts) DESC`,
      )
      .all(environmentId, ...threadIds) as unknown as SessionTarget[];
  }

  hasActiveRequestForThread(environmentId: string, threadId: string): boolean {
    return (
      this.#db
        .prepare(
          `SELECT 1 FROM requests
           WHERE environmentId = ? AND threadId = ? AND status <> 'done'`,
        )
        .get(environmentId, threadId) !== undefined
    );
  }

  markRunPosted(environmentId: string, threadId: string, runId: string): void {
    this.#db
      .prepare(
        `INSERT INTO posted_runs (environmentId, threadId, runId)
         VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      .run(environmentId, threadId, runId);
  }

  isRunPosted(environmentId: string, threadId: string, runId: string): boolean {
    if (
      this.#db
        .prepare(
          `SELECT 1 FROM posted_runs WHERE environmentId = ? AND threadId = ? AND runId = ?`,
        )
        .get(environmentId, threadId, runId) !== undefined
    ) {
      return true;
    }
    return (
      this.#db
        .prepare(
          `SELECT 1 FROM requests WHERE environmentId = ? AND threadId = ? AND runId = ?`,
        )
        .get(environmentId, threadId, runId) !== undefined
    );
  }

  savePendingQuestion(entry: StoredPendingQuestion): void {
    this.#db
      .prepare(
        `INSERT INTO pending_questions
           (channel, threadTs, machine, environmentId, threadId, requestId, questionsJson)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (channel, threadTs) DO UPDATE SET
           machine = excluded.machine,
           environmentId = excluded.environmentId,
           threadId = excluded.threadId,
           requestId = excluded.requestId,
           questionsJson = excluded.questionsJson`,
      )
      .run(
        entry.channel,
        entry.threadTs,
        entry.machine,
        entry.environmentId,
        entry.threadId,
        entry.requestId,
        JSON.stringify(entry.questions),
      );
  }

  pendingQuestion(channel: string, threadTs: string): StoredPendingQuestion | undefined {
    const row = this.#db
      .prepare(`SELECT * FROM pending_questions WHERE channel = ? AND threadTs = ?`)
      .get(channel, threadTs) as
      | {
          channel: string;
          threadTs: string;
          machine: string;
          environmentId: string;
          threadId: string;
          requestId: string;
          questionsJson: string;
        }
      | undefined;
    if (row === undefined) return undefined;
    return {
      channel: row.channel,
      threadTs: row.threadTs,
      machine: row.machine,
      environmentId: row.environmentId,
      threadId: row.threadId,
      requestId: row.requestId,
      questions: z.array(PendingQuestionSchema).parse(JSON.parse(row.questionsJson)),
    };
  }

  clearPendingQuestion(channel: string, threadTs: string, requestId?: string): void {
    if (requestId === undefined) {
      this.#db
        .prepare(`DELETE FROM pending_questions WHERE channel = ? AND threadTs = ?`)
        .run(channel, threadTs);
      return;
    }
    this.#db
      .prepare(
        `DELETE FROM pending_questions WHERE channel = ? AND threadTs = ? AND requestId = ?`,
      )
      .run(channel, threadTs, requestId);
  }

  wasReminded(key: string): boolean {
    return this.#db.prepare(`SELECT 1 FROM reminders WHERE key = ?`).get(key) !== undefined;
  }

  saveReminder(key: string): void {
    this.#db.prepare(`INSERT INTO reminders (key) VALUES (?)`).run(key);
  }

  close(): void {
    this.#db.close();
  }
}
