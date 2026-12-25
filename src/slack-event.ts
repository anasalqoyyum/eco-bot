import * as z from "zod";
import type { Config } from "./config.ts";

export const SlackFileSchema = z.object({
  id: z.string(),
  name: z.string().default("unnamed"),
  mimetype: z.string().default("application/octet-stream"),
  size: z.number().nonnegative().default(0),
  url_private_download: z.string().optional(),
  url_private: z.string().optional(),
});

/** The parts of a Slack Events API payload that the bot reads. */
const Payload = z.object({
  team_id: z.string(),
  authorizations: z.array(z.object({ user_id: z.string(), is_bot: z.boolean() })).optional(),
  event: z.object({
    type: z.string(),
    channel_type: z.string().optional(),
    subtype: z.string().optional(),
    bot_id: z.string().optional(),
    user: z.string(),
    text: z.string().optional(),
    channel: z.string(),
    ts: z.string(),
    thread_ts: z.string().optional(),
    files: z.array(SlackFileSchema).optional(),
  }),
});

export interface SlackFile {
  readonly id: string;
  readonly name: string;
  readonly mimetype: string;
  readonly size: number;
  readonly urlPrivateDownload?: string;
}

export interface SlackMessage {
  readonly channel: string;
  readonly ts: string;
  /** The thread the message is in, or the one a reply to it starts. */
  readonly threadTs: string;
  readonly text: string;
  readonly files?: ReadonlyArray<SlackFile>;
}

/** Returns nothing for every event the bot must ignore without replying. */
export function acceptEvent(
  payload: unknown,
  { slackTeamId, allowedUserIds }: Pick<Config, "slackTeamId" | "allowedUserIds">,
): SlackMessage | undefined {
  const parsed = Payload.safeParse(payload);
  if (!parsed.success) return undefined;
  const { team_id: teamId, authorizations = [], event } = parsed.data;
  if (teamId !== slackTeamId || !allowedUserIds.includes(event.user)) return undefined;
  // Ignore edits, deletions, joins, and bot messages, but allow file_share messages.
  if (event.bot_id !== undefined) return undefined;
  if (event.subtype !== undefined && event.subtype !== "file_share") return undefined;
  const isDirectMessage = event.type === "message" && event.channel_type === "im";
  if (event.type !== "app_mention" && !isDirectMessage) return undefined;
  const files: SlackFile[] = (event.files ?? []).map((file) => {
    const url = file.url_private_download ?? file.url_private;
    return {
      id: file.id,
      name: file.name,
      mimetype: file.mimetype,
      size: file.size,
      ...(url === undefined ? {} : { urlPrivateDownload: url }),
    };
  });
  if (event.text === undefined && files.length === 0) return undefined;
  const botUserIds = authorizations.filter((entry) => entry.is_bot).map((entry) => entry.user_id);
  return {
    channel: event.channel,
    ts: event.ts,
    threadTs: event.thread_ts ?? event.ts,
    text: plainText(event.text ?? "", botUserIds),
    ...(files.length === 0 ? {} : { files }),
  };
}

/** Undoes Slack's markup, so the agent gets what was typed. */
export function plainText(text: string, botUserIds: ReadonlyArray<string>): string {
  return text
    .replace(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g, (mention, id: string) =>
      botUserIds.includes(id) ? "" : mention,
    )
    .replace(/<((?:https?:\/\/|mailto:)[^|>]+)(?:\|([^>]*))?>/g, (_link, url: string, label?: string) =>
      // Slack links a bare domain by itself, so its label is what was typed.
      label !== undefined && url.endsWith(label) ? label : url,
    )
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
    .trim();
}
