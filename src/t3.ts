import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import * as z from "zod";
import type { RuntimeMode } from "./config.ts";
import type { Token } from "./state.ts";

const DEFAULT_WAIT_MS = 20_000;
const CALL_TIMEOUT_MS = 90_000;
const LIST_TIMEOUT_MS = 15_000;
const PAGE_SIZE = 100;
const MAX_ITEM_CHARS = 20_000;

const Status = z.string();

export const ModelSelectionSchema = z.object({
  instanceId: z.string(),
  model: z.string(),
  options: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
});
export type ModelSelection = z.infer<typeof ModelSelectionSchema>;

export const T3AttachmentSchema = z.object({
  type: z.enum(["image", "file"]),
  id: z.string(),
  name: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
});
export type T3Attachment = z.infer<typeof T3AttachmentSchema>;

const LaunchResult = z.object({
  threadId: z.string(),
  projectId: z.string(),
  runId: z.string().nullable(),
  status: Status.nullable(),
});
export type LaunchResult = z.infer<typeof LaunchResult>;

const WaitResult = z.object({
  runId: z.string().nullable(),
  status: Status,
  timedOut: z.boolean(),
  pendingQuestionRequestIds: z.array(z.string()).nullish(),
  resultRun: z.object({ runId: z.string(), status: Status }).nullish(),
});
export type WaitResult = z.infer<typeof WaitResult>;

const RecentRunSchema = z.object({
  runId: z.string(),
  ordinal: z.number(),
  status: Status,
});

const BackgroundTaskSchema = z.object({
  taskId: z.string(),
  kind: z.string(),
  description: z.string().nullish(),
});

const ReadResult = z.object({
  thread: z.object({
    status: Status,
    pendingRequestCount: z.number(),
    activeRunId: z.string().nullish(),
    pendingQuestionRequestIds: z.array(z.string()).nullish(),
    pendingBackgroundTasks: z.array(BackgroundTaskSchema).nullish(),
  }),
  recentRuns: z.array(RecentRunSchema).default([]),
  items: z.array(
    z.object({
      position: z.number(),
      runId: z.string().nullable(),
      type: z.string(),
      status: Status,
      title: z.string().nullish(),
      commandDescription: z.string().nullish(),
      text: z.string().nullable(),
      textTruncated: z.boolean(),
    }),
  ),
  earlierPosition: z.number().nullish(),
});
export type ReadResult = z.infer<typeof ReadResult>;

const SendResult = z.object({
  threadId: z.string(),
  runId: z.string(),
  delivery: z.string().optional(),
});
export type SendResult = z.infer<typeof SendResult>;

const StopResult = z.object({ runId: z.string().nullable(), status: Status });
export type StopResult = z.infer<typeof StopResult>;

const QueuePage = z.object({
  items: z.array(z.object({ queuedRunId: z.string() })),
  nextCursor: z.number().nullable(),
});

const LinksResult = z.object({
  environmentId: z.string(),
  links: z.array(
    z.object({
      environmentId: z.string(),
      label: z.string(),
      status: z.string(),
      expiresAt: z.string(),
    }),
  ),
});
export type LinksResult = z.infer<typeof LinksResult>;

const Project = z.object({
  id: z.string(),
  title: z.string(),
  repositoryIdentity: z.unknown().optional(),
  archivedAt: z.string().nullish(),
  deletedAt: z.string().nullish(),
});
export type Project = z.infer<typeof Project>;
const ProjectPage = z.object({ projects: z.array(Project), nextCursor: z.number().nullable() });

const CapabilityModelOptionSchema = z.object({
  id: z.string(),
  values: z.array(z.union([z.string(), z.boolean()])),
});

const CapabilityModelSchema = z.object({
  id: z.string(),
  label: z.string().nullish(),
  options: z.array(CapabilityModelOptionSchema).nullish(),
});

export const CapabilityProviderSchema = z.object({
  providerInstanceId: z.string(),
  driverKind: z.string(),
  displayName: z.string().nullish(),
  models: z.array(CapabilityModelSchema),
  omittedModels: z.number().nullish(),
  constraints: z.array(z.string()),
});
export type CapabilityProvider = z.infer<typeof CapabilityProviderSchema>;

const CapabilitiesResultSchema = z.object({
  providers: z.array(CapabilityProviderSchema),
});
export type CapabilitiesResult = z.infer<typeof CapabilitiesResultSchema>;

export const ScheduledTaskSchema = z.object({
  scheduledTaskId: z.string(),
  title: z.string(),
  enabled: z.boolean(),
  projectId: z.string(),
  boundThreadId: z.string().nullable(),
  lastRunStatus: z.string(),
});
export type ScheduledTask = z.infer<typeof ScheduledTaskSchema>;
const ScheduledTasksResultSchema = z.object({ tasks: z.array(ScheduledTaskSchema) });

