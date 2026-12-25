import { setTimeout as delay } from "node:timers/promises";
import { AttachmentError, prepareSlackFiles } from "./attachments.ts";
import { buildCatchupPrompt } from "./catchup.ts";
import type { Config } from "./config.ts";
import { listMachines } from "./machines.ts";
import {
  fallbackRuntimeModeFromError,
  isUsageLimitError,
  resolveModelChain,
  resolveModelSelection,
  type ResolvedFallbackModel,
} from "./models.ts";
import { createProgressUpdater, describeRunProgress, type ProgressUpdater } from "./progress.ts";
import { formatPendingQuestions, parseQuestionAnswers } from "./questions.ts";
import { acceptEvent } from "./slack-event.ts";
import type { Slack, SlackPost, SlackUpdate, ThreadMessage } from "./slack.ts";
import { stopRuns } from "./stop.ts";
import type { Launched, RequestKey, Store, StoredPendingQuestion, StoredRequest } from "./store.ts";
import {
  lastRunItem,
  T3SignInError,
  T3ToolError,
  threadLink,
  type ModelSelection,
  type Project,
  type T3,
} from "./t3.ts";
import { parseTarget, type Target } from "./target.ts";
import { withThreadContext } from "./thread-context.ts";

export const SLACK_TEXT_LIMIT = 12_000;
const DEFAULT_CATCHUP_PERIOD_MS = 24 * 60 * 60 * 1000;
const MODEL_COOLDOWN_MS = 10 * 60 * 1000;
const NOTICE_AFTER_FAILURES = 3;
const GIVE_UP_AFTER_FAILURES = 6;
const MAX_RETRY_DELAY_MS = 60_000;

export type SlackReply = Required<SlackPost>;

