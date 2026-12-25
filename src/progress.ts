import type { SlackUpdate } from "./slack.ts";
import type { ReadResult } from "./t3.ts";

const MAX_DETAIL_CHARS = 100;

export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function cleanLine(text: string): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= MAX_DETAIL_CHARS) return single;
  return `${single.slice(0, MAX_DETAIL_CHARS - 3)}...`;
}

const ITEM_LABELS: Readonly<Record<string, string>> = {
  command_execution: "Running command",
  dynamic_tool: "Running tool",
  mcp_tool_call: "Running tool",
  tool_use: "Running tool",
  file_change: "Editing files",
  reasoning: "Thinking",
  assistant_message: "Writing reply",
};

const THREAD_STATUS_LABELS: Readonly<Record<string, string>> = {
  preparing: "Preparing workspace",
  queued: "Queued",
  starting: "Starting",
  running: "Working",
  waiting: "Waiting",
};

export function describeRunProgress(read: ReadResult, runId: string, elapsedMs: number): string {
  const elapsed = formatDuration(elapsedMs);
  const questionCount = read.thread.pendingQuestionRequestIds?.length ?? 0;
  if (questionCount > 0) return `Waiting for your answer (${elapsed}).`;
  if (read.thread.pendingRequestCount > 0) return `Waiting for approval in T3 Code (${elapsed}).`;

  const background = read.thread.pendingBackgroundTasks ?? [];
  if (background.length > 0) {
    const firstDesc = background[0]?.description ? `: ${cleanLine(background[0].description)}` : "";
    const noun = background.length === 1 ? "background task" : "background tasks";
    return `Running ${background.length} ${noun}${firstDesc} (${elapsed}).`;
  }

  const newest = read.items
    .filter(
      (item) =>
        item.runId === runId &&
        item.type !== "user_message" &&
        item.type !== "checkpoint" &&
        item.type !== "user_input_request",
    )
    .toSorted((a, b) => b.position - a.position)[0];

  if (newest !== undefined) {
    const detail = newest.commandDescription ?? newest.title;
    if (detail) return `${cleanLine(detail)} (${elapsed}).`;
    const label = ITEM_LABELS[newest.type];
    if (label) return `${label} (${elapsed}).`;
  }

  const statusLabel = THREAD_STATUS_LABELS[read.thread.status] ?? "Working";
  return `${statusLabel} (${elapsed}).`;
}

export interface ProgressUpdaterOptions {
  readonly update: (message: SlackUpdate) => Promise<void>;
  readonly log: (line: string) => void;
  readonly minGlobalGapMs?: number;
  readonly minRunGapMs?: number;
  readonly now?: () => number;
}

export interface ProgressUpdater {
  /** Updates a status message in place, respecting workspace-wide and per-run rate limits. */
  edit(
    target: { readonly channel: string; readonly ts: string },
    text: string,
    options?: { readonly force?: boolean },
  ): Promise<boolean>;
  forget(target: { readonly channel: string; readonly ts: string }): void;
}

export function createProgressUpdater(options: ProgressUpdaterOptions): ProgressUpdater {
  const { update, log, minGlobalGapMs = 5_000, minRunGapMs = 15_000, now = Date.now } = options;
  let lastGlobalAt = -Infinity;
  const perMessage = new Map<string, { lastAt: number; lastText: string }>();

  const keyOf = (channel: string, ts: string) => `${channel}/${ts}`;

  return {
    async edit({ channel, ts }, text, editOptions = {}) {
      const key = keyOf(channel, ts);
      const state = perMessage.get(key);
      if (state?.lastText === text) return false;
      const current = now();
      if (!editOptions.force) {
        if (current - lastGlobalAt < minGlobalGapMs) return false;
        if (state !== undefined && current - state.lastAt < minRunGapMs) return false;
      }
      lastGlobalAt = current;
      perMessage.set(key, { lastAt: current, lastText: text });
      try {
        await update({ channel, ts, text });
        return true;
      } catch (error) {
        log(`progress(${key}): update failed: ${String(error)}`);
        return false;
      }
    },
    forget({ channel, ts }) {
      perMessage.delete(keyOf(channel, ts));
    },
  };
}
