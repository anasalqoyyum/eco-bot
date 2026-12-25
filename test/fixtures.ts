import type { Config } from "../src/config.ts";
import type { ReadResult, T3 } from "../src/t3.ts";

export const HUB = "00000000-0000-4000-8000-000000000001";
export const WSL = "00000000-0000-4000-8000-000000000002";
export const ALLOWED = { slackTeamId: "T1", allowedUserIds: ["U1"] };
export const CONFIG: Config = {
  ...ALLOWED,
  runtimeMode: "auto",
  postThreadLink: false,
  defaultMachine: "en",
  machines: { en: HUB, wsl: WSL },
};

export function mention(text: string, event: Record<string, unknown> = {}) {
  return {
    team_id: "T1",
    authorizations: [{ user_id: "UBOT", is_bot: true }],
    event: { type: "app_mention", user: "U1", text, channel: "C1", ts: "100.1", ...event },
  };
}

export function stubT3(overrides: Partial<T3> = {}): T3 {
  const emptyRead: ReadResult = {
    thread: { status: "completed", pendingRequestCount: 0 },
    recentRuns: [],
    items: [],
    earlierPosition: null,
  };
  return {
    launch: async () => ({ threadId: "thread-1", projectId: "p", runId: "run-1", status: "queued" }),
    wait: async ({ runId }) => ({ runId: runId ?? "run-1", status: "completed", timedOut: false }),
    read: async () => emptyRead,
    send: async (input) => ({ threadId: input.threadId, runId: "run-1", delivery: "started" }),
    sendAttachments: async (input) => ({ threadId: input.threadId, runId: "run-1", delivery: "started" }),
    configure: async () => {},
    stop: async () => ({ runId: null, status: "no_active_run" }),
    queuedRuns: async () => [],
    cancelQueued: async () => {},
    links: async () => ({
      environmentId: HUB,
      links: [{ environmentId: WSL, label: "WSL", status: "reachable", expiresAt: "" }],
    }),
    projects: async () => [],
    capabilities: async () => ({ providers: [] }),
    scheduledTasks: async () => [],
    listPendingQuestions: async () => [],
    readPendingQuestion: async ({ requestId }) => ({ requestId, questions: [] }),
    respondPendingQuestion: async () => {},
    prepareUpload: async () => ({
      attachmentId: "pending:att-1",
      relativeUrl: "/api/attachments/upload/tok",
      uploadUrl: "http://localhost:3773/api/attachments/upload/tok",
    }),
    uploadAttachment: async () => {},
    ...overrides,
  };
}
