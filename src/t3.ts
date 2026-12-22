import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import * as z from "zod";
import type { RuntimeMode } from "./config.ts";
import type { Token } from "./state.ts";

const MAX_WAIT_MS = 45_000;
const CALL_TIMEOUT_MS = 90_000;
const LIST_TIMEOUT_MS = 15_000;
const PAGE_SIZE = 100;
const MAX_ITEM_CHARS = 20_000;

const Status = z.string();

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
  resultRun: z.object({ runId: z.string(), status: Status }).optional(),
});
export type WaitResult = z.infer<typeof WaitResult>;

const ReadResult = z.object({
  thread: z.object({ status: Status, pendingRequestCount: z.number() }),
  items: z.array(
    z.object({
      position: z.number(),
      runId: z.string().nullable(),
      type: z.string(),
      status: Status,
      text: z.string().nullable(),
      textTruncated: z.boolean(),
    }),
  ),
  earlierPosition: z.number().nullish(),
});
export type ReadResult = z.infer<typeof ReadResult>;

const SendResult = z.object({ threadId: z.string(), runId: z.string(), delivery: z.string() });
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
  /** Interrupts the active run and pauses the queue, as the Stop button in T3 Code does. */
  stop(input: ThreadRef & { clientRequestId: string }): Promise<StopResult>;
  queuedRuns(input: ThreadRef): Promise<string[]>;
  cancelQueued(input: ThreadRef & { runId: string }): Promise<void>;
  links(): Promise<LinksResult>;
  projects(environmentId?: string): Promise<Project[]>;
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
      return result.parse(response.structuredContent);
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
    wait: ({ timeoutMs = MAX_WAIT_MS, ...input }) =>
      call(
        "t3_thread_wait",
        { ...input, timeoutMs, untilDelegatedWorkSettled: true },
        WaitResult,
      ),
    read: ({ limit = PAGE_SIZE, ...input }) =>
      call("t3_thread_read", { ...input, limit, maxCharsPerItem: MAX_ITEM_CHARS }, ReadResult),
    send: (input) => call("t3_thread_send", { ...input, mode: "queue" }, SendResult),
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
