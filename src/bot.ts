import { setTimeout as delay } from "node:timers/promises";
import type { Config } from "./config.ts";
import { listMachines } from "./machines.ts";
import { acceptEvent } from "./slack-event.ts";
import type { Slack, SlackPost, ThreadMessage } from "./slack.ts";
import { withThreadContext } from "./thread-context.ts";
import { stopRuns } from "./stop.ts";
import type { Launched, RequestKey, Store, StoredRequest } from "./store.ts";
import { lastRunItem, T3SignInError, T3ToolError, threadLink, type Project, type T3 } from "./t3.ts";
import { parseTarget, type Target } from "./target.ts";

export const SLACK_TEXT_LIMIT = 12_000;
const NOTICE_AFTER_FAILURES = 3;
const GIVE_UP_AFTER_FAILURES = 6;
const MAX_RETRY_DELAY_MS = 60_000;

export type SlackReply = Required<SlackPost>;

export interface BotOptions {
  readonly config: Config;
  readonly t3: T3;
  readonly store: Store;
  readonly reply: (reply: SlackReply) => Promise<unknown>;
  readonly readThread: Slack["readThread"];
  /** Receives message IDs and error text, never prompts or replies. */
  readonly log: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<unknown>;
}

export interface Bot {
  /**
   * Saves the message before it returns, and throws when that fails. The promise settles when the
   * request is finished, and never rejects.
   */
  handle(payload: unknown): Promise<void>;
  /** Continues the requests a restart interrupted. Call it before connecting to Slack. */
  recover(): Promise<void>;
}

/** Ends a request with a reply instead of a launch. */
class Rejection extends Error {}

interface Launch {
  readonly place: Launched;
  /** Replaces the usual "Started on" message. */
  readonly notice?: string;
}

type Running = StoredRequest & { environmentId: string; threadId: string; runId: string };

