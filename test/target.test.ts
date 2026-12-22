import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTarget } from "../src/target.ts";

const machines = { en: "1", wsl: "2", real: "3", "real-wsl": "4" };
const parse = (text: string) => parseTarget(text, machines);
const request = (machine: string | undefined, prompt: string, project?: string) => ({
  type: "request",
  ...(machine === undefined ? {} : { machine }),
  prompt,
  ...(project === undefined ? {} : { project }),
});

for (const [name, text, expected] of [
  ["alias and project", "wsl/my-app: fix the test", request("wsl", "fix the test", "my-app")],
  ["alias only", "real: what is using port 8080", request("real", "what is using port 8080")],
  ["alias that contains another alias", "real-wsl: hi", request("real-wsl", "hi")],
  ["no target", "compare Bun and Node", request(undefined, "compare Bun and Node")],
  ["alias without a colon", "real quick, what is DNS", request(undefined, "real quick, what is DNS")],
  ["alias inside a sentence", "for real: do it", request(undefined, "for real: do it")],
  ["other text before a colon", "Question: why", request(undefined, "Question: why")],
  ["a URL", "https://example.com/a: summarize", request(undefined, "https://example.com/a: summarize")],
  ["a path after a word", "fix src/a.ts: it fails", request(undefined, "fix src/a.ts: it fails")],
  ["capitalized alias", "Real: hi", request("real", "hi")],
  ["project title with spaces", "en/My App: hi", request("en", "hi", "My App")],
  ["prompt on later lines", "en:\nfirst: a\nsecond", request("en", "first: a\nsecond")],
  ["object property name", "constructor: hi", request(undefined, "constructor: hi")],
  ["unknown alias before a slash", "wls/my-app: hi", { type: "unknown-machine", alias: "wls" }],
  ["target without a prompt", "wsl/my-app:", { type: "empty" }],
  ["nothing", "  ", { type: "empty" }],
  ["the stop command", " Stop\n", { type: "stop" }],
  ["the machines command", "machines", { type: "machines" }],
  ["a prompt that starts with stop", "stop the nginx container", request(undefined, "stop the nginx container")],
  ["a command after a machine", "wsl: stop", request("wsl", "stop")],
] as const) {
  test(`target: ${name}`, () => assert.deepEqual(parse(text), expected));
}
