import { chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SlackMessage } from "./slack-event.ts";

/**
 * received: saved, and the launch may or may not have reached T3 Code.
 * launched: the thread exists, and its link may not be in Slack yet.
 * waiting: the link is in Slack.
 * done: the last reply is in Slack.
 */
export type Status = "received" | "launched" | "waiting" | "done";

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

  setStatus({ channel, ts }: RequestKey, status: "waiting" | "done"): void {
    this.#db
      .prepare(`UPDATE requests SET status = ?, text = NULL WHERE channel = ? AND ts = ?`)
      .run(status, channel, ts);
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