export const PendingQuestionSchema = z.object({
  id: z.string(),
  header: z.string(),
  question: z.string(),
  options: z.array(
    z.object({
      label: z.string(),
      description: z.string().default(""),
      value: z.string().optional(),
    }),
  ),
  allowCustomAnswer: z.boolean().optional(),
  multiSelect: z.boolean().optional(),
});
export type PendingQuestion = z.infer<typeof PendingQuestionSchema>;

const PendingQuestionListSchema = z.object({ requestIds: z.array(z.string()) });
const PendingQuestionReadSchema = z.object({
  requestId: z.string(),
  questions: z.array(PendingQuestionSchema),
});
export type PendingQuestionRead = z.infer<typeof PendingQuestionReadSchema>;

const PreparedUploadSchema = z.object({
  attachmentId: z.string(),
  relativeUrl: z.string(),
  uploadUrl: z.string().optional(),
});
export type PreparedUpload = z.infer<typeof PreparedUploadSchema>;

/** T3 Code ran the tool and refused. Its message is written for people. */
export class T3ToolError extends Error {}

/** No usable sign-in, so only `login` can fix it. */
export class T3SignInError extends Error {}

export interface LaunchInput {
  readonly environmentId?: string;
  /** Omit for a new Scratch folder. */
  readonly project?: Project;
  readonly title: string;
  readonly message: string;
  readonly runtimeMode: RuntimeMode;
  readonly modelSelection?: ModelSelection;
  readonly attachments?: ReadonlyArray<T3Attachment>;
  readonly clientRequestId: string;
}

export interface ThreadRef {
  readonly environmentId?: string;
  readonly threadId: string;
}

export interface T3 {
  launch(input: LaunchInput): Promise<LaunchResult>;
  wait(input: ThreadRef & { runId?: string; timeoutMs?: number }): Promise<WaitResult>;
  read(
    input: ThreadRef & { view?: "messages" | "activity"; beforePosition?: number; limit?: number },
  ): Promise<ReadResult>;
  send(input: ThreadRef & { message: string; clientRequestId: string }): Promise<SendResult>;
  sendAttachments(
    input: ThreadRef & {
      message?: string;
      attachments: ReadonlyArray<T3Attachment>;
      clientRequestId: string;
    },
  ): Promise<SendResult>;
  configure(input: ThreadRef & { modelSelection: ModelSelection }): Promise<void>;
  /** Interrupts the active run and pauses the queue, as the Stop button in T3 Code does. */
  stop(input: ThreadRef & { clientRequestId: string }): Promise<StopResult>;
  queuedRuns(input: ThreadRef): Promise<string[]>;
  cancelQueued(input: ThreadRef & { runId: string }): Promise<void>;
  links(): Promise<LinksResult>;
  projects(environmentId?: string): Promise<Project[]>;
  capabilities(environmentId?: string, search?: string): Promise<CapabilitiesResult>;
  scheduledTasks(environmentId?: string): Promise<ScheduledTask[]>;
  listPendingQuestions(input: ThreadRef): Promise<string[]>;
  readPendingQuestion(input: ThreadRef & { requestId: string }): Promise<PendingQuestionRead>;
  respondPendingQuestion(
    input: ThreadRef & { requestId: string; answers: Record<string, string | string[]> },
  ): Promise<void>;
  prepareUpload(upload: {
    readonly type: "image" | "file";
    readonly name: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
  }): Promise<PreparedUpload>;
  uploadAttachment(prepared: PreparedUpload, bytes: Uint8Array, mimeType: string): Promise<void>;
}

export interface T3ClientOptions {
  /** Read on every call, so a T3 Code restart on another port needs no bot restart. */
  readonly mcpUrl: () => string;
  /** Read on every call, so a new sign-in needs no bot restart. */
  readonly token: () => Token | undefined;
}