export interface BotOptions {
  readonly config: Config;
  readonly t3: T3;
  readonly store: Store;
  readonly reply: (reply: SlackReply) => Promise<string | undefined | unknown>;
  readonly update?: (message: SlackUpdate) => Promise<void>;
  readonly readThread: Slack["readThread"];
  readonly readChannel?: Slack["readChannel"];
  readonly downloadFile?: Slack["downloadFile"];
  /** Receives message IDs and error text, never prompts or replies. */
  readonly log: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<unknown>;
  readonly now?: () => number;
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

interface FallbackState {
  current: ResolvedFallbackModel;
  readonly remaining: ResolvedFallbackModel[];
  readonly message: string;
  readonly clientRequestId: string;
  readonly relaunch?: Omit<Parameters<T3["launch"]>[0], "modelSelection" | "clientRequestId">;
}

interface Launch {
  readonly place: Launched;
  /** Replaces the usual "Started on" message. */
  readonly notice?: string;
  readonly fallback?: FallbackState;
}

type Running = StoredRequest & {
  machine: string;
  environmentId: string;
  threadId: string;
  runId: string;
};

export function createBot(options: BotOptions): Bot {
  const {
    config,
    t3,
    store,
    reply,
    update,
    readThread,
    readChannel,
    downloadFile,
    log,
    sleep = delay,
    now = Date.now,
  } = options;
  const progress: ProgressUpdater | undefined =
    update === undefined ? undefined : createProgressUpdater({ update, log, now });
  const cooledDown = new Map<string, number>();

  const cooldownKey = (environmentId: string, selection: ModelSelection) =>
    `${environmentId}:${selection.instanceId}:${selection.model}`;

  const markCooledDown = (environmentId: string, selection: ModelSelection) => {
    cooledDown.set(cooldownKey(environmentId, selection), now() + MODEL_COOLDOWN_MS);
  };

  async function resolveFallbackChain(environmentId: string): Promise<ResolvedFallbackModel[]> {
    const preferences = config.models;
    if (preferences === undefined || preferences.length === 0) return [];
    try {
      const catalog = await t3.capabilities(environmentId);
      const chain = resolveModelChain(preferences, catalog.providers);
      if (chain.length <= 1) return chain;
      const currentTime = now();
      const fresh = chain.filter(
        (entry) => (cooledDown.get(cooldownKey(environmentId, entry.selection)) ?? 0) <= currentTime,
      );
      const cooling = chain.filter(
        (entry) => (cooledDown.get(cooldownKey(environmentId, entry.selection)) ?? 0) > currentTime,
      );
      return [...fresh, ...cooling];
    } catch (error) {
      log(`capabilities(${environmentId}): failed to resolve default models: ${String(error)}`);
      return [];
    }
  }

  const say = async (
    request: Pick<StoredRequest, "channel" | "threadTs">,
    text: string,
  ): Promise<string | undefined> => {
    const result = await reply({
      channel: request.channel,
      threadTs: request.threadTs,
      text: clip(text),
    });
    return typeof result === "string" ? result : undefined;
  };

  async function assertReachable(machine: string, environmentId: string): Promise<string> {
    const { environmentId: hub, links } = await t3.links();
    if (environmentId === hub) return hub;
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
    return hub;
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

  async function findModel(
    machine: string,
    environmentId: string,
    query: string,
  ): Promise<ModelSelection> {
    const searched = await t3.capabilities(environmentId, query);
    const firstTry = resolveModelSelection(query, searched.providers, machine);
    if (firstTry.ok) return firstTry.selection;
    const catalog = await t3.capabilities(environmentId);
    const secondTry = resolveModelSelection(query, catalog.providers, machine, catalog.providers);
    if (secondTry.ok) return secondTry.selection;
    throw new Rejection(secondTry.error);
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

  async function resolveFiles(
    request: StoredRequest,
    machine: string,
    environmentId: string,
    hubEnvironmentId: string,
  ) {
    const files = request.files ?? [];
    if (files.length === 0) return { attachments: [], inlinedText: "" };
    if (downloadFile === undefined) {
      throw new Rejection("Slack files are not enabled in this runner.");
    }
    try {
      return await prepareSlackFiles({
        files,
        machine,
        environmentId,
        hubEnvironmentId,
        requestTs: request.ts,
        downloadFile,
        t3,
      });
    } catch (error) {
      if (error instanceof AttachmentError) throw new Rejection(error.message);
      throw error;
    }
  }

  async function launchCatchup(
    request: StoredRequest,
    target: Extract<Target, { type: "catchup" }>,
  ): Promise<Launch> {
    const machine = config.defaultMachine;
    const environmentId = config.machines[machine]!;
    await assertReachable(machine, environmentId);

    const isThread = target.periodMs === undefined && request.threadTs !== request.ts;
    let messages: ThreadMessage[];
    let periodLabel: string | undefined;
    if (isThread) {
      messages = await earlierMessages(request);
      if (messages.length === 0) {
        throw new Rejection("There are no earlier messages in this thread to summarize.");
      }
    } else {
      if (readChannel === undefined) {
        throw new Rejection("Channel catch-up is not enabled in this runner.");
      }
      const periodMs = target.periodMs ?? DEFAULT_CATCHUP_PERIOD_MS;
      periodLabel = target.periodLabel ?? "24h";
      const requestSeconds = Number.parseFloat(request.ts);
      const oldest = Number.isFinite(requestSeconds)
        ? Math.max(0, requestSeconds - periodMs / 1000).toFixed(6)
        : "0";
      try {
        messages = await readChannel(request.channel, oldest, request.ts);
      } catch (error) {
        log(`${describe(request)}: reading channel history failed: ${String(error)}`);
        throw new Rejection(
          "I could not read this channel's history. Make sure I am a member of the channel, then try again.",
        );
      }
      if (messages.length === 0) {
        throw new Rejection(`No messages in this channel in the last ${periodLabel}.`);
      }
    }

    const { prompt, truncated, omittedCount } = buildCatchupPrompt({
      messages,
      scope: isThread ? "thread" : "channel",
      requestTs: request.ts,
      ...(periodLabel === undefined ? {} : { periodLabel }),
    });
    const clientRequestId = `slack:${request.channel}:${request.ts}`;
    const chain = await resolveFallbackChain(environmentId);
    const { launched, fallback } = await launchWithFallback({
      environmentId,
      title: isThread ? "Slack thread catch-up" : `Slack channel catch-up (${periodLabel})`,
      message: prompt,
      runtimeMode: "approval-required",
      clientRequestId,
      chain,
    });
    if (launched.runId === null) {
      throw new Rejection(
        `T3 Code created the thread but started no run: ${threadLink(environmentId, launched.threadId)}`,
      );
    }
    const place: Launched = {
      machine,
      project: null,
      environmentId,
      threadId: launched.threadId,
      runId: launched.runId,
    };
    const scopeText = isThread ? "this thread" : `the last ${periodLabel}`;
    const linkSuffix = config.postThreadLink
      ? `: ${threadLink(environmentId, launched.threadId)}`
      : ".";
    const cutNotice = truncated
      ? ` The period held more text than the prompt limit allows, so ${omittedCount} older ${omittedCount === 1 ? "message was" : "messages were"} left out.`
      : "";
    return {
      place,
      notice: `Summarizing ${scopeText} on **${machine}**${linkSuffix}${cutNotice}`,
      ...(fallback === undefined ? {} : { fallback }),
    };
  }

  async function answerPendingQuestion(
    request: StoredRequest,
    pending: StoredPendingQuestion,
  ): Promise<string> {
    const parsed = parseQuestionAnswers(request.text ?? "", pending.questions);
    if (!parsed.ok) return parsed.error;
    try {
      await t3.respondPendingQuestion({
        environmentId: pending.environmentId,
        threadId: pending.threadId,
        requestId: pending.requestId,
        answers: parsed.answers,
      });
      store.clearPendingQuestion(request.channel, request.threadTs, pending.requestId);
      return `Sent your answer to **${pending.machine}**.`;
    } catch (error) {
      if (error instanceof T3ToolError) {
        store.clearPendingQuestion(request.channel, request.threadTs, pending.requestId);
        return `That question is no longer pending on **${pending.machine}**: ${error.message}`;
      }
      throw error;
    }
  }

  async function launchOne(input: Parameters<T3["launch"]>[0]) {
    try {
      return await twice(() => t3.launch(input));
    } catch (error) {
      if (error instanceof T3ToolError) {
        const lowerMode = fallbackRuntimeModeFromError(input.runtimeMode, error.message);
        if (lowerMode !== undefined) {
          return await twice(() =>
            t3.launch({
              ...input,
              runtimeMode: lowerMode,
              clientRequestId: `${input.clientRequestId}:mode:${lowerMode}`,
            }),
          );
        }
      }
      throw error;
    }
  }

  async function launchWithFallback(input: {
    readonly environmentId: string;
    readonly project?: Project;
    readonly title: string;
    readonly message: string;
    readonly runtimeMode: Config["runtimeMode"];
    readonly clientRequestId: string;
    readonly modelSelection?: ModelSelection;
    readonly attachments?: ReadonlyArray<import("./t3.ts").T3Attachment>;
    readonly chain: ReadonlyArray<ResolvedFallbackModel>;
  }) {
    const { chain, modelSelection, ...base } = input;
    if (modelSelection !== undefined || chain.length === 0) {
      const launched = await launchOne({
        ...base,
        ...(modelSelection === undefined ? {} : { modelSelection }),
      });
      return { launched, fallback: undefined };
    }
    let lastError: unknown;
    for (let index = 0; index < chain.length; index += 1) {
      const candidate = chain[index]!;
      try {
        const launched = await launchOne({
          ...base,
          modelSelection: candidate.selection,
          clientRequestId: index === 0 ? base.clientRequestId : `${base.clientRequestId}:m${index}`,
        });
        const remaining = chain.slice(index + 1);
        return {
          launched,
          fallback: {
            current: candidate,
            remaining,
            message: base.message,
            clientRequestId: base.clientRequestId,
            // Pending uploads are claimed by the first launch, so only attachment-free launches
            // start a fresh thread on fallback (giving the fallback provider its own runtimeMode).
            ...(base.attachments === undefined || base.attachments.length === 0
              ? { relaunch: base }
              : {}),
          } satisfies FallbackState,
        };
      } catch (error) {
        if (error instanceof T3ToolError && isUsageLimitError(error.message) && index + 1 < chain.length) {
          markCooledDown(base.environmentId, candidate.selection);
          lastError = error;
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  }

  async function launch(
    request: StoredRequest,
    target: Exclude<Target, { type: "stop" | "machines" | "catchup" }>,
  ): Promise<Launch> {
    const aliases = Object.keys(config.machines).join(", ");
    if (target.type === "invalid-catchup") {
      throw new Rejection(
        `I could not parse the catch-up period "${target.raw}". Use for example \`catchup 24h\` or \`catchup 7d\`, or \`catchup\` inside a thread.`,
      );
    }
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
    if (session !== undefined && target.machine === undefined && target.model === undefined) {
      const { ts: since, ...previous } = session;
      const hub = await assertReachable(previous.machine, previous.environmentId);
      const preparedFiles = await resolveFiles(request, previous.machine, previous.environmentId, hub);
      // The session already has the older messages and its own replies.
      const messages = (await earlierMessages(request)).filter(
        (message) => message.ts > since && message.author.type !== "bot",
      );
      // A session keeps the mode it started with, so text from other people stays out of it.
      const leftOut = messages.filter(isOutsider).length;
      const message =
        withThreadContext(
          prompt,
          messages.filter((entry) => !isOutsider(entry)),
          request.ts,
          leftOut,
        ) + preparedFiles.inlinedText;
      const { environmentId, threadId } = previous;
      const chain = await resolveFallbackChain(environmentId);
      const sent = await twice(() =>
        preparedFiles.attachments.length > 0
          ? t3.sendAttachments({
              environmentId,
              threadId,
              message,
              attachments: preparedFiles.attachments,
              clientRequestId,
            })
          : t3.send({ environmentId, threadId, message, clientRequestId }),
      );
      const fallback: FallbackState | undefined =
        chain.length > 1
          ? {
              current: chain[0]!,
              remaining: chain.slice(1),
              message,
              clientRequestId,
            }
          : undefined;
      return {
        place: { ...previous, runId: sent.runId },
        notice:
          `Continuing on **${previous.machine}**.` +
          (leftOut === 0 ? "" : ` I left out new messages from other people: ${leftOut}.`),
        ...(fallback === undefined ? {} : { fallback }),
      };
    }

    const machine = target.machine ?? config.defaultMachine;
    const environmentId = config.machines[machine]!;
    const hub = await assertReachable(machine, environmentId);
    const project =
      target.project === undefined
        ? undefined
        : await findProject(machine, environmentId, target.project);
    const modelSelection =
      target.model === undefined
        ? undefined
        : await findModel(machine, environmentId, target.model);
    const preparedFiles = await resolveFiles(request, machine, environmentId, hub);

    const messages = await earlierMessages(request);
    const supervised = messages.some(isOutsider);
    const fullMessage = withThreadContext(prompt, messages, request.ts) + preparedFiles.inlinedText;
    const chain = modelSelection === undefined ? await resolveFallbackChain(environmentId) : [];
    // T3 Code answers a repeated clientRequestId with the thread it already made.
    const { launched, fallback } = await launchWithFallback({
      environmentId,
      ...(project === undefined ? {} : { project }),
      ...(modelSelection === undefined ? {} : { modelSelection }),
      ...(preparedFiles.attachments.length === 0 ? {} : { attachments: preparedFiles.attachments }),
      title: prompt.split("\n", 1)[0]!.slice(0, 80),
      message: fullMessage,
      // An instruction in someone else's message must not run a command by itself.
      runtimeMode: supervised ? "approval-required" : config.runtimeMode,
      clientRequestId,
      chain,
    });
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
    const modelSuffix = modelSelection === undefined ? undefined : modelSelection.model;
    if (!supervised && modelSuffix === undefined) {
      return { place, ...(fallback === undefined ? {} : { fallback }) };
    }
    const startLine = startedText(place, modelSuffix);
    if (!supervised) {
      return { place, notice: startLine, ...(fallback === undefined ? {} : { fallback }) };
    }
    return {
      place,
      notice: `${startLine} Other people wrote in this Slack thread, so each command needs your approval in T3 Code.`,
      ...(fallback === undefined ? {} : { fallback }),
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

  function startedText(
    run: Omit<Launched, "machine"> & Pick<StoredRequest, "machine">,
    model?: string,
  ): string {
    const place = run.project === null ? "in a new Scratch folder" : `in ${run.project}`;
    const usingModel = model === undefined ? "" : ` with \`${model}\``;
    const text = `Started on **${run.machine}** ${place}${usingModel}`;
    if (!config.postThreadLink) return `${text}.`;
    return `${text}: ${threadLink(run.environmentId, run.threadId)}`;
  }

  /** The text that ends the request, or nothing when a `stop` command reports the end. */
  async function finalReply(initialRun: Running, fallback?: FallbackState): Promise<string | undefined> {
    let run = initialRun;
    let thread = { environmentId: run.environmentId, threadId: run.threadId };
    let link = threadLink(run.environmentId, run.threadId);
    const startedAt = now();
    const existingPending = store.pendingQuestion(run.channel, run.threadTs);
    const postedQuestionIds = new Set<string>(
      existingPending !== undefined && existingPending.threadId === run.threadId
        ? [existingPending.requestId]
        : [],
    );
    let failures = 0;
    let fallbackAttempts = 0;
    let askedForApproval = false;
    let editedProgress = false;

    const cleanupStatus = async () => {
      for (const requestId of postedQuestionIds) {
        store.clearPendingQuestion(run.channel, run.threadTs, requestId);
      }
      if (editedProgress && progress !== undefined && run.statusTs !== null && run.statusText !== null) {
        await progress.edit({ channel: run.channel, ts: run.statusTs }, run.statusText, {
          force: true,
        });
      }
      if (progress !== undefined && run.statusTs !== null) {
        progress.forget({ channel: run.channel, ts: run.statusTs });
      }
    };

    try {
      while (true) {
        try {
          const waited = await t3.wait({ ...thread, runId: run.runId });
          if (waited.timedOut) {
            // A wait does not end when the agent asks something, so check pending requests and activity here.
            const read = await t3.read({ ...thread, view: "activity", limit: 15 });
            failures = 0;

            let questionIds = read.thread.pendingQuestionRequestIds ?? null;
            if (questionIds === null && read.thread.pendingRequestCount > 0) {
              questionIds = await t3.listPendingQuestions(thread).catch(() => []);
            }
            const activeQuestions = questionIds ?? [];
            const activeSet = new Set(activeQuestions);

            for (const oldId of postedQuestionIds) {
              if (!activeSet.has(oldId)) {
                store.clearPendingQuestion(run.channel, run.threadTs, oldId);
                postedQuestionIds.delete(oldId);
              }
            }
            for (const requestId of activeQuestions) {
              if (postedQuestionIds.has(requestId)) continue;
              try {
                const detail = await t3.readPendingQuestion({ ...thread, requestId });
                store.savePendingQuestion({
                  channel: run.channel,
                  threadTs: run.threadTs,
                  machine: run.machine,
                  environmentId: run.environmentId,
                  threadId: run.threadId,
                  requestId,
                  questions: detail.questions,
                });
                await say(run, formatPendingQuestions(detail.questions, link));
                postedQuestionIds.add(requestId);
              } catch (error) {
                log(`${describe(run)}: reading pending question failed: ${String(error)}`);
                await say(run, `Needs input. Answer in T3 Code: ${link}`);
                postedQuestionIds.add(requestId);
              }
            }

            const needsApproval = read.thread.pendingRequestCount > activeQuestions.length;
            if (needsApproval && !askedForApproval) {
              await say(run, `Needs input. Answer in T3 Code: ${link}`);
            }
            askedForApproval = needsApproval;

            if (progress !== undefined && run.statusTs !== null && run.statusText !== null) {
              const line = describeRunProgress(read, run.runId, now() - startedAt);
              const didEdit = await progress.edit(
                { channel: run.channel, ts: run.statusTs },
                clip(`${run.statusText}\n_${line}_`),
              );
              if (didEdit) editedProgress = true;
            }
            continue;
          }
          const result = waited.resultRun ?? { runId: waited.runId ?? run.runId, status: waited.status };
          store.markRunPosted(run.environmentId, run.threadId, run.runId);
          store.markRunPosted(run.environmentId, run.threadId, result.runId);
          if (result.status === "completed") {
            const answer = await lastRunItem(t3, thread, result.runId, "assistant_message");
            if (answer === undefined) return `The run finished without a message: ${link}`;
            if (!answer.truncated && answer.text.length <= SLACK_TEXT_LIMIT) return answer.text;
            return clip(
              answer.text,
              `\n\nThe reply is longer than Slack allows. The rest is here: ${link}`,
            );
          }
          if (result.status === "failed") {
            const problem = await lastRunItem(t3, thread, result.runId, "error");
            if (
              fallback !== undefined &&
              fallback.remaining.length > 0 &&
              isUsageLimitError(problem?.text)
            ) {
              const previous = fallback.current;
              markCooledDown(run.environmentId, previous.selection);
              const next = fallback.remaining.shift()!;
              fallback.current = next;
              fallbackAttempts += 1;
              await say(
                run,
                `\`${previous.display}\` hit its usage limit. Falling back to \`${next.display}\`.`,
              );
              const fallbackRequestId = `${fallback.clientRequestId}:fallback:${fallbackAttempts}`;
              if (fallback.relaunch !== undefined) {
                const relaunched = await launchOne({
                  ...fallback.relaunch,
                  modelSelection: next.selection,
                  clientRequestId: fallbackRequestId,
                });
                if (relaunched.runId === null) {
                  return `T3 Code created the fallback thread but started no run: ${threadLink(run.environmentId, relaunched.threadId)}`;
                }
                const nextPlace: Launched = {
                  machine: run.machine,
                  project: run.project,
                  environmentId: run.environmentId,
                  threadId: relaunched.threadId,
                  runId: relaunched.runId,
                };
                store.saveLaunch(run, nextPlace, "waiting");
                run = { ...run, ...nextPlace };
                thread = { environmentId: run.environmentId, threadId: run.threadId };
                link = threadLink(run.environmentId, run.threadId);
              } else {
                await t3.configure({ ...thread, modelSelection: next.selection });
                const resent = await twice(() =>
                  t3.send({
                    ...thread,
                    message: fallback.message,
                    clientRequestId: fallbackRequestId,
                  }),
                );
                store.updateRunId(run, resent.runId);
                run = { ...run, runId: resent.runId };
              }
              continue;
            }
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
    } finally {
      await cleanupStatus();
    }
  }

  async function process(request: StoredRequest): Promise<void> {
    let current = request;
    let fallback: FallbackState | undefined;
    if (current.status === "received") {
      const hasFiles = (request.files?.length ?? 0) > 0;
      const target = parseTarget(request.text ?? "", config.machines, hasFiles);
      const pending = store.pendingQuestion(request.channel, request.threadTs);
      let launched: Launch | undefined;
      let answer: string | undefined;
      try {
        if (target.type === "stop") {
          store.clearPendingQuestion(request.channel, request.threadTs);
          answer = await stopRuns(t3, store, request);
        } else if (target.type === "machines") {
          answer = await listMachines(t3, config);
        } else if (target.type === "catchup") {
          launched = await launchCatchup(current, target);
        } else if (
          pending !== undefined &&
          !hasFiles &&
          target.type === "request" &&
          target.machine === undefined &&
          target.model === undefined
        ) {
          answer = await answerPendingQuestion(current, pending);
        } else {
          launched = await launch(current, target);
        }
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
      fallback = launched.fallback;
      const status = notice === undefined ? "launched" : "waiting";
      store.saveLaunch(request, place, status);
      current = { ...current, ...place, status };
      if (notice !== undefined) {
        const statusTs = await say(request, notice);
        if (statusTs !== undefined) {
          store.saveStatusMessage(request, statusTs, notice);
          current = { ...current, statusTs, statusText: notice };
        }
      }
    }
    let run = current as Running;
    if (run.status === "launched") {
      const text = startedText(run);
      const statusTs = await say(run, text);
      if (statusTs !== undefined) {
        store.saveStatusMessage(run, statusTs, text);
        run = { ...run, statusTs, statusText: text };
      }
      store.markAnnounced(run);
    }
    const ending = await finalReply(run, fallback);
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
        statusTs: null,
        statusText: null,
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
