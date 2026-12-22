import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { remindOfExpiry } from "../src/reminder.ts";
import type { SlackPost } from "../src/slack.ts";
import { Store } from "../src/store.ts";

const HOUR = 60 * 60 * 1000;
const EXPIRY = Date.parse("2027-01-21T06:00:00.000Z");

function setup(t: TestContext) {
  const posts: SlackPost[] = [];
  const store = new Store(":memory:");
  t.after(() => store.close());
  let expiresAt = EXPIRY;
  const runAt = (time: number, post = async (message: SlackPost) => void posts.push(message)) =>
    remindOfExpiry({
      token: () => ({ accessToken: "secret", expiresAt: new Date(expiresAt).toISOString() }),
      store,
      userIds: ["U1"],
      post,
      now: () => time,
    });
  return { posts, runAt, renewUntil: (time: number) => (expiresAt = time) };
}

test("an hourly check reminds once a day from three days before, and once after expiry", async (t) => {
  const { posts, runAt } = setup(t);
  for (let hours = -10 * 24; hours <= 5 * 24; hours += 1) await runAt(EXPIRY + hours * HOUR);
  assert.deepEqual(
    posts.map(({ channel, text }) => [channel, /sign-in (.*?)[.,]/.exec(text)?.[1]]),
    [
      ["U1", "expires in 3 days"],
      ["U1", "expires in 2 days"],
      ["U1", "expires in 1 day"],
      ["U1", "has expired"],
    ],
  );
});

test("a new sign-in stops the reminders", async (t) => {
  const { posts, runAt, renewUntil } = setup(t);
  await runAt(EXPIRY - 60 * HOUR);
  renewUntil(EXPIRY + 27 * 24 * HOUR);
  await runAt(EXPIRY - 30 * HOUR);
  assert.equal(posts.length, 1);
});

test("a reminder that Slack did not accept is sent at the next check", async (t) => {
  const { posts, runAt } = setup(t);
  await assert.rejects(runAt(EXPIRY - HOUR, () => Promise.reject(new Error("offline"))));
  await runAt(EXPIRY - HOUR);
  assert.equal(posts.length, 1);
});
