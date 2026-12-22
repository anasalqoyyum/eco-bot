import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { configPath, loadConfig, localMcpUrl } from "./config.ts";
import { createBot } from "./bot.ts";
import { acquireLock } from "./lock.ts";
import { login } from "./login.ts";
import { remindOfExpiry } from "./reminder.ts";
import { createSlack } from "./slack.ts";
import { smoke } from "./smoke.ts";
import { readToken, saveToken, stateDir } from "./state.ts";
import { Store } from "./store.ts";
import { createT3Client } from "./t3.ts";

const REMINDER_INTERVAL_MS = 60 * 60 * 1000;

const USAGE = `Usage:
  pnpm start                                Connect to Slack and run the bot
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
  return (existsSync(configPath()) ? loadConfig().mcpUrl : undefined) ?? localMcpUrl();
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { remote: { type: "boolean" }, prompt: { type: "string" } },
});
const [command, machine] = positionals;
const print = (line: string) => console.log(line);

const t3 = createT3Client({ mcpUrl, token: () => readToken() });

async function start(): Promise<void> {
  const config = loadConfig();
  const slack = createSlack();
  // Two copies would both post the replies of the runs they recover.
  const lock = acquireLock(join(stateDir(), "eco-bot.lock"));
  const store = new Store(join(stateDir(), "eco-bot.sqlite"));
  const bot = createBot({
    config,
    t3,
    store,
    reply: slack.post,
    readThread: slack.readThread,
    log: print,
  });
  const remind = () =>
    remindOfExpiry({
      token: readToken,
      store,
      userIds: config.allowedUserIds,
      post: slack.post,
    }).catch((error: unknown) => print(`The sign-in reminder failed: ${String(error)}`));

  // Reads the unfinished requests before new events arrive, and finishes them in the background.
  void bot.recover();
  await slack.connect(config.slackTeamId, (payload) => void bot.handle(payload));
  print("Connected to Slack.");
  void remind();
  setInterval(remind, REMINDER_INTERVAL_MS);

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      // Runs in progress continue in T3 Code, and the next start picks them up.
      void slack.disconnect().finally(() => {
        lock.release();
        process.exit(0);
      });
    });
  }
}

async function main(): Promise<void> {
  if (command === "start") {
    await start();
  } else if (command === "login") {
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
