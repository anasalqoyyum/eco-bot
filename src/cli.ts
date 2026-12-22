import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { CONFIG_PATH, loadConfig, localMcpUrl } from "./config.ts";
import { login } from "./login.ts";
import { smoke } from "./smoke.ts";
import { readToken, saveToken } from "./state.ts";
import { createT3Client } from "./t3.ts";

const USAGE = `Usage:
  pnpm login [--remote]                     Sign in to T3 Code on this machine
  pnpm smoke <machine> [--prompt <text>]    Start a Scratch thread and print its replies

--remote signs in through this machine's T3 Connect address, for a browser on another device.`;

function remoteMcpUrl(): string {
  const { url, connect } = JSON.parse(
    execFileSync("t3", ["mcp", "url", "--json"], { encoding: "utf8" }),
  ) as { url: string; connect: boolean };
  if (!connect) throw new Error("T3 Connect is off here, so use a browser on this machine.");
  return url;
}

/** `login` comes before the config exists on a new machine, so it is optional here. */
function mcpUrl(): string {
  return (existsSync(CONFIG_PATH) ? loadConfig().mcpUrl : undefined) ?? localMcpUrl();
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { remote: { type: "boolean" }, prompt: { type: "string" } },
});
const [command, machine] = positionals;
const print = (line: string) => console.log(line);

const t3 = createT3Client({ mcpUrl, token: () => readToken() });

async function main(): Promise<void> {
  if (command === "login") {
    const token = await login({
      mcpUrl: values.remote ? remoteMcpUrl() : mcpUrl(),
      input: process.stdin,
      print,
    });
    print(`Signed in until ${token.expiresAt}. Token saved to ${saveToken(token)}.`);
    const { links } = await t3.links();
    for (const link of links) print(`${link.label}: ${link.status}, link expires ${link.expiresAt}`);
  } else if (command === "smoke" && machine !== undefined) {
    const config = loadConfig();
    const environmentId = config.machines[machine];
    if (environmentId === undefined) {
      throw new Error(`No machine "${machine}" in the config: ${Object.keys(config.machines).join(", ")}`);
    }
    await smoke({ t3, environmentId, runtimeMode: config.runtimeMode, prompt: values.prompt, print });
  } else {
    print(USAGE);
    process.exitCode = 2;
  }
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
