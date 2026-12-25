import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createBot } from "../src/bot.ts";
import { createProgressUpdater, describeRunProgress, formatDuration } from "../src/progress.ts";
import type { SlackUpdate } from "../src/slack.ts";
import { Store } from "../src/store.ts";
import type { ReadResult, WaitResult } from "../src/t3.ts";
import { CONFIG, mention, stubT3 } from "./fixtures.ts";

test("formatDuration and describeRunProgress summarize run activity concisely", () => {
  assert.equal(formatDuration(12_000), "12s");
  assert.equal(formatDuration(95_000), "1m 35s");
  assert.equal(formatDuration(3_720_000), "1h 2m");

  const read: ReadResult = {
    thread: { status: "running", pendingRequestCount: 0 },
    recentRuns: [],
    items: [
      {
        position: 2,
        runId: "run-1",
        type: "command_execution",
        status: "running",
        commandDescription: "Run pnpm test",
        text: "secret output that must not appear",
        textTruncated: false,
      },
    ],
    earlierPosition: null,
  };
  assert.equal(describeRunProgress(read, "run-1", 65_000), "Run pnpm test (1m 5s).");
});

test("createProgressUpdater rate limits updates across concurrent runs and deduplicates text", async () => {
  let clock = 0;
  const edits: SlackUpdate[] = [];
  const updater = createProgressUpdater({
    update: async (msg) => {
      edits.push(msg);
    },
    log: () => {},
    minGlobalGapMs: 5_000,
    minRunGapMs: 15_000,
    now: () => clock,
  });

  // First edit goes through.
  assert.equal(await updater.edit({ channel: "C1", ts: "1" }, "Working (5s)"), true);
  // Second run within global gap is throttled.
  clock = 2_000;
  assert.equal(await updater.edit({ channel: "C1", ts: "2" }, "Working (2s)"), false);
  // After global gap, second run updates.
  clock = 6_000;
  assert.equal(await updater.edit({ channel: "C1", ts: "2" }, "Working (6s)"), true);
  // Same run within per-run gap is throttled.
  clock = 12_000;
  assert.equal(await updater.edit({ channel: "C1", ts: "1" }, "Working (12s)"), false);
  // After per-run gap, first run updates again.
  clock = 20_000;
  assert.equal(await updater.edit({ channel: "C1", ts: "1" }, "Working (20s)"), true);
  // Identical text is skipped even with force.
  assert.equal(await updater.edit({ channel: "C1", ts: "1" }, "Working (20s)", { force: true }), false);
  assert.equal(edits.length, 3);
});

test("bot updates the start message in place during a long run and restores it when done", async (t: TestContext) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  let clock = 0;
  const updates: SlackUpdate[] = [];
  const waits: WaitResult[] = [
    { runId: "run-1", status: "running", timedOut: true },
    { runId: "run-1", status: "running", timedOut: true },
    { runId: "run-1", status: "completed", timedOut: false },
  ];

  const t3 = stubT3({
    wait: async () => {
      clock += 20_000;
      return waits.shift()!;
    },
    read: async ({ view }): Promise<ReadResult> =>
      view === "activity"
        ? {
            thread: { status: "running", pendingRequestCount: 0 },
            recentRuns: [],
            items: [
              {
                position: 1,
                runId: "run-1",
                type: "command_execution",
                status: "running",
                commandDescription: "Running test suite",
                text: "",
                textTruncated: false,
              },
            ],
            earlierPosition: null,
          }
        : {
            thread: { status: "completed", pendingRequestCount: 0 },
            recentRuns: [],
            items: [
              {
                position: 2,
                runId: "run-1",
                type: "assistant_message",
                status: "completed",
                text: "All green.",
                textTruncated: false,
              },
            ],
            earlierPosition: null,
          },
  });

  const bot = createBot({
    config: CONFIG,
    t3,
    store,
    reply: async () => "500.1",
    update: async (msg) => {
      updates.push(msg);
    },
    readThread: async () => [],
    log: () => {},
    now: () => clock,
  });

  await bot.handle(mention("run the suite"));
  assert.equal(updates.length, 3);
  assert.equal(updates[0]?.ts, "500.1");
  assert.match(updates[0]!.text, /Running test suite \(20s\)/);
  assert.match(updates[1]!.text, /Running test suite \(40s\)/);
  assert.equal(updates[2]?.text, "Started on **en** in a new Scratch folder.");
});
