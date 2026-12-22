import assert from "node:assert/strict";
import { test } from "node:test";
import { withThreadContext } from "../src/thread-context.ts";

const message = (ts: string, text: string) => ({
  ts,
  author: { type: "other", id: "U1" } as const,
  text,
});

test("a prompt without earlier messages stays as it is", () => {
  assert.equal(withThreadContext("hi", [], "9.1"), "hi");
});

test("a very long thread keeps its start and its newest messages, within T3 Code's limit", () => {
  const middle = Array.from({ length: 100 }, (_, index) => message(`${index}`, `m${index} ${"x".repeat(2000)}`));
  const prompt = withThreadContext("hi", [message("0", `start ${"y".repeat(60_000)}`), ...middle], "9.1");
  assert.ok(prompt.length < 60_000);
  assert.match(prompt, /start y+\n\n\[The rest of this message was left out\.\]\n\n\[\d+ messages were left out here\.\]/);
  assert.match(prompt, /m99 x+\n<\/slack-thread-9-1>$/);
  assert.doesNotMatch(prompt, /m0 /);
});
