import { randomUUID } from "node:crypto";
import type { RuntimeMode } from "./config.ts";
import { lastRunItem, threadLink, type T3 } from "./t3.ts";

export interface SmokeOptions {
  readonly t3: T3;
  readonly environmentId: string;
  readonly runtimeMode: RuntimeMode;
  readonly prompt: string | undefined;
  readonly print: (line: string) => void;
}

const DEFAULT_PROMPT = "This is a connection test. Reply with one short sentence and do nothing else.";

/** Launches one Scratch thread, repeats the launch, then sends a follow-up to the same thread. */
export async function smoke(options: SmokeOptions): Promise<void> {
  const { t3, environmentId, runtimeMode, prompt = DEFAULT_PROMPT, print } = options;
  const launch = {
    environmentId,
    title: "eco-bot smoke test",
    message: prompt,
    runtimeMode,
    clientRequestId: `smoke:${randomUUID()}`,
  };
  const { threadId, runId } = await t3.launch(launch);
  print(`Launched ${threadLink(environmentId, threadId)}`);
  if (runId === null) throw new Error("The launch returned no run.");

  const replay = await t3.launch(launch);
  if (replay.threadId !== threadId) throw new Error(`The retry started ${replay.threadId}.`);
  print("The same launch again returned the same thread.");

  await printReply(options, threadId, runId);
  const sent = await t3.send({
    environmentId,
    threadId,
    message: "Thanks. Reply with the single word: done",
    clientRequestId: `smoke:${randomUUID()}`,
  });
  print(`Sent a follow-up (${sent.delivery}).`);
  await printReply(options, threadId, sent.runId);
}

async function printReply(
  { t3, environmentId, print }: SmokeOptions,
  threadId: string,
  runId: string,
): Promise<void> {
  while (true) {
    const started = performance.now();
    const waited = await t3.wait({ environmentId, threadId, runId });
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    print(`Waited ${seconds} s: ${waited.status}${waited.timedOut ? ", timed out" : ""}`);
    if (waited.timedOut) {
      const { thread } = await t3.read({ environmentId, threadId, limit: 1 });
      if (thread.pendingRequestCount > 0) throw new Error("The thread needs input in T3 Code.");
      continue;
    }
    const result = waited.resultRun ?? { runId: waited.runId ?? runId, status: waited.status };
    if (result.status !== "completed") throw new Error(`The run ended: ${result.status}`);
    const reply = await lastRunItem(t3, { environmentId, threadId }, result.runId, "assistant_message");
    print(`Reply: ${reply?.text ?? "(none)"}`);
    return;
  }
}
