import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readRedirect, SignInRefused } from "../src/login.ts";
import { readToken, saveToken } from "../src/state.ts";

const address = (query: string) => `http://127.0.0.1:1234/callback?${query}`;

test("reads the code from a pasted address", () => {
  assert.deepEqual(readRedirect(` ${address("code=abc&state=s&iss=http%3A%2F%2Flocalhost")}\n`, "s"), {
    code: "abc",
    iss: "http://localhost",
  });
});

test("refuses an address from another sign-in, and a denied approval", () => {
  assert.throws(() => readRedirect(address("code=abc&state=other"), "s"), /another sign-in/);
  assert.throws(() => readRedirect(address("code=abc"), "s"), /another sign-in/);
  assert.throws(() => readRedirect("abc", "s"), /not a URL/);
  assert.throws(() => readRedirect(address("error=access_denied&state=s"), "s"), SignInRefused);
});

test("only the owner can read the saved token", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "eco-bot-"));
  t.after(() => rmSync(directory, { recursive: true }));
  assert.equal(readToken(directory), undefined);
  writeFileSync(join(directory, "t3-token.json.tmp"), "", { mode: 0o644 });
  const token = { accessToken: "secret", expiresAt: "2027-01-21T00:00:00.000Z" };
  assert.equal(statSync(saveToken(token, directory)).mode & 0o777, 0o600);
  assert.deepEqual(readToken(directory), token);
});
