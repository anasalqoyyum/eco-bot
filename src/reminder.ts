import type { SlackPost } from "./slack.ts";
import type { Token } from "./state.ts";
import type { Store } from "./store.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const REMIND_DAYS_BEFORE = 3;

export interface ReminderOptions {
  readonly token: () => Token | undefined;
  readonly store: Pick<Store, "wasReminded" | "saveReminder">;
  readonly userIds: ReadonlyArray<string>;
  readonly post: (message: SlackPost) => Promise<unknown>;
  readonly now?: () => number;
}

/** Reminds once a day from three days before the sign-in expires, and once after it expired. */
export async function remindOfExpiry(options: ReminderOptions): Promise<void> {
  const { token, store, userIds, post, now = Date.now } = options;
  const current = token();
  if (current === undefined) return;
  const days = Math.max(0, Math.ceil((Date.parse(current.expiresAt) - now()) / DAY_MS));
  if (days > REMIND_DAYS_BEFORE) return;
  const state =
    days === 0
      ? "has expired, so I cannot start anything"
      : `expires in ${days} ${days === 1 ? "day" : "days"}`;
  const text =
    `My T3 Code sign-in ${state}. To renew it, run this on the hub and choose **Auto**:\n\n` +
    "```\ncd ~/repo/eco-bot && pnpm login --remote\n```";
  for (const userId of userIds) {
    const key = `${userId}:${current.expiresAt}:${days}`;
    if (store.wasReminded(key)) continue;
    await post({ channel: userId, text });
    store.saveReminder(key);
  }
}
