import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as z from "zod";

const Token = z.object({
  accessToken: z.string().min(1),
  expiresAt: z.iso.datetime(),
});
export type Token = z.infer<typeof Token>;

export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "eco-bot");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function saveToken(token: Token, dir = stateDir()): string {
  const path = join(dir, "t3-token.json");
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(token)}\n`, { mode: 0o600 });
  // `mode` applies only to a new file, and an interrupted login can leave this one behind.
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
  return path;
}

export function readToken(dir = stateDir()): Token | undefined {
  let text: string;
  try {
    text = readFileSync(join(dir, "t3-token.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  return Token.parse(JSON.parse(text));
}
