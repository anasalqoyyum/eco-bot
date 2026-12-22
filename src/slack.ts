import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { SocketModeClient } from "@slack/socket-mode";
import { WebClient } from "@slack/web-api";
import * as z from "zod";
import { plainText } from "./slack-event.ts";

const Tokens = z.object({
  ECO_BOT_SLACK_APP_TOKEN: z.string().startsWith("xapp-"),
  ECO_BOT_SLACK_BOT_TOKEN: z.string().startsWith("xoxb-"),
});

/** Keeps the tokens out of `process.env`, so child processes do not inherit them. */
function readTokens(): z.infer<typeof Tokens> {
  const path = join(
    process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
    "eco-bot",
    "slack.env",
  );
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

export interface ThreadMessage {
  readonly ts: string;
  readonly author: { readonly type: "bot" } | { readonly type: "other"; readonly id: string };
  readonly text: string;
}

export interface Slack {
  /** The messages in a thread that are older than `before`, oldest first. */
  readThread(channel: string, threadTs: string, before: string): Promise<ThreadMessage[]>;
  post(message: SlackPost): Promise<void>;
  /** Checks that the bot token belongs to this workspace, then receives events until `disconnect`. */
  connect(teamId: string, onEvent: (payload: unknown) => void): Promise<void>;
  disconnect(): Promise<void>;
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
        for (const { ts, user, bot_id: botId, text = "", files = [] } of page.messages ?? []) {
          // Slack returns the first message of the thread whatever the range is.
          if (ts === undefined || ts >= before) continue;
          const names = files.map((file) => `[file: ${file.name ?? "unnamed"}]`);
          messages.push({
            ts,
            author:
              user === botUserId
                ? { type: "bot" }
                : { type: "other", id: user ?? botId ?? "unknown" },
            text: [plainText(text, [botUserId]), ...names].filter(Boolean).join("\n"),
          });
        }
        cursor = page.response_metadata?.next_cursor || undefined;
      } while (cursor !== undefined);
      return messages;
    },
    async post({ channel, threadTs, text }) {
      await web.chat.postMessage({
        channel,
        markdown_text: text,
        unfurl_links: false,
        ...(threadTs === undefined ? {} : { thread_ts: threadTs }),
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
