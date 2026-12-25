import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as z from "zod";

export const RuntimeMode = z.enum(["approval-required", "auto-accept-edits", "auto", "full-access"]);
export type RuntimeMode = z.infer<typeof RuntimeMode>;

export const ModelPreference = z.strictObject({
  provider: z.string().min(1).optional(),
  model: z.string().min(1),
  effort: z.string().min(1).optional(),
  options: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
});
export type ModelPreference = z.infer<typeof ModelPreference>;

export const Config = z
  .strictObject({
    slackTeamId: z.string().min(1),
    allowedUserIds: z.array(z.string().min(1)).min(1),
    mcpUrl: z.url().optional(),
    runtimeMode: RuntimeMode,
    postThreadLink: z.boolean().default(false),
    defaultMachine: z.string(),
    machines: z.record(z.string().regex(/^[a-z0-9-]+$/), z.uuid()),
    models: z.array(ModelPreference).optional(),
  })
  .refine((config) => Object.hasOwn(config.machines, config.defaultMachine), {
    message: "defaultMachine must be one of the machines",
    path: ["defaultMachine"],
  });
export type Config = z.infer<typeof Config>;

/** Holds `config.json` and `slack.env`. */
export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "eco-bot");
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.ECO_BOT_CONFIG || join(configDir(env), "config.json");
}

export function loadConfig(path = configPath()): Config {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`Cannot read ${path}. Copy config.example.json there and fill it in.`, {
      cause: error,
    });
  }
  const parsed = Config.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`${path} is invalid:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** T3 Code records its port here at each start, so a changed port needs no config edit. */
export function localMcpUrl(env: NodeJS.ProcessEnv = process.env): string {
  const path = join(env.T3CODE_HOME || join(homedir(), ".t3"), "userdata", "server-runtime.json");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`T3 Code is not running here: cannot read ${path}. Start it or set mcpUrl.`, {
      cause: error,
    });
  }
  const { port } = z.object({ port: z.int().positive() }).parse(JSON.parse(text));
  return `http://localhost:${port}/mcp`;
}
