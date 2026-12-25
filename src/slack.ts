import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { SocketModeClient } from "@slack/socket-mode";
import { WebClient } from "@slack/web-api";
import * as z from "zod";
import { configDir } from "./config.ts";
import { plainText } from "./slack-event.ts";

const Tokens = z.object({
  ECO_BOT_SLACK_APP_TOKEN: z.string().startsWith("xapp-"),
  ECO_BOT_SLACK_BOT_TOKEN: z.string().startsWith("xoxb-"),
});

/** Raised when Slack refuses a file download because the bot token lacks `files:read`. */
export class SlackMissingScopeError extends Error {}

/** Keeps the tokens out of `process.env`, so child processes do not inherit them. */
function readTokens(): z.infer<typeof Tokens> {
  const path = join(configDir(), "slack.env");
  const parsed = Tokens.safeParse(parseEnv(readFileSync(path, "utf8")));
  if (!parsed.success) throw new Error(`${path} is invalid:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

export interface SlackPost {
  /** A user ID opens a direct message with that user. */
  readonly channel: string;
  readonly threadTs?: string;
  /** Standard Markdown, at most 12,000 characters. */
  readonly text: string;
}

export interface SlackUpdate {
  readonly channel: string;
  readonly ts: string;
  readonly text: string;
}

export interface ThreadMessage {
  readonly ts: string;
  readonly author: { readonly type: "bot" } | { readonly type: "other"; readonly id: string };
  readonly text: string;
}

export interface Slack {
  /** The messages in a thread that are older than `before`, oldest first. */
  readThread(channel: string, threadTs: string, before: string): Promise<ThreadMessage[]>;
  /** The messages in a channel between `oldest` and `before`, oldest first. */
  readChannel(channel: string, oldest: string, before: string): Promise<ThreadMessage[]>;
  /** Downloads a private Slack file with the bot token. */
  downloadFile(url: string, expectedMimeType?: string): Promise<Uint8Array>;
  post(message: SlackPost): Promise<string | undefined>;
  update(message: SlackUpdate): Promise<void>;
  /** Checks that the bot token belongs to this workspace, then receives events until `disconnect`. */
  connect(teamId: string, onEvent: (payload: unknown) => void): Promise<void>;
  disconnect(): Promise<void>;
}

function formatSlackMessages(
  raw: ReadonlyArray<{
    readonly ts?: string;
    readonly user?: string;
    readonly bot_id?: string;
    readonly text?: string;
    readonly files?: ReadonlyArray<{ readonly name?: string }>;
  }>,
  botUserId: string,
  before: string,
): ThreadMessage[] {
  const messages: ThreadMessage[] = [];
  for (const { ts, user, bot_id: botId, text = "", files = [] } of raw) {
    if (ts === undefined || ts >= before) continue;
    const names = files.map((file) => `[file: ${file.name ?? "unnamed"}]`);
    const body = [plainText(text, [botUserId]), ...names].filter(Boolean).join("\n");
    if (body === "") continue;
    messages.push({
      ts,
      author:
        user === botUserId
          ? { type: "bot" }
          : { type: "other", id: user ?? botId ?? "unknown" },
      text: body,
    });
  }
  return messages;
}

export function createSlack(): Slack {
  const tokens = readTokens();
  const web = new WebClient(tokens.ECO_BOT_SLACK_BOT_TOKEN);
  const socket = new SocketModeClient({ appToken: tokens.ECO_BOT_SLACK_APP_TOKEN });
  const identify = () => web.auth.test();
  let identity: ReturnType<typeof identify> | undefined;
  return {
    async readThread(channel, threadTs, before) {
      const { user_id: botUserId = "" } = await (identity ??= identify());
      const messages: ThreadMessage[] = [];
      let cursor: string | undefined;
      do {
        const page = await web.conversations.replies({
          channel,
          ts: threadTs,
          latest: before,
          limit: 200,
          ...(cursor === undefined ? {} : { cursor }),
        });
        messages.push(...formatSlackMessages(page.messages ?? [], botUserId, before));
        cursor = page.response_metadata?.next_cursor || undefined;
      } while (cursor !== undefined);
      return messages;
    },
    async readChannel(channel, oldest, before) {
      const { user_id: botUserId = "" } = await (identity ??= identify());
      const messages: ThreadMessage[] = [];
      let cursor: string | undefined;
      do {
        const page = await web.conversations.history({
          channel,
          oldest,
          latest: before,
          inclusive: false,
          limit: 200,
          ...(cursor === undefined ? {} : { cursor }),
        });
        messages.push(...formatSlackMessages(page.messages ?? [], botUserId, before));
        cursor = page.response_metadata?.next_cursor || undefined;
      } while (cursor !== undefined);
      return messages.toSorted((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
    },
    async downloadFile(url, expectedMimeType) {
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${tokens.ECO_BOT_SLACK_BOT_TOKEN}` },
      });
      if (response.status === 401 || response.status === 403) {
        throw new SlackMissingScopeError(`Slack rejected the file download (${response.status}).`);
      }
      if (!response.ok) {
        throw new Error(`Slack file download failed with status ${response.status}.`);
      }
      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      // Slack redirects unauthorized file downloads to an HTML sign-in page with status 200.
      if (contentType.startsWith("text/html") && expectedMimeType?.toLowerCase() !== "text/html") {
        throw new SlackMissingScopeError("Slack returned an HTML login page instead of the file.");
      }
      return new Uint8Array(await response.arrayBuffer());
    },
    async post({ channel, threadTs, text }) {
      const result = await web.chat.postMessage({
        channel,
        markdown_text: text,
        unfurl_links: false,
        ...(threadTs === undefined ? {} : { thread_ts: threadTs }),
      });
      return typeof result.ts === "string" ? result.ts : undefined;
    },
    async update({ channel, ts, text }) {
      await web.chat.update({
        channel,
        ts,
        markdown_text: text,
      });
    },
    async connect(teamId, onEvent) {
      const { team_id: actual } = await identify();
      if (actual !== teamId) {
        throw new Error("The Slack bot token belongs to another workspace than slackTeamId.");
      }
      socket.on(
        "slack_event",
        async ({ ack, type, body }: { ack: () => Promise<void>; type: string; body: unknown }) => {
          // Before the acknowledgement: when saving fails, Slack delivers the event again.
          if (type === "events_api") onEvent(body);
          await ack();
        },
      );
      await socket.start();
    },
    disconnect: () => socket.disconnect(),
  };
}
