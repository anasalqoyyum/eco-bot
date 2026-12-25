import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createBot, type SlackReply } from "../src/bot.ts";
import { resolveModelSelection } from "../src/models.ts";
import { Store } from "../src/store.ts";
import type { CapabilityProvider, LaunchInput } from "../src/t3.ts";
import { parseTarget } from "../src/target.ts";
import { CONFIG, mention, stubT3, WSL } from "./fixtures.ts";

const providers: CapabilityProvider[] = [
  {
    providerInstanceId: "codex",
    driverKind: "codex",
    displayName: "Codex",
    models: [{ id: "gpt-6.2-sol", label: "GPT 6.2 Sol" }],
    constraints: [],
  },
  {
    providerInstanceId: "antigravity",
    driverKind: "antigravity",
    displayName: "Antigravity (Main)",
    models: [{ id: "gemini-4-neon", label: "Gemini Neon" }],
    constraints: [],
  },
  {
    providerInstanceId: "antigravity_personal",
    driverKind: "antigravity",
    displayName: "Antigravity (Personal)",
    models: [{ id: "gemini-4-neon", label: "Gemini Neon" }],
    constraints: [],
  },
  {
    providerInstanceId: "fx",
    driverKind: "fx",
    displayName: "fx",
    models: [{ id: "default" }],
    constraints: ["Provider instance is disabled."],
  },
];

test("parseTarget supports model syntax without breaking emails or normal prompts", () => {
  const machines = { en: "1", wsl: "2" };
  assert.deepEqual(parseTarget("@gpt-6.2-sol: hi", machines), {
    type: "request",
    model: "gpt-6.2-sol",
    prompt: "hi",
  });
  assert.deepEqual(parseTarget("wsl@gpt-6.2-sol: hi", machines), {
    type: "request",
    machine: "wsl",
    model: "gpt-6.2-sol",
    prompt: "hi",
  });
  assert.deepEqual(parseTarget("wsl/my-app@antigravity/gemini-4-neon: fix it", machines), {
    type: "request",
    machine: "wsl",
    project: "my-app",
    model: "antigravity/gemini-4-neon",
    prompt: "fix it",
  });
  assert.deepEqual(parseTarget("alice@example.com: please review", machines), {
    type: "request",
    prompt: "alice@example.com: please review",
  });
});

test("resolveModelSelection handles unique, provider-qualified, ambiguous, disabled, and missing models", () => {
  assert.deepEqual(resolveModelSelection("gpt-6.2-sol", providers, "en"), {
    ok: true,
    selection: { instanceId: "codex", model: "gpt-6.2-sol" },
  });
  assert.deepEqual(resolveModelSelection("antigravity/gemini-4-neon", providers, "en"), {
    ok: true,
    selection: { instanceId: "antigravity", model: "gemini-4-neon" },
  });

  const ambiguous = resolveModelSelection("gemini-4-neon", providers, "en");
  assert.equal(ambiguous.ok, false);
  if (!ambiguous.ok) assert.match(ambiguous.error, /antigravity\/gemini-4-neon/);

  const disabled = resolveModelSelection("default", providers, "en");
  assert.equal(disabled.ok, false);

  const unknown = resolveModelSelection("nope-1", providers, "en");
  assert.equal(unknown.ok, false);
  if (!unknown.ok) {
    assert.match(unknown.error, /not offered on \*\*en\*\*/);
    assert.match(unknown.error, /gpt-6\.2-sol/);
    assert.doesNotMatch(unknown.error, /\*\*fx\*\*/);
  }
});

test("bot launches with resolved modelSelection and rejects unknown models with offered list", async (t: TestContext) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const launches: LaunchInput[] = [];
  const replies: SlackReply[] = [];
  const t3 = stubT3({
    capabilities: async () => ({ providers }),
    launch: async (input) => {
      launches.push(input);
      return { threadId: "thread-1", projectId: "p", runId: "run-1", status: "queued" };
    },
    read: async () => ({
      thread: { status: "completed", pendingRequestCount: 0 },
      recentRuns: [],
      items: [
        {
          position: 1,
          runId: "run-1",
          type: "assistant_message",
          status: "completed",
          text: "Hello from Sol",
          textTruncated: false,
        },
      ],
      earlierPosition: null,
    }),
  });
  const bot = createBot({
    config: CONFIG,
    t3,
    store,
    reply: async (r) => replies.push(r),
    readThread: async () => [],
    log: () => {},
  });

  await bot.handle(mention("wsl@gpt-6.2-sol: say hi", { ts: "100.1" }));
  assert.equal(launches.length, 1);
  assert.equal(launches[0]?.environmentId, WSL);
  assert.deepEqual(launches[0]?.modelSelection, { instanceId: "codex", model: "gpt-6.2-sol" });
  assert.equal(replies[0]?.text, "Started on **wsl** in a new Scratch folder with `gpt-6.2-sol`.");

  await bot.handle(mention("wsl@missing-model: say hi", { ts: "100.2" }));
  assert.equal(launches.length, 1);
  assert.match(replies.at(-1)!.text, /Model "missing-model" is not offered on \*\*wsl\*\*/);
  assert.match(replies.at(-1)!.text, /gpt-6\.2-sol/);
});
