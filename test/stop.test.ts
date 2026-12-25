import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createBot } from "../src/bot.ts";
import { Store } from "../src/store.ts";
import { T3ToolError, type T3, type WaitResult } from "../src/t3.ts";
import { CONFIG, HUB, mention, stubT3, WSL } from "./fixtures.ts";

/** One T3 Code thread that runs one request at a time, as T3 Code does. */
function fakeThread() {
  const runs: { id: string; status: string; ended: PromiseWithResolvers<void> }[] = [];
  let paused = false;
  const startNext = () => {
    if (paused || runs.some((run) => run.status === "running")) return;
    const next = runs.find((run) => run.status === "queued");
    if (next !== undefined) next.status = "running";
  };
  const add = () => {
    paused = false;
    runs.push({ id: `run-${runs.length + 1}`, status: "queued", ended: Promise.withResolvers() });
    startNext();
    return runs.at(-1)!.id;
  };
  const end = (id: string, status: string) => {
    const run = runs.find((candidate) => candidate.id === id)!;
    run.status = status;
    run.ended.resolve();
    startNext();
  };
  const t3: T3 = stubT3({
    launch: async () => ({ threadId: "t", projectId: "p", runId: add(), status: "queued" }),
    send: async () => ({ threadId: "t", runId: add(), delivery: "queued" }),
    async wait({ runId }): Promise<WaitResult> {
      const run = runs.find((candidate) => candidate.id === runId)!;
      await run.ended.promise;
      return { runId: run.id, status: run.status, timedOut: false };
    },
    async read() {
      const items = runs.map((run, position) => ({
        position,
        runId: run.id,
        type: "assistant_message",
        status: "completed",
        text: `answer of ${run.id}`,
        textTruncated: false,
      }));
      return {
        thread: { status: "", pendingRequestCount: 0 },
        recentRuns: [],
        items,
        earlierPosition: null,
      };
    },
    async stop() {
      paused = true;
      const running = runs.find((run) => run.status === "running");
      if (running === undefined) return { runId: null, status: "no_active_run" };
      end(running.id, "interrupted");
      return { runId: running.id, status: "interrupt_requested" };
    },
    queuedRuns: async () => runs.filter((run) => run.status === "queued").map((run) => run.id),
    cancelQueued: async ({ runId }) => end(runId, "cancelled"),
    links: async () => ({
      environmentId: HUB,
      links: [{ environmentId: WSL, label: "", status: "reachable", expiresAt: "" }],
    }),
    projects: async () => [],
  });
  return { t3, end, statuses: () => runs.map((run) => run.status) };
}

function setup(t: TestContext, overrides: Partial<T3> = {}, store = new Store(":memory:")) {
  t.after(() => store.close());
  const thread = fakeThread();
  Object.assign(thread.t3, overrides);
  const texts: string[] = [];
  const bot = createBot({
    config: CONFIG,
    t3: thread.t3,
    store,
    readThread: async () => [],
    reply: async ({ text }) => texts.push(text),
    log: () => {},
    sleep: async () => {},
  });
  const say = (text: string, ts: string) => bot.handle(mention(text, { ts, thread_ts: "100.0" }));
  return { ...thread, bot, store, texts, say };
}

/** Lets everything that does not wait for a run finish. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("stop ends the run and says so once", async (t) => {
  const { say, texts, statuses, store } = setup(t);
  const run = say("wsl: work", "100.1");
  await settle();
  await say("Stop", "100.2");
  await run;
  assert.deepEqual(statuses(), ["interrupted"]);
  assert.deepEqual(texts, ["Started on **wsl** in a new Scratch folder.", "Stopped the run on **wsl**."]);
  assert.deepEqual(store.unfinished(), []);
});

test("stop cancels the requests queued behind the run, and a follow-up continues the session", async (t) => {
  const { say, texts, statuses, end } = setup(t);
  const runs = [say("wsl: work", "100.1")];
  await settle();
  runs.push(say("then this", "100.2"), say("and this", "100.3"));
  await settle();
  texts.length = 0;
  await say("stop", "100.4");
  await Promise.all(runs);
  assert.deepEqual(statuses(), ["interrupted", "cancelled", "cancelled"]);
  assert.deepEqual(texts, ["Stopped the run on **wsl**. Cancelled 2 queued requests."]);

  const followUp = say("go on", "100.5");
  await settle();
  end("run-4", "completed");
  await followUp;
  assert.deepEqual(texts.slice(1), ["Continuing on **wsl**.", "answer of run-4"]);
});

test("a run that ends just before stop still posts its answer", async (t) => {
  const thread = fakeThread();
  const { say, texts } = setup(t, {
    ...thread.t3,
    stop: async () => {
      thread.end("run-1", "completed");
      return { runId: null, status: "no_active_run" };
    },
  });
  const run = say("work", "100.1");
  await settle();
  await say("stop", "100.2");
  await run;
  assert.deepEqual(texts.slice(1), ["answer of run-1"]);
});

test("a run stopped in T3 Code is reported by its own request", async (t) => {
  const { say, texts, end } = setup(t);
  const run = say("work", "100.1");
  await settle();
  end("run-1", "interrupted");
  await run;
  assert.match(texts.at(-1)!, /^The run was stopped \(interrupted\)/);
});

test("stop explains itself when there is nothing to stop", async (t) => {
  const { say, bot, texts, end } = setup(t);
  await bot.handle(mention("stop", { ts: "99.0" }));
  const run = say("work", "100.1");
  await settle();
  end("run-1", "completed");
  await run;
  await say("stop", "100.2");
  assert.match(texts[0]!, /^There is no session in this thread\./);
  assert.equal(texts.at(-1), "Nothing is running on **en**.");
});

test("a failed stop is reported, and the run still posts its answer", async (t) => {
  const { say, texts, end } = setup(t, {
    stop: () => Promise.reject(new T3ToolError("It may be offline.")),
  });
  const run = say("work", "100.1");
  await settle();
  await say("stop", "100.2");
  end("run-1", "completed");
  await run;
  assert.deepEqual(texts.slice(1), [
    "I could not stop the session on **en**: It may be offline.",
    "answer of run-1",
  ]);
});

test("a restart in the middle of a stop finishes it and says so once", async (t) => {
  const { texts, bot, store, t3 } = setup(t);
  const { runId } = await t3.launch({
    title: "",
    message: "",
    runtimeMode: "auto",
    clientRequestId: "",
  });
  const run = { channel: "C1", ts: "100.1" };
  store.add({ ...run, threadTs: "100.0", text: "work" });
  store.saveLaunch(run, {
    machine: "en",
    project: null,
    environmentId: HUB,
    threadId: "t",
    runId: runId!,
  });
  store.markStopping([run]);
  store.add({ channel: "C1", ts: "100.2", threadTs: "100.0", text: "stop" });
  await bot.recover();
  assert.deepEqual(texts, ["Stopped the run on **en**."]);
  assert.deepEqual(store.unfinished(), []);
});