export function createBot(options: BotOptions): Bot {
  const { config, t3, store, reply, readThread, log, sleep = delay } = options;
  const say = (request: Pick<StoredRequest, "channel" | "threadTs">, text: string) =>
    reply({ channel: request.channel, threadTs: request.threadTs, text: clip(text) });

  async function assertReachable(machine: string, environmentId: string): Promise<void> {
    const { environmentId: hub, links } = await t3.links();
    if (environmentId === hub) return;
    const link = links.find((candidate) => candidate.environmentId === environmentId);
    if (link === undefined) throw new Rejection(`T3 Code has no link to **${machine}**.`);
    if (link.status === "expired") {
      throw new Rejection(`The T3 Code link to **${machine}** expired. Link it again on the hub.`);
    }
    if (link.status !== "reachable") {
      throw new Rejection(
        `**${machine}** is offline. I did not queue this, so send it again when the machine is back.`,
      );
    }
  }

  async function findProject(
    machine: string,
    environmentId: string,
    title: string,
  ): Promise<Project> {
    const projects = await t3.projects(environmentId);
    const matches = projects.filter(
      (project) => project.title.toLowerCase() === title.toLowerCase(),
    );
    if (matches.length === 1) return matches[0]!;
    const titles = projects.map((project) => `- ${project.title}`).toSorted();
    throw new Rejection(
      `${matches.length === 0 ? "No project" : `${matches.length} projects`} on **${machine}** ` +
        `${matches.length === 1 ? "matches" : "match"} "${title}". Projects there:\n${titles.join("\n")}`,
    );
  }

  /** The Slack messages before this one, or none when it is not in a thread. */
  async function earlierMessages({ channel, threadTs, ts }: StoredRequest): Promise<ThreadMessage[]> {
    if (threadTs === ts) return [];
    try {
      return await readThread(channel, threadTs, ts);
    } catch (error) {
      log(`${describe({ channel, ts })}: reading the Slack thread failed: ${String(error)}`);
      throw new Rejection("I could not read this Slack thread, so I started nothing.");
    }
  }

  const isOutsider = ({ author }: ThreadMessage) =>
    author.type === "other" && !config.allowedUserIds.includes(author.id);

  /** Sends the call again once, because the first may have worked and lost only its response. */
  async function twice<T>(attempt: () => Promise<T>): Promise<T> {
    try {
      return await attempt();
    } catch (error) {
      if (error instanceof T3SignInError) throw error;
    }
    try {
      return await attempt();
    } catch (error) {
      if (error instanceof T3SignInError || error instanceof T3ToolError) throw error;
      throw new Rejection(
        "T3 Code stopped answering while I sent this. It may have started, so check T3 Code before you send it again.",
      );
    }
  }

  async function launch(
    request: StoredRequest,
    target: Exclude<Target, { type: "stop" | "machines" }>,
  ): Promise<Launch> {
    const aliases = Object.keys(config.machines).join(", ");
    if (target.type === "unknown-machine") {
      throw new Rejection(`I know no machine "${target.alias}". Machines: ${aliases}.`);
    }
    if (target.type === "empty") {
      throw new Rejection(
        `Tell me what to do, for example \`${config.defaultMachine}: what is using port 8080\`. Machines: ${aliases}.`,
      );
    }
    const { prompt } = target;
    const clientRequestId = `slack:${request.channel}:${request.ts}`;
    const session = store.latestSession(request.channel, request.threadTs);
    if (session !== undefined && target.machine === undefined) {
      const { ts: since, ...previous } = session;
      await assertReachable(previous.machine, previous.environmentId);
      // The session already has the older messages and its own replies.
      const messages = (await earlierMessages(request)).filter(
        (message) => message.ts > since && message.author.type !== "bot",
      );
      // A session keeps the mode it started with, so text from other people stays out of it.
      const leftOut = messages.filter(isOutsider).length;
      const message = withThreadContext(
        prompt,
        messages.filter((entry) => !isOutsider(entry)),
        request.ts,
        leftOut,
      );
      const { environmentId, threadId } = previous;
      const sent = await twice(() =>
        t3.send({ environmentId, threadId, message, clientRequestId }),
      );
      return {
        place: { ...previous, runId: sent.runId },
        notice:
          `Continuing on **${previous.machine}**.` +
          (leftOut === 0 ? "" : ` I left out new messages from other people: ${leftOut}.`),
      };
    }

    const machine = target.machine ?? config.defaultMachine;
    const environmentId = config.machines[machine]!;
    await assertReachable(machine, environmentId);
    const project =
      target.project === undefined
        ? undefined
        : await findProject(machine, environmentId, target.project);

    const messages = await earlierMessages(request);
    const supervised = messages.some(isOutsider);
    // T3 Code answers a repeated clientRequestId with the thread it already made.
    const launched = await twice(() =>
      t3.launch({
        environmentId,
        ...(project === undefined ? {} : { project }),
        title: prompt.split("\n", 1)[0]!.slice(0, 80),
        message: withThreadContext(prompt, messages, request.ts),
        // An instruction in someone else's message must not run a command by itself.
        runtimeMode: supervised ? "approval-required" : config.runtimeMode,
        clientRequestId,
      }),
    );
    if (launched.runId === null) {
      throw new Rejection(
        `T3 Code created the thread but started no run: ${threadLink(environmentId, launched.threadId)}`,
      );
    }
    const place = {
      machine,
      project: project?.title ?? null,
      environmentId,
      threadId: launched.threadId,
      runId: launched.runId,
    };
    if (!supervised) return { place };
    return {
      place,
      notice: `${startedText(place)} Other people wrote in this Slack thread, so each command needs your approval in T3 Code.`,
    };
  }

  function failureText(error: unknown): string {
    if (error instanceof Rejection) return error.message;
    if (error instanceof T3SignInError) {
      return "My T3 Code sign-in does not work. Run `pnpm login` on the hub, then send this again.";
    }
    if (error instanceof T3ToolError) return `T3 Code could not start this: ${error.message}`;
    return "T3 Code on the hub is not answering, so I did nothing.";
  }

  async function targetAnswers(environmentId: string): Promise<boolean> {
    try {
      const { environmentId: hub, links } = await t3.links();
      return (
        environmentId === hub ||
        links.some((link) => link.environmentId === environmentId && link.status === "reachable")
      );
    } catch {
      return false;
    }
  }

  function startedText(run: Omit<Launched, "machine"> & Pick<StoredRequest, "machine">): string {
    const place = run.project === null ? "in a new Scratch folder" : `in ${run.project}`;
    const text = `Started on **${run.machine}** ${place}`;
    if (!config.postThreadLink) return `${text}.`;
    return `${text}: ${threadLink(run.environmentId, run.threadId)}`;
  }

  /** The text that ends the request, or nothing when a `stop` command reports the end. */
  async function finalReply(run: Running): Promise<string | undefined> {
    const thread = { environmentId: run.environmentId, threadId: run.threadId };
    const link = threadLink(run.environmentId, run.threadId);
    let failures = 0;
    let askedForInput = false;
    while (true) {
      try {
        const waited = await t3.wait({ ...thread, runId: run.runId });
        if (waited.timedOut) {
          // A wait does not end when the agent asks something, so look for that here.
          const { thread: current } = await t3.read({ ...thread, limit: 1 });
          failures = 0;
          const needsInput = current.pendingRequestCount > 0;
          if (needsInput && !askedForInput) await say(run, `Needs input. Answer in T3 Code: ${link}`);
          askedForInput = needsInput;
          continue;
        }
        const result = waited.resultRun ?? { runId: waited.runId ?? run.runId, status: waited.status };
        if (result.status === "completed") {
          const answer = await lastRunItem(t3, thread, result.runId, "assistant_message");
          if (answer === undefined) return `The run finished without a message: ${link}`;
          if (!answer.truncated && answer.text.length <= SLACK_TEXT_LIMIT) return answer.text;
          return clip(answer.text, `\n\nThe reply is longer than Slack allows. The rest is here: ${link}`);
        }
        if (result.status === "failed") {
          const problem = await lastRunItem(t3, thread, result.runId, "error");
          return clip(`The run failed: ${problem?.text ?? "T3 Code gave no reason."}`, `\n\n${link}`);
        }
        if (store.isStopping(run)) return undefined;
        return `The run was stopped (${result.status}): ${link}`;
      } catch (error) {
        failures += 1;
        log(`${describe(run)}: waiting failed ${failures} times: ${String(error)}`);
        if (
          failures >= GIVE_UP_AFTER_FAILURES &&
          error instanceof T3ToolError &&
          (await targetAnswers(run.environmentId))
        ) {
          return clip(`I lost track of this run: ${error.message}`, `\n\n${link}`);
        }
        if (failures === NOTICE_AFTER_FAILURES) {
          const reason =
            error instanceof T3SignInError
              ? "My T3 Code sign-in stopped working. Run `pnpm login` on the hub."
              : `I cannot reach **${run.machine}** right now.`;
          await say(run, `${reason} I will keep trying and post the reply when I can: ${link}`);
        }
        await sleep(Math.min(MAX_RETRY_DELAY_MS, 1000 * 2 ** failures));
      }
    }
  }

  async function process(request: StoredRequest): Promise<void> {
    let current = request;
    if (current.status === "received") {
      const target = parseTarget(request.text ?? "", config.machines);
      let launched: Launch | undefined;
      let answer: string | undefined;
      try {
        if (target.type === "stop") answer = await stopRuns(t3, store, request);
        else if (target.type === "machines") answer = await listMachines(t3, config);
        else launched = await launch(current, target);
      } catch (error) {
        if (!(error instanceof Rejection)) log(`${describe(request)}: ${String(error)}`);
        answer = failureText(error);
      }
      if (launched === undefined) {
        if (answer !== undefined) await say(request, answer);
        store.finish(request);
        return;
      }
      const { place, notice } = launched;
      const status = notice === undefined ? "launched" : "waiting";
      store.saveLaunch(request, place, status);
      current = { ...current, ...place, status };
      if (notice !== undefined) await say(request, notice);
    }
    const run = current as Running;
    if (run.status === "launched") {
      await say(run, startedText(run));
      store.markAnnounced(run);
    }
    const ending = await finalReply(run);
    if (ending !== undefined) await say(run, ending);
    store.finish(run);
  }

  /** A Slack failure leaves the request unfinished, so the next start tries it again. */
  const processSafely = (request: StoredRequest) =>
    process(request).catch((error: unknown) => {
      log(`${describe(request)}: stopped before it finished: ${String(error)}`);
    });

  return {
    handle(payload) {
      const message = acceptEvent(payload, config);
      if (message === undefined || !store.add(message)) return Promise.resolve();
      return processSafely({
        ...message,
        status: "received",
        machine: null,
        project: null,
        environmentId: null,
        threadId: null,
        runId: null,
      });
    },
    async recover() {
      await Promise.all(store.unfinished().map(processSafely));
    },
  };
}

const describe = ({ channel, ts }: RequestKey) => `${channel}/${ts}`;

/** Cuts text to Slack's limit, keeping the suffix whole and outside any code block. */
export function clip(text: string, suffix = ""): string {
  if (text.length + suffix.length <= SLACK_TEXT_LIMIT) return text + suffix;
  const fence = "\n```";
  const cut = text.slice(0, SLACK_TEXT_LIMIT - suffix.length - fence.length);
  const insideCode = (cut.match(/^\s*```/gm) ?? []).length % 2 === 1;
  return cut + (insideCode ? fence : "") + suffix;
}
