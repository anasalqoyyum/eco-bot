import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { configPath } from "../src/config.ts";
import { acquireLock } from "../src/lock.ts";

test("a second copy cannot start until the first one ends", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "eco-bot-"));
  t.after(() => rmSync(directory, { recursive: true }));
  const path = join(directory, "eco-bot.lock");
  const first = acquireLock(path);
  assert.throws(() => acquireLock(path), /Another copy of eco-bot is running/);
  first.release();
  acquireLock(path).release();
});

test("the configuration is next to slack.env unless ECO_BOT_CONFIG names another file", () => {
  assert.equal(configPath({ XDG_CONFIG_HOME: "/x" }), "/x/eco-bot/config.json");
  assert.equal(configPath({ XDG_CONFIG_HOME: "/x", ECO_BOT_CONFIG: "/y.json" }), "/y.json");
});
