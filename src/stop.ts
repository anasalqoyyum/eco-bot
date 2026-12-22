import type { Store, StoredRequest } from "./store.ts";
import { T3ToolError, type T3 } from "./t3.ts";

const HOW_TO_STOP = "Send `stop` in the Slack thread of the session you want to end.";

/**
 * Stops every session with an unfinished run in this Slack thread, or else its newest session.
 * Returns the text to post, or nothing when each stopped run posts its own ending.
 */
export async function stopRuns(
  t3: Pick<T3, "stop" | "queuedRuns" | "cancelQueued">,
  store: Store,
  request: StoredRequest,
): Promise<string | undefined> {
  const { channel, threadTs, ts } = request;
  const active = store.activeRuns(channel, threadTs);
  const newest = store.latestSession(channel, threadTs);
  if (newest === undefined) {
    if (store.isLaunching(channel, threadTs, ts)) {
      return "The session is still starting. Send `stop` again in a few seconds.";
    }
    return `There is no session in this thread. ${HOW_TO_STOP}`;
  }

  const sessions = new Map(
    (active.length > 0 ? active : [newest]).map((session) => [session.threadId, session]),
  );
  const outcomes = await Promise.all(
    [...sessions.values()].map(async ({ machine, environmentId, threadId }) => {
      const runs = active.filter((run) => run.threadId === threadId);
      const thread = { environmentId, threadId };
      // Tells the code that waits for these runs that this command reports their end.
      store.markStopping(runs);
      try {
        // T3 Code also pauses the queue, so no queued run starts before it is cancelled here.
        const { status } = await t3.stop({ ...thread, clientRequestId: `slack:${channel}:${ts}` });
        const queued = new Set(await t3.queuedRuns(thread));
        const own = runs.filter((run) => queued.has(run.runId));
        for (const run of own) await t3.cancelQueued({ ...thread, runId: run.runId });

        const stopped = status === "interrupt_requested";
        if (!stopped && own.length === 0) {
          store.undoStopping(runs);
          // A run that ended by itself, or that had not reached the agent, still posts its ending.
          return runs.length > 0 ? undefined : `Nothing is running on **${machine}**.`;
        }
        const cancelled =
          own.length === 0
            ? ""
            : `Cancelled ${own.length} queued ${own.length === 1 ? "request" : "requests"}.`;
        return [stopped ? `Stopped the run on **${machine}**.` : "", cancelled]
          .filter(Boolean)
          .join(" ");
      } catch (error) {
        store.undoStopping(runs);
        if (!(error instanceof T3ToolError)) throw error;
        return `I could not stop the session on **${machine}**: ${error.message}`;
      }
    }),
  );
  return outcomes.filter((outcome) => outcome !== undefined).join("\n") || undefined;
}
