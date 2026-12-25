import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createBot, type SlackReply } from "../src/bot.ts";
import { formatPendingQuestions, parseQuestionAnswers } from "../src/questions.ts";
import { Store } from "../src/store.ts";
import type { PendingQuestion, ReadResult, WaitResult } from "../src/t3.ts";
import { CONFIG, HUB, mention, stubT3 } from "./fixtures.ts";

const singleQuestion: PendingQuestion = {
  id: "q1",
  header: "Color",
  question: "Pick a color",
  options: [
    { label: "Red", description: "Warm primary" },
    { label: "Blue", description: "Cool primary", value: "blue_val" },
  ],
};

const multiQuestion: PendingQuestion = {
  id: "q2",
  header: "Tags",
  question: "Pick tags",
  multiSelect: true,
  allowCustomAnswer: false,
  options: [
    { label: "Fast", description: "" },
    { label: "Small", description: "" },
    { label: "Safe", description: "" },
  ],
};

test("formats and parses single, multi-select, and multi-question answers", () => {
  const formatted = formatPendingQuestions([singleQuestion], "https://app.t3.codes/t");
  assert.match(formatted, /\*\*Color\*\*: Pick a color/);
  assert.match(formatted, /1\. \*\*Red\*\*: Warm primary/);
  assert.match(formatted, /2\. \*\*Blue\*\*: Cool primary/);

  assert.deepEqual(parseQuestionAnswers("1", [singleQuestion]), { ok: true, answers: { q1: "Red" } });
  assert.deepEqual(parseQuestionAnswers("2.", [singleQuestion]), {
    ok: true,
    answers: { q1: "blue_val" },
  });
  assert.deepEqual(parseQuestionAnswers("green", [singleQuestion]), {
    ok: true,
    answers: { q1: "green" },
  });
  assert.deepEqual(parseQuestionAnswers("1, 3", [multiQuestion]), {
    ok: true,
    answers: { q2: ["Fast", "Safe"] },
  });
  assert.equal(parseQuestionAnswers("nope", [multiQuestion]).ok, false);
  assert.deepEqual(parseQuestionAnswers("2\n1, 2", [singleQuestion, multiQuestion]), {
    ok: true,
    answers: { q1: "blue_val", q2: ["Fast", "Small"] },
  });
  assert.equal(parseQuestionAnswers("only one line", [singleQuestion, multiQuestion]).ok, false);
});

test("posts pending question in Slack and sends reply back through t3_pending_request", async (t: TestContext) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const replies: SlackReply[] = [];
  const responded: { requestId: string; answers: Record<string, string | string[]> }[] = [];
  const answered = Promise.withResolvers<void>();
  let waitCalls = 0;

  const t3 = stubT3({
    wait: async (): Promise<WaitResult> => {
      waitCalls += 1;
      if (waitCalls === 1) return { runId: "run-1", status: "running", timedOut: true };
      await answered.promise;
      return { runId: "run-1", status: "completed", timedOut: false };
    },
    read: async ({ view }): Promise<ReadResult> =>
      view === "activity"
        ? {
            thread: {
              status: "running",
              pendingRequestCount: 1,
              pendingQuestionRequestIds: ["req-1"],
            },
            recentRuns: [],
            items: [],
            earlierPosition: null,
          }
        : {
            thread: { status: "completed", pendingRequestCount: 0 },
            recentRuns: [],
            items: [
              {
                position: 1,
                runId: "run-1",
                type: "assistant_message",
                status: "completed",
                text: "You picked Blue.",
                textTruncated: false,
              },
            ],
            earlierPosition: null,
          },
    readPendingQuestion: async ({ requestId }) => ({ requestId, questions: [singleQuestion] }),
    respondPendingQuestion: async ({ requestId, answers }) => {
      responded.push({ requestId, answers });
      answered.resolve();
    },
  });

  const bot = createBot({
    config: CONFIG,
    t3,
    store,
    reply: async (r) => replies.push(r),
    readThread: async () => [],
    log: () => {},
  });

  const firstRun = bot.handle(mention("en: ask me a color", { ts: "100.1" }));
  while (store.pendingQuestion("C1", "100.1") === undefined) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.match(replies[1]!.text, /Pick a color/);
  assert.match(replies[1]!.text, /2\. \*\*Blue\*\*/);

  await bot.handle(mention("2", { ts: "100.2", thread_ts: "100.1" }));
  await firstRun;

  assert.deepEqual(responded, [{ requestId: "req-1", answers: { q1: "blue_val" } }]);
  assert.equal(store.pendingQuestion("C1", "100.1"), undefined);
  assert.equal(replies.some((r) => r.text === "Sent your answer to **en**."), true);
  assert.equal(replies.at(-1)?.text, "You picked Blue.");
  assert.equal(HUB.length > 0, true);
});
