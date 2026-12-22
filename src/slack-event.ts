import * as z from "zod";
import type { Config } from "./config.ts";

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
    text: z.string(),
    channel: z.string(),
    ts: z.string(),
    thread_ts: z.string().optional(),
  }),
});

export interface SlackMessage {
  readonly channel: string;
  readonly ts: string;
  /** The thread the message is in, or the one a reply to it starts. */
  readonly threadTs: string;
  readonly text: string;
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
  // A subtype marks an edit, a deletion, a file or a join, none of which is a new request.
  if (event.bot_id !== undefined || event.subtype !== undefined) return undefined;
  const isDirectMessage = event.type === "message" && event.channel_type === "im";
  if (event.type !== "app_mention" && !isDirectMessage) return undefined;
  const botUserIds = authorizations.filter((entry) => entry.is_bot).map((entry) => entry.user_id);
  return {
    channel: event.channel,
    ts: event.ts,
    threadTs: event.thread_ts ?? event.ts,
    text: plainText(event.text, botUserIds),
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
