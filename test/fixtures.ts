import type { Config } from "../src/config.ts";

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
