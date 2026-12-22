import { chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SlackMessage } from "./slack-event.ts";

/**
 * received: saved, and the launch may or may not have reached T3 Code.
 * launched: the thread exists, and that may not be announced in Slack yet.
 * waiting: the start is announced in Slack.
 * stopping: a `stop` command is ending the run, and reports it.
 * done: the last reply is in Slack.
 */
export type Status = "received" | "launched" | "waiting" | "stopping" | "done";

export interface StoredRequest {
  readonly channel: string;
  readonly ts: string;
  readonly threadTs: string;
  /** Null after the launch, because recovery needs the text only before it. */
  readonly text: string | null;
  readonly status: Status;
  readonly machine: string | null;
  readonly project: string | null;
  readonly environmentId: string | null;
  readonly threadId: string | null;
  readonly runId: string | null;
}

export type RequestKey = Pick<StoredRequest, "channel" | "ts">;

export interface Launched {
  readonly machine: string;
  readonly project: string | null;
  readonly environmentId: string;
  readonly threadId: string;
  readonly runId: string;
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
        status TEXT NOT NULL,
        machine TEXT,
        project TEXT,
        environmentId TEXT,
        threadId TEXT,
        runId TEXT,
        PRIMARY KEY (channel, ts)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS reminders (key TEXT PRIMARY KEY) STRICT;
    `);
  }

  /** False when Slack already delivered this message. */
  add({ channel, ts, threadTs, text }: SlackMessage): boolean {
    const { changes } = this.#db
      .prepare(
        `INSERT INTO requests (channel, ts, threadTs, text, status)
         VALUES (?, ?, ?, ?, 'received') ON CONFLICT DO NOTHING`,
      )
      .run(channel, ts, threadTs, text);
    return changes === 1;
  }

  saveLaunch(
    { channel, ts }: RequestKey,
    launched: Launched,
    status: "launched" | "waiting" = "launched",
  ): void {
    this.#db
      .prepare(
        `UPDATE requests SET status = ?, text = NULL, machine = ?, project = ?,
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

  finish({ channel, ts }: RequestKey): void {
    this.#db
      .prepare(`UPDATE requests SET status = 'done', text = NULL WHERE channel = ? AND ts = ?`)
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
    return this.#db
      .prepare(`SELECT * FROM requests WHERE status <> 'done' ORDER BY ts`)
      .all() as unknown as StoredRequest[];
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
