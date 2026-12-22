import { setTimeout as delay } from "node:timers/promises";
import type { Config } from "./config.ts";
import { acceptEvent } from "./slack-event.ts";
import type { Launched, RequestKey, Store, StoredRequest } from "./store.ts";
import { lastRunItem, T3SignInError, T3ToolError, threadLink, type Project, type T3 } from "./t3.ts";
import { parseTarget } from "./target.ts";

export const SLACK_TEXT_LIMIT = 12_000;
const NOTICE_AFTER_FAILURES = 3;
const GIVE_UP_AFTER_FAILURES = 6;
const MAX_RETRY_DELAY_MS = 60_000;

export interface SlackReply {
  readonly channel: string;
  readonly threadTs: string;
  /** Standard Markdown, for `markdown_text`. */
  readonly text: string;
}

export interface BotOptions {
  readonly config: Config;
  readonly t3: T3;
  readonly store: Store;
  readonly reply: (reply: SlackReply) => Promise<unknown>;
  /** Receives message IDs and error text, never prompts or replies. */
  readonly log: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<unknown>;
}

export interface Bot {
  /** Saves the message before its first await. Settles when the request is finished, and never rejects. */
  handle(payload: unknown): Promise<void>;
  /** Continues the requests a restart interrupted. Call it before connecting to Slack. */
  recover(): Promise<void>;
}

/** Ends a request with a reply instead of a launch. */
class Rejection extends Error {}

type Running = StoredRequest & { environmentId: string; threadId: string; runId: string };

export function createBot({ config, t3, store, reply, log, sleep = delay }: BotOptions): Bot {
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

  async function launch(request: StoredRequest): Promise<Launched> {
    if (request.threadTs !== request.ts && store.hasThread(request.channel, request.threadTs)) {
      throw new Rejection(
        "I cannot continue a session from Slack yet. Reply in T3 Code, or send a new message outside this thread.",
      );
    }
    const target = parseTarget(request.text ?? "", config.machines, config.defaultMachine);
    const aliases = Object.keys(config.machines).join(", ");
    if (target.type === "unknown-machine") {
      throw new Rejection(`I know no machine "${target.alias}". Machines: ${aliases}.`);
    }
    if (target.type === "empty") {
      throw new Rejection(
        `Tell me what to do, for example \`${config.defaultMachine}: what is using port 8080\`. Machines: ${aliases}.`,
      );
    }
    const { machine, prompt } = target;
    const environmentId = config.machines[machine]!;
    await assertReachable(machine, environmentId);
    const project =
      target.project === undefined
        ? undefined
        : await findProject(machine, environmentId, target.project);

    const attempt = () =>
      t3.launch({
        environmentId,
        ...(project === undefined ? {} : { project }),
        title: prompt.split("\n", 1)[0]!.slice(0, 80),
        message: prompt,
        runtimeMode: config.runtimeMode,
        clientRequestId: `slack:${request.channel}:${request.ts}`,
      });
    // The first launch may have worked and lost only its response. T3 Code answers a repeated
    // clientRequestId with the thread it already made.
    const launched = await attempt()
      .catch((error: unknown) => {
        if (error instanceof T3SignInError) throw error;
        return attempt();
      })
      .catch((error: unknown) => {
        if (error instanceof T3SignInError || error instanceof T3ToolError) throw error;
        throw new Rejection(
          "T3 Code stopped answering during the launch. This may have started, so check T3 Code before you send it again.",
        );
      });
    if (launched.runId === null) {
      throw new Rejection(
        `T3 Code created the thread but started no run: ${threadLink(environmentId, launched.threadId)}`,
      );
    }
    return {
      machine,
      project: project?.title ?? null,
      environmentId,
      threadId: launched.threadId,
      runId: launched.runId,
    };
  }

  /** What to say about a launch that did not happen. */
  function launchFailure(error: unknown): string {
    if (error instanceof Rejection) return error.message;
    if (error instanceof T3SignInError) {
      return "My T3 Code sign-in does not work. Run `pnpm login` on the hub, then send this again.";
    }
    if (error instanceof T3ToolError) return `T3 Code could not start this: ${error.message}`;
    return "T3 Code on the hub is not answering. Nothing was started.";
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

  async function finalReply(run: Running): Promise<string> {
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
      let launched: Launched;
      try {
        launched = await launch(current);
      } catch (error) {
        if (!(error instanceof Rejection)) log(`${describe(request)}: ${String(error)}`);
        await say(request, launchFailure(error));
        store.setStatus(request, "done");
        return;
      }
      store.saveLaunch(request, launched);
      current = { ...current, ...launched, status: "launched" };
    }
    const run = current as Running;
    if (run.status === "launched") {
      const place = run.project === null ? "in a new Scratch folder" : `in ${run.project}`;
      await say(
        run,
        `Started on **${run.machine}** ${place}: ${threadLink(run.environmentId, run.threadId)}`,
      );
      store.setStatus(run, "waiting");
    }
    await say(run, await finalReply(run));
    store.setStatus(run, "done");
  }

  /** A Slack failure leaves the request unfinished, so the next start tries it again. */
  const processSafely = (request: StoredRequest) =>
    process(request).catch((error: unknown) => {
      log(`${describe(request)}: stopped before it finished: ${String(error)}`);
    });

  return {
    async handle(payload) {
      const message = acceptEvent(payload, config);
      if (message === undefined || !store.add(message)) return;
      await processSafely({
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
