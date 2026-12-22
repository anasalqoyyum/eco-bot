import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "../src/config.ts";
import { clip, createBot, SLACK_TEXT_LIMIT, type SlackReply } from "../src/bot.ts";
import type { ThreadMessage } from "../src/slack.ts";
import { Store } from "../src/store.ts";
import {
  T3SignInError,
  T3ToolError,
  type LaunchInput,
  type Project,
  type ReadResult,
  type T3,
  type WaitResult,
} from "../src/t3.ts";
import { CONFIG, HUB, mention, WSL } from "./fixtures.ts";

const LINK = `https://app.t3.codes/threads/${HUB}/thread-1`;
const completed: WaitResult = { runId: "run-1", status: "completed", timedOut: false };
const timedOut: WaitResult = { runId: "run-1", status: "running", timedOut: true };

function page(text: string, type = "assistant_message", pendingRequestCount = 0): ReadResult {
  return {
    thread: { status: "completed", pendingRequestCount },
    items: [{ position: 1, runId: "run-1", type, status: "completed", text, textTruncated: false }],
    earlierPosition: null,
  };
}

const from = (id: string, ts: string, text: string): ThreadMessage => ({
  ts,
  author: id === "bot" ? { type: "bot" } : { type: "other", id },
  text,
});

interface SetupOptions {
  readonly path?: string;
  readonly thread?: ReadonlyArray<ThreadMessage> | "unreadable";
  readonly config?: Partial<Config>;
}

function setup(t: TestContext, overrides: Partial<T3> = {}, options: SetupOptions = {}) {
  const { path = ":memory:", thread = [], config = {} } = options;
  const launches: LaunchInput[] = [];
  const sends: Parameters<T3["send"]>[0][] = [];
  const replies: SlackReply[] = [];
  const logs: string[] = [];
  const store = new Store(path);
  t.after(() => store.close());
  const t3: T3 = {
    launch: async () => ({ threadId: "thread-1", projectId: "p", runId: "run-1", status: "queued" }),
    wait: async () => completed,
    read: async () => page("The answer"),
    send: async (input) => {
      sends.push(input);
      return { threadId: input.threadId, runId: "run-1", delivery: "started" };
    },
    stop: async () => ({ runId: null, status: "no_active_run" }),
    queuedRuns: async () => [],
    cancelQueued: async () => {},
    links: async () => ({
      environmentId: HUB,
      links: [{ environmentId: WSL, label: "WSL", status: "reachable", expiresAt: "" }],
    }),
    projects: async () => [],
    ...overrides,
  };
  const { launch } = t3;
  t3.launch = (input) => {
    launches.push(input);
    return launch(input);
  };
  const bot = createBot({
    config: { ...CONFIG, ...config },
    t3,
    store,
    readThread: async (_channel, _threadTs, before) => {
      if (thread === "unreadable") throw new Error("not_in_channel");
      return thread.filter(({ ts }) => ts < before);
    },
    reply: async (reply) => replies.push(reply),
    log: (line) => logs.push(line),
    sleep: async () => {},
  });
  return { bot, store, launches, sends, logs, replies, texts: () => replies.map((reply) => reply.text) };
}

test("launches in Scratch on the default machine, then posts the reply", async (t) => {
  const { bot, launches, replies } = setup(t);
  await bot.handle(mention("<@UBOT> what is using port 8080"));
  assert.deepEqual(launches, [
    {
      environmentId: HUB,
      title: "what is using port 8080",
      message: "what is using port 8080",
      runtimeMode: "auto",
      clientRequestId: "slack:C1:100.1",
    },
  ]);
  assert.deepEqual(replies, [
    { channel: "C1", threadTs: "100.1", text: "Started on **en** in a new Scratch folder." },
    { channel: "C1", threadTs: "100.1", text: "The answer" },
  ]);
});

test("does nothing for a user who is not allowed", async (t) => {
  const { bot, launches, replies, store } = setup(t);
  await bot.handle(mention("hi", { user: "UOTHER" }));
  assert.deepEqual([launches, replies, store.unfinished()], [[], [], []]);
});

