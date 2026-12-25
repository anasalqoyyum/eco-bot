import { clip, SLACK_TEXT_LIMIT, type SlackReply } from "./bot.ts";
import type { Store } from "./store.ts";
import { lastRunItem, threadLink, type T3 } from "./t3.ts";

export interface CheckinPollOptions {
  readonly t3: Pick<T3, "links" | "scheduledTasks" | "read">;
  readonly store: Pick<
    Store,
    | "knownEnvironments"
    | "sessionsByThreadIds"
    | "hasActiveRequestForThread"
    | "isRunPosted"
    | "markRunPosted"
  >;
  readonly reply: (reply: SlackReply) => Promise<unknown>;
  readonly log: (line: string) => void;
}

/**
 * Finds scheduled tasks bound to threads that eco-bot started, then posts any newly finished runs
 * into their original Slack threads without repeating runs across restarts.
 */
export async function pollCheckins(options: CheckinPollOptions): Promise<void> {
  const { t3, store, reply, log } = options;
  const knownEnvs = store.knownEnvironments();
  if (knownEnvs.length === 0) return;

  const { environmentId: hub, links } = await t3.links();
  const reachable = new Set<string>([
    hub,
    ...links.filter((link) => link.status === "reachable").map((link) => link.environmentId),
  ]);

  for (const environmentId of knownEnvs) {
    if (!reachable.has(environmentId)) continue;
    let tasks;
    try {
      tasks = await t3.scheduledTasks(environmentId);
    } catch (error) {
      log(`checkins(${environmentId}): listing scheduled tasks failed: ${String(error)}`);
      continue;
    }
    const boundIds = [
      ...new Set(tasks.map((task) => task.boundThreadId).filter((id): id is string => id !== null)),
    ];
    if (boundIds.length === 0) continue;

    const sessions = store.sessionsByThreadIds(environmentId, boundIds);
    for (const session of sessions) {
      if (store.hasActiveRequestForThread(environmentId, session.threadId)) continue;
      try {
        await postFinishedRuns(session, t3, store, reply);
      } catch (error) {
        log(`checkins(${session.threadId}): polling failed: ${String(error)}`);
      }
    }
  }
}

async function postFinishedRuns(
  session: {
    readonly channel: string;
    readonly threadTs: string;
    readonly environmentId: string;
    readonly threadId: string;
  },
  t3: Pick<T3, "read">,
  store: Pick<Store, "isRunPosted" | "markRunPosted">,
  reply: (reply: SlackReply) => Promise<unknown>,
): Promise<void> {
  const thread = { environmentId: session.environmentId, threadId: session.threadId };
  const current = await t3.read({ ...thread, limit: 1 });
  // Wait for delegated/background tasks to settle before posting the run's final reply.
  if ((current.thread.pendingBackgroundTasks?.length ?? 0) > 0) return;
  const runs = [...current.recentRuns].toSorted((a, b) => a.ordinal - b.ordinal);
  const link = threadLink(session.environmentId, session.threadId);

  for (const run of runs) {
    if (run.runId === current.thread.activeRunId) continue;
    if (run.status !== "completed" && run.status !== "failed") continue;
    if (store.isRunPosted(session.environmentId, session.threadId, run.runId)) continue;

    let text: string;
    if (run.status === "completed") {
      const answer = await lastRunItem(t3, thread, run.runId, "assistant_message");
      if (answer === undefined) {
        text = `Scheduled check-in finished without a message: ${link}`;
      } else if (!answer.truncated && answer.text.length <= SLACK_TEXT_LIMIT) {
        text = answer.text;
      } else {
        text = clip(
          answer.text,
          `\n\nThe reply is longer than Slack allows. The rest is here: ${link}`,
        );
      }
    } else {
      const problem = await lastRunItem(t3, thread, run.runId, "error");
      text = clip(
        `Scheduled check-in failed: ${problem?.text ?? "T3 Code gave no reason."}`,
        `\n\n${link}`,
      );
    }
    await reply({ channel: session.channel, threadTs: session.threadTs, text: clip(text) });
    store.markRunPosted(session.environmentId, session.threadId, run.runId);
  }
}
