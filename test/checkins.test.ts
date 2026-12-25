import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { SlackReply } from "../src/bot.ts";
import { pollCheckins } from "../src/checkins.ts";
import { Store } from "../src/store.ts";
import type { ReadResult } from "../src/t3.ts";
import { HUB, stubT3 } from "./fixtures.ts";

function seedThread(store: Store) {
  store.add({ channel: "D1", ts: "100.1", threadTs: "100.1", text: "check disk every minute" });
  store.saveLaunch(
    { channel: "D1", ts: "100.1" },
    { machine: "en", project: null, environmentId: HUB, threadId: "thread-sched", runId: "run-1" },
    "waiting",
  );
  store.finish({ channel: "D1", ts: "100.1" });
}

test("posts newly finished scheduled runs in order and never duplicates across restarts", async (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "eco-bot-checkins-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const dbPath = join(dir, "eco-bot.sqlite");

  const store1 = new Store(dbPath);
  seedThread(store1);

  const replies: SlackReply[] = [];
  let recentRuns = [
    { runId: "run-1", ordinal: 1, status: "completed" },
    { runId: "run-2", ordinal: 2, status: "completed" },
  ];
  const answers: Record<string, string> = {
    "run-1": "Scheduled check-in created.",
    "run-2": "Check-in #1: disk is 42% full.",
    "run-3": "Check-in #2: disk is 43% full.",
  };

  const t3 = stubT3({
    scheduledTasks: async () => [
      {
        scheduledTaskId: "task-1",
        title: "Disk check",
        enabled: true,
        projectId: "p",
        boundThreadId: "thread-sched",
        lastRunStatus: "succeeded",
      },
    ],
    read: async (): Promise<ReadResult> => ({
      thread: { status: "completed", pendingRequestCount: 0, activeRunId: null },
      recentRuns,
      items: Object.entries(answers).map(([runId, text], index) => ({
        position: index + 1,
        runId,
        type: "assistant_message",
        status: "completed",
        text,
        textTruncated: false,
      })),
      earlierPosition: null,
    }),
  });

  // First poll: run-1 is already in requests, so only run-2 is posted.
  await pollCheckins({ t3, store: store1, reply: async (r) => replies.push(r), log: () => {} });
  assert.deepEqual(replies, [
    { channel: "D1", threadTs: "100.1", text: "Check-in #1: disk is 42% full." },
  ]);

  // Simulate a bot restart by reopening the same SQLite file.
  store1.close();
  const store2 = new Store(dbPath);
  t.after(() => store2.close());

  // Polling again with the same state produces no duplicate.
  await pollCheckins({ t3, store: store2, reply: async (r) => replies.push(r), log: () => {} });
  assert.equal(replies.length, 1);

  // Second scheduled run finishes; only run-3 is posted.
  recentRuns = [...recentRuns, { runId: "run-3", ordinal: 3, status: "completed" }];
  await pollCheckins({ t3, store: store2, reply: async (r) => replies.push(r), log: () => {} });
  assert.deepEqual(
    replies.map((r) => r.text),
    ["Check-in #1: disk is 42% full.", "Check-in #2: disk is 43% full."],
  );
});

test("skips threads with active requests or pending background tasks and reports failed check-ins", async (t: TestContext) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  seedThread(store);

  const replies: SlackReply[] = [];
  let hasBackground = true;
  const t3 = stubT3({
    scheduledTasks: async () => [
      {
        scheduledTaskId: "task-1",
        title: "Disk check",
        enabled: true,
        projectId: "p",
        boundThreadId: "thread-sched",
        lastRunStatus: "failed",
      },
    ],
    read: async (): Promise<ReadResult> => ({
      thread: {
        status: "completed",
        pendingRequestCount: 0,
        activeRunId: null,
        pendingBackgroundTasks: hasBackground
          ? [{ taskId: "bg-1", kind: "subagent", description: "working" }]
          : [],
      },
      recentRuns: [{ runId: "run-2", ordinal: 2, status: "failed" }],
      items: [
        {
          position: 1,
          runId: "run-2",
          type: "error",
          status: "failed",
          text: "Command timed out",
          textTruncated: false,
        },
      ],
      earlierPosition: null,
    }),
  });

  await pollCheckins({ t3, store, reply: async (r) => replies.push(r), log: () => {} });
  assert.equal(replies.length, 0);

  hasBackground = false;
  await pollCheckins({ t3, store, reply: async (r) => replies.push(r), log: () => {} });
  assert.equal(replies.length, 1);
  assert.match(replies[0]!.text, /^Scheduled check-in failed: Command timed out/);
});