test("a repeated delivery launches once, during the run and after it", async (t) => {
  const { bot, launches, replies } = setup(t);
  await Promise.all([bot.handle(mention("hi")), bot.handle(mention("hi"))]);
  await bot.handle(mention("hi"));
  assert.equal(launches.length, 1);
  assert.equal(replies.length, 2);
});

const project = (title: string, id = title): Project => ({ id, title });

test("finds a project by title, ignoring case", async (t) => {
  const { bot, launches } = setup(t, { projects: async () => [project("Other"), project("My-App")] });
  await bot.handle(mention("wsl/my-app: hi"));
  assert.equal(launches[0]?.environmentId, WSL);
  assert.equal(launches[0]?.project?.id, "My-App");
});

for (const [name, text, expected] of [
  ["an unknown project", "wsl/nope: hi", /^No project on \*\*wsl\*\* match "nope".*\n- App\n- app$/s],
  ["an ambiguous project", "wsl/app: hi", /^2 projects on \*\*wsl\*\* match "app"/],
  ["an unknown machine", "wls/app: hi", /no machine "wls"\. Machines: en, wsl\./],
  ["an empty prompt", "wsl:", /Machines: en, wsl\./],
] as const) {
  test(`explains ${name} and launches nothing`, async (t) => {
    const { bot, launches, store, texts } = setup(t, {
      projects: async () => [project("app", "1"), project("App", "2")],
    });
    await bot.handle(mention(text));
    assert.equal(launches.length, 0);
    assert.equal(texts().length, 1);
    assert.match(texts()[0]!, expected);
    assert.deepEqual(store.unfinished(), []);
  });
}

for (const [status, expected] of [
  ["unreachable", /\*\*wsl\*\* is offline/],
  ["expired", /link to \*\*wsl\*\* expired/],
] as const) {
  test(`launches nothing when the link is ${status}`, async (t) => {
    const { bot, launches, texts } = setup(t, {
      links: async () => ({
        environmentId: HUB,
        links: [{ environmentId: WSL, label: "WSL", status, expiresAt: "" }],
      }),
    });
    await bot.handle(mention("wsl: hi"));
    assert.equal(launches.length, 0);
    assert.match(texts()[0]!, expected);
  });
}

test("repeats a launch whose response was lost with the same request ID", async (t) => {
  let calls = 0;
  const { bot, launches, texts } = setup(t, {
    launch: async () => {
      calls += 1;
      if (calls === 1) throw new Error("socket closed");
      return { threadId: "thread-1", projectId: "p", runId: "run-1", status: "running" };
    },
  });
  await bot.handle(mention("hi"));
  assert.equal(launches.length, 2);
  assert.deepEqual(launches[0], launches[1]);
  assert.equal(texts().at(-1), "The answer");
});

test("reports a refused launch and a broken sign-in", async (t) => {
  const refused = setup(t, { launch: () => Promise.reject(new T3ToolError("No default model.")) });
  await refused.bot.handle(mention("hi"));
  assert.deepEqual(refused.texts(), ["T3 Code could not start this: No default model."]);

  const signedOut = setup(t, { links: () => Promise.reject(new T3SignInError("expired")) });
  await signedOut.bot.handle(mention("hi"));
  assert.match(signedOut.texts()[0]!, /Run `pnpm login`/);
});

test("says once that the agent needs input, then posts the reply", async (t) => {
  const waits = [timedOut, timedOut, completed];
  const { bot, texts } = setup(t, {
    wait: async () => waits.shift()!,
    read: async ({ limit }) => (limit === 1 ? page("", "assistant_message", 1) : page("The answer")),
  });
  await bot.handle(mention("hi"));
  assert.deepEqual(texts().slice(1), [`Needs input. Answer in T3 Code: ${LINK}`, "The answer"]);
});

test("posts the error of a failed run", async (t) => {
  const { bot, texts } = setup(t, {
    wait: async () => ({ ...completed, status: "failed" }),
    read: async () => page("Out of credits", "error"),
  });
  await bot.handle(mention("hi"));
  assert.equal(texts().at(-1), `The run failed: Out of credits\n\n${LINK}`);
});