export function createT3Client({ mcpUrl, token }: T3ClientOptions): T3 {
  async function call<T>(
    name: string,
    args: object,
    result: z.ZodType<T>,
    timeout = CALL_TIMEOUT_MS,
  ): Promise<T> {
    const current = token();
    if (current === undefined) throw new T3SignInError("Not signed in to T3 Code. Run `pnpm login`.");
    const client = new Client({ name: "eco-bot", version: "0.1.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(mcpUrl()), {
          authProvider: { token: async () => current.accessToken },
        }),
      );
      const response = await client.callTool(
        { name, arguments: { ...args } },
        { timeout },
      );
      if (response.isError) {
        const text = response.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
        throw new T3ToolError(text.join("\n") || `${name} failed without a message.`);
      }
      if (response.structuredContent !== undefined) return result.parse(response.structuredContent);
      const rawText = response.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n");
      return result.parse(rawText === "" ? {} : JSON.parse(rawText));
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        throw new T3SignInError(
          `T3 Code refused the sign-in, which was due to expire ${current.expiresAt}. Run \`pnpm login\`.`,
          { cause: error },
        );
      }
      throw error;
    } finally {
      await client.close();
    }
  }

  return {
    launch: ({ project, ...input }) =>
      call(
        "t3_thread_launch",
        {
          ...input,
          generateTitle: true,
          ...(project === undefined
            ? { scratch: true }
            : {
                projectId: project.id,
                // T3 Code sets this only for a repository with a remote. The base ref defaults to
                // the remote's default branch.
                ...(project.repositoryIdentity
                  ? { workspaceStrategy: { type: "worktree", startFromOrigin: true } }
                  : {}),
              }),
        },
        LaunchResult,
      ),
    wait: ({ timeoutMs = DEFAULT_WAIT_MS, ...input }) =>
      call(
        "t3_thread_wait",
        { ...input, timeoutMs, untilDelegatedWorkSettled: true },
        WaitResult,
      ),
    read: ({ limit = PAGE_SIZE, ...input }) =>
      call("t3_thread_read", { ...input, limit, maxCharsPerItem: MAX_ITEM_CHARS }, ReadResult),
    send: (input) => call("t3_thread_send", { ...input, mode: "queue" }, SendResult),
    sendAttachments: ({ environmentId: _ignored, ...input }) =>
      call("t3_thread_send_attachments", input, SendResult),
    async configure(input) {
      await call("t3_thread_configure", input, z.unknown());
    },
    stop: (input) => call("t3_thread_interrupt", { ...input, stop: true }, StopResult),
    async queuedRuns(input) {
      const runIds: string[] = [];
      let cursor: number | null = 0;
      while (cursor !== null) {
        const page: z.infer<typeof QueuePage> = await call(
          "t3_queue",
          { ...input, action: "list", cursor, limit: PAGE_SIZE },
          QueuePage,
        );
        runIds.push(...page.items.map((item) => item.queuedRunId));
        cursor = page.nextCursor;
      }
      return runIds;
    },
    async cancelQueued({ runId, ...input }) {
      await call("t3_queue", { ...input, action: "cancel", queuedRunId: runId }, z.unknown());
    },
    links: () => call("t3_environment_links", {}, LinksResult),
    async projects(environmentId) {
      const projects: Project[] = [];
      let cursor: number | null = 0;
      while (cursor !== null) {
        const page: z.infer<typeof ProjectPage> = await call(
          "t3_project_list",
          { environmentId, cursor, limit: PAGE_SIZE },
          ProjectPage,
          LIST_TIMEOUT_MS,
        );
        projects.push(...page.projects);
        cursor = page.nextCursor;
      }
      return projects.filter((project) => !project.archivedAt && !project.deletedAt);
    },
    capabilities: (environmentId, search) =>
      call(
        "orchestrator_capabilities",
        {
          ...(environmentId === undefined ? {} : { environmentId }),
          ...(search === undefined ? {} : { search }),
        },
        CapabilitiesResultSchema,
        LIST_TIMEOUT_MS,
      ),
    async scheduledTasks(environmentId) {
      const { tasks } = await call(
        "list_scheduled_tasks",
        environmentId === undefined ? {} : { environmentId },
        ScheduledTasksResultSchema,
        LIST_TIMEOUT_MS,
      );
      return tasks;
    },
    async listPendingQuestions(input) {
      const { requestIds } = await call(
        "t3_pending_request",
        { ...input, action: "list" },
        PendingQuestionListSchema,
      );
      return requestIds;
    },
    readPendingQuestion: (input) =>
      call("t3_pending_request", { ...input, action: "read" }, PendingQuestionReadSchema),
    async respondPendingQuestion(input) {
      await call("t3_pending_request", { ...input, action: "respond" }, z.unknown());
    },
    prepareUpload: (upload) => call("t3_attachment_prepare_upload", { upload }, PreparedUploadSchema),
    async uploadAttachment(prepared, bytes, mimeType) {
      const targetUrl = prepared.uploadUrl ?? new URL(prepared.relativeUrl, mcpUrl()).toString();
      const response = await fetch(targetUrl, {
        method: "POST",
        headers: { "Content-Type": mimeType },
        body: Buffer.from(bytes),
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new T3ToolError(
          `Uploading attachment failed (${response.status})${detail ? `: ${detail}` : "."}`,
        );
      }
    },
  };
}

/** The run's newest message of this type, or undefined when it wrote none. */
export async function lastRunItem(
  t3: Pick<T3, "read">,
  thread: ThreadRef,
  runId: string,
  type: "assistant_message" | "error",
): Promise<{ text: string; truncated: boolean } | undefined> {
  let beforePosition: number | undefined;
  while (true) {
    const page = await t3.read({
      ...thread,
      view: type === "error" ? "activity" : "messages",
      ...(beforePosition === undefined ? {} : { beforePosition }),
    });
    const newest = page.items
      .filter((item) => item.runId === runId && item.type === type && item.text)
      .toSorted((a, b) => b.position - a.position)[0];
    if (newest?.text) return { text: newest.text, truncated: newest.textTruncated };
    if (page.earlierPosition == null) return undefined;
    beforePosition = page.earlierPosition;
  }
}

export function threadLink(environmentId: string, threadId: string): string {
  return `https://app.t3.codes/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
}
