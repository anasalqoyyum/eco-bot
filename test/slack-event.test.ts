import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptEvent } from "../src/slack-event.ts";
import { ALLOWED, mention } from "./fixtures.ts";

const accept = (payload: unknown) => acceptEvent(payload, ALLOWED);

test("accepts a mention from an allowed user and removes the bot's name", () => {
  assert.deepEqual(accept(mention("<@UBOT> wsl: hi")), {
    channel: "C1",
    ts: "100.1",
    threadTs: "100.1",
    text: "wsl: hi",
  });
});

test("accepts a direct message", () => {
  const payload = mention("hi", { type: "message", channel_type: "im", channel: "D1" });
  assert.equal(accept(payload)?.channel, "D1");
});

for (const [name, payload] of [
  ["another workspace", { ...mention("hi"), team_id: "TOTHER" }],
  ["an unlisted user", mention("hi", { user: "UOTHER" })],
  ["a bot", mention("hi", { bot_id: "B1" })],
  ["an edited message", mention("hi", { type: "message", channel_type: "im", subtype: "message_changed" })],
  ["a channel message without a mention", mention("hi", { type: "message", channel_type: "channel" })],
  ["an event without a user", mention("hi", { user: undefined })],
  ["something that is not an event", { type: "hello" }],
] as const) {
  test(`ignores ${name}`, () => assert.equal(accept(payload), undefined));
}

test("restores the text Slack rewrote", () => {
  const text = "<@UBOT> en/<http://site.dev|site.dev>: is 1 &lt; 2 &amp;&amp; <https://a.b/c?d=1> ok, <@UALICE>";
  assert.equal(accept(mention(text))?.text, "en/site.dev: is 1 < 2 && https://a.b/c?d=1 ok, <@UALICE>");
});