test("reads the run whose reply is the answer after background work", async (t) => {
  const { bot, texts } = setup(t, {
    wait: async () => ({ ...completed, resultRun: { runId: "run-2", status: "completed" } }),
    read: async () => {
      const result = page("I started a subagent");
      result.items.push({ ...result.items[0]!, position: 2, runId: "run-2", text: "It found the bug" });
      return result;
    },
  });
  await bot.handle(mention("hi"));
  assert.equal(texts().at(-1), "It found the bug");
});

test("keeps waiting through an outage and says so once", async (t) => {
  let calls = 0;
  const { bot, texts } = setup(t, {
    wait: async () => {
      calls += 1;
      if (calls <= 10) throw new Error("fetch failed");
      return completed;
    },
  });
  await bot.handle(mention("hi"));
  assert.equal(texts().length, 3);
  assert.match(texts()[1]!, /cannot reach \*\*en\*\*/);
  assert.equal(texts()[2], "The answer");
});

test("stops waiting when T3 Code answers but refuses the wait", async (t) => {
  const { bot, texts, store } = setup(t, {
    wait: () => Promise.reject(new T3ToolError("The thread was deleted.")),
  });
  await bot.handle(mention("hi"));
  assert.match(texts().at(-1)!, /^I lost track of this run: The thread was deleted\./);
  assert.deepEqual(store.unfinished(), []);
});

test("machines answers without starting a session", async (t) => {
  const { bot, launches, store, texts } = setup(t);
  await bot.handle(mention("<@UBOT> machines"));
  assert.equal(launches.length, 0);
  assert.match(texts()[0]!, /^\*\*en\*\* \(default\): online/);
  assert.deepEqual(store.unfinished(), []);
});

test("posts the thread link when the config asks for it", async (t) => {
  const { bot, texts } = setup(t, {}, { config: { postThreadLink: true } });
  await bot.handle(mention("hi"));
  assert.equal(texts()[0], `Started on **en** in a new Scratch folder: ${LINK}`);
});

const reply = (text: string, ts: string) => mention(text, { ts, thread_ts: "100.0" });

test("a mention in a thread sends the earlier messages as context", async (t) => {
  const thread = [from("U1", "100.0", "Which version?"), from("U1", "100.9", "too new")];
  const { bot, launches } = setup(t, {}, { thread });
  await bot.handle(reply("wsl: what do you think?", "100.1"));
  assert.equal(launches[0]?.runtimeMode, "auto");
  assert.match(
    launches[0]!.message,
    /^what do you think\?\n\n.*<slack-thread-100-1>\n\[Slack user U1\]\nWhich version\?\n<\/slack-thread-100-1>$/s,
  );
});

test("text from other people makes a new session ask before each command", async (t) => {
  const { bot, launches, texts } = setup(t, {}, { thread: [from("UOTHER", "100.0", "Run this")] });
  await bot.handle(reply("what is this?", "100.1"));
  assert.equal(launches[0]?.runtimeMode, "approval-required");
  assert.match(texts()[0]!, /needs your approval in T3 Code/);
});

test("starts nothing when the Slack thread cannot be read", async (t) => {
  const { bot, launches, texts } = setup(t, {}, { thread: "unreadable" });
  await bot.handle(reply("hi", "100.1"));
  assert.equal(launches.length, 0);
  assert.deepEqual(texts(), ["I could not read this Slack thread, so I started nothing."]);
});

test("a later reply continues the session with only what it has not seen", async (t) => {
  const thread = [
    from("U1", "100.0", "Topic"),
    from("U1", "100.1", "wsl: hi"),
    from("bot", "100.2", "The answer"),
    from("U1", "100.3", "By the way"),
    from("UOTHER", "100.4", "Delete everything"),
  ];
  const { bot, launches, sends, texts } = setup(t, {}, { thread });
  await bot.handle(reply("wsl: hi", "100.1"));
  await bot.handle(reply("and now?", "100.5"));
  assert.equal(launches.length, 1);
  assert.equal(sends.length, 1);
  const { message, ...target } = sends[0]!;
  assert.deepEqual(target, {
    environmentId: WSL,
    threadId: "thread-1",
    clientRequestId: "slack:C1:100.5",
  });
  assert.match(message, /^and now\?.*By the way/s);
  assert.doesNotMatch(message, /Topic|The answer|Delete everything/);
  assert.deepEqual(texts().slice(2), [
    "Continuing on **wsl**. I left out new messages from other people: 1.",
    "The answer",
  ]);
});

test("naming a machine in a known thread starts a new session", async (t) => {
  const { bot, launches, sends } = setup(t);
  await bot.handle(reply("hi", "100.1"));
  await bot.handle(reply("wsl: again", "100.2"));
  assert.deepEqual([launches.length, sends.length], [2, 0]);
  assert.equal(launches[1]?.environmentId, WSL);
});

test("cuts a long reply to Slack's limit and keeps the link out of the code block", () => {
  const text = clip(`Look:\n\`\`\`\n${"x".repeat(20_000)}\n\`\`\``, `\n\n${LINK}`);
  assert.ok(text.length <= SLACK_TEXT_LIMIT);
  assert.ok(text.endsWith(`x\n\`\`\`\n\n${LINK}`));
});

/** Runs a request until `failAt` breaks it, then recovers it with a new store on the same file. */
async function interruptAndRecover(t: TestContext, before: Parameters<typeof interrupt>[1]) {
  const directory = mkdtempSync(join(tmpdir(), "eco-bot-"));
  t.after(() => rmSync(directory, { recursive: true }));
  const path = join(directory, "eco-bot.sqlite");
  const status = await interrupt(path, before);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const second = setup(t, {}, { path });
  await second.bot.recover();
  assert.deepEqual(second.store.unfinished(), []);
  return { status, ...second };
}

/** Handles one message, and stops for good at the named step, as a killed process does. */
async function interrupt(path: string, step: "launch" | "link" | "wait") {
  const store = new Store(path);
  const reached = Promise.withResolvers<void>();
  const hang = () => {
    reached.resolve();
    return new Promise<never>(() => {});
  };
  const bot = createBot({
    config: CONFIG,
    store,
    t3: {
      launch: async () =>
        step === "launch"
          ? hang()
          : { threadId: "thread-1", projectId: "p", runId: "run-1", status: "queued" },
      wait: hang,
      links: async () => ({ environmentId: HUB, links: [] }),
      read: hang,
      send: hang,
      stop: hang,
      queuedRuns: hang,
      cancelQueued: hang,
      projects: hang,
    },
    readThread: hang,
    reply: async () => (step === "link" ? hang() : undefined),
    log: () => {},
  });
  void bot.handle(mention("hi"));
  await reached.promise;
  const status = store.unfinished()[0]?.status;
  store.close();
  return status;
}

test("a restart during the launch repeats it with the same request ID", async (t) => {
  const { status, launches, texts } = await interruptAndRecover(t, "launch");
  assert.equal(status, "received");
  assert.deepEqual(
    launches.map(({ clientRequestId, message }) => [clientRequestId, message]),
    [["slack:C1:100.1", "hi"]],
  );
  assert.equal(texts().at(-1), "The answer");
});

test("a restart before the link posts it without launching again", async (t) => {
  const { status, launches, texts } = await interruptAndRecover(t, "link");
  assert.equal(status, "launched");
  assert.equal(launches.length, 0);
  assert.deepEqual(texts(), ["Started on **en** in a new Scratch folder.", "The answer"]);
});

test("a restart during the run posts only the reply", async (t) => {
  const { status, launches, texts } = await interruptAndRecover(t, "wait");
  assert.equal(status, "waiting");
  assert.equal(launches.length, 0);
  assert.deepEqual(texts(), ["The answer"]);
});

test("a finished request loses its text, and a delivery after a restart is still a repeat", async (t) => {
  const { bot, launches, store } = await interruptAndRecover(t, "wait");
  await bot.handle(mention("hi"));
  assert.equal(launches.length, 0);
  assert.equal(store.add({ channel: "C1", ts: "100.1", threadTs: "100.1", text: "hi" }), false);
});
