# Anas' Eco: a Slack bot that starts T3 Code threads

Status: 2026-12-22. Phase 0 is done: `pnpm smoke` passed on en and on AnasAB-WSL. The phase 1 code and the sign-in reminder from phase 3 exist. `pnpm start` connects to Slack, and requests from Slack have run. Follow-ups, `stop` and `machines` from phase 2 exist, and ran against T3 Code on AnasAB-WSL without Slack.

## Goal

Anas' Eco is mentioned as `@anas-eco`. You mention it in a Slack channel, or send it a direct message. It starts a T3 Code thread on the machine you name, or on en if you name none. It posts the agent's final reply in the Slack thread, and the thread link if the config asks for it. Your replies in the Slack thread go to the same T3 Code thread.

```text
@anas-eco wsl/my-app: fix the flaky auth test      project my-app on AnasAB-WSL
@anas-eco en/ansible: why does the nginx role fail project ansible on en
@anas-eco real: what is using port 8080            new Scratch folder on Real
@anas-eco compare Bun and Node for a small API     new Scratch folder on en
```

## Recommendation

Run one small Node service on `en`, called the hub in this document because it is always on. The service connects to Slack over Socket Mode and to T3 Code on en over MCP. en reaches the other machines through T3 Code's linked environments.

```text
Slack  <-- WebSocket opened by the bot -->  bot service on en
                                               |
                                               | MCP over localhost
                                               v
                                            T3 Code on en
                                               |
                                               | linked environments
                                               v
                                            AnasAB-WSL, Real, Real-WSL, ecologie
```

- Socket Mode needs no public URL. [Slack docs][socket]
- The bot does not use a T3 Connect tunnel, so your 3 of 3 limit does not block this and you do not need to upgrade.
- T3 Code already has the MCP tools for launching, messaging, waiting for and reading threads. Each takes an `environmentId` that selects the machine. [Outside agents docs][outside]

## What exists today

Checked on this machine on 2026-12-22.

| Machine | Environment ID | Linked from en | Work needed |
| --- | --- | --- | --- |
| en | `01ed565d-8977-4038-bcce-c6829b1d7ac6` | It is the hub | None |
| AnasAB-WSL | `d3ee4763-87e9-45a7-a80e-4840bc259fb0` | Yes, since 2026-12-17 | None while it is used at least every 30 days. The smoke test moved its expiry from 2027-01-16 to 2027-01-21 |
| Real | `98ad62c9-5de8-40f6-ae16-22e59d3eb5aa` | Yes, unreachable | Bring it online before testing against it |
| Real-WSL | `bf14f5df-725f-435c-8d96-f6b34bff2a48` | Yes, unreachable | Bring it online before testing against it |
| ecologie | `47d7c8b8-1cb1-4b62-b660-e69482627703` | Yes, unreachable | Bring it online before testing against it |

- AnasAB-WSL is offline whenever Windows sleeps or shuts down. Requests for it then fail with a message in Slack.
- On AnasAB-WSL, T3 Code runs as a service and its MCP sign-in endpoint answers on `localhost`. On en the port was 3773 on 2026-12-22. The bot reads it from `~/.t3/userdata/server-runtime.json`, which T3 Code writes at each start.
- `t3 environment list` on en showed these links on 2026-12-22, all with full access. The three unreachable machines are linked through Tailscale addresses. The cause has not been checked.
- Several projects exist on both AnasAB-WSL and en. The project name alone cannot pick the machine, so a request for a project must name the machine.
- I found no Slack bot in T3 Code. A pull request that included a Slack client was [closed without merging][slackpr].

## Scope

### Version 1

- Mentions in channels and direct messages.
- Machine selection by alias, with an optional project. Requests with no alias go to en.
- A new T3 Code thread per Slack request. Git projects get a new worktree from the remote default branch.
- Replies in the Slack thread continue the T3 Code thread. In channels each reply must mention the bot. In direct messages it does not.
- The thread link, a final reply, and a notice when the run fails or needs you.
- `machines` lists aliases, status and projects. `stop` inside a Slack thread interrupts the run.
- Access limited to listed Slack user IDs.

### Phase 4

- `catchup` summaries of a channel or Slack thread.
- Recurring check-ins delivered in Slack.

### Later

- Answering an agent's questions from Slack.
- Choosing the model or provider in the command.
- Sending Slack files to the agent.
- Progress updates during a run.

### Out of scope

- Approving permission requests from Slack. T3 Code's MCP tools can answer questions, but they cannot approve permission requests.
- Use by teammates. Every allowed user can run code on your machines as you.
- Listing the app in the Slack Marketplace, which does not accept Socket Mode apps.

## Behavior

### Command format

`[<alias>[/<project>][@<model>]:] <prompt>` or `@<model>: <prompt>`

- The target ends with a colon. Without the colon, a message such as "real quick, what is..." would go to Real.
- The bot matches the target without a language model, so a prompt cannot change the machine or model.
- With no target, the bot uses `defaultMachine`, which is en, and a new Scratch folder.
- The project must match one project title on that machine, ignoring case. No match or several matches returns the list of projects.
- `@<model>` (or `@<provider>/<model>` when several providers offer the same model ID) selects the model via `orchestrator_capabilities`. Unknown or disabled models are rejected with the machine's offered list.
- With an alias and no project, the bot launches with `scratch: true`.
- A project whose repository has a remote gets a new worktree. T3 Code marks these with `repositoryIdentity`. Any other project uses the T3 Code default for that project.
- Aliases ignore case, because phone keyboards capitalize the first word.
- An unknown alias before a slash, such as `wls/my-app:`, returns the list of aliases. Other text before a colon, including an email like `alice@example.com:`, is part of the prompt.

### New request

1. Slack delivers `app_mention` or `message.im`. The bot must acknowledge it within three seconds, so the launch runs after the acknowledgement.
2. The bot drops events from other workspaces, unlisted users and bots.
3. It saves the Slack channel and message timestamp in SQLite. A repeated delivery finds the saved row and stops.
4. It calls `t3_thread_launch` with the environment, project, prompt, runtime mode and a `clientRequestId` built from the Slack channel and timestamp.
5. It replies in the Slack thread with the machine and project. With `postThreadLink: true` it adds the link: `https://app.t3.codes/threads/<environmentId>/<threadId>`. The default is `false`. Messages that send you to T3 Code, such as "needs input", always have the link.
6. It calls `t3_thread_wait` in a loop. Each call waits at most 45 seconds. T3 Code forwards a wait for a linked machine and applies the same limit there. [Source][forward]
7. A wait does not end when the agent asks a question or needs approval. After each wait that times out, the bot reads `pendingRequestCount` with `t3_thread_read`. T3 Code's own CLI does the same. [Source][cliwait]
8. The bot passes `untilDelegatedWorkSettled: true`. The wait then ends after the run's subagents finish, and `resultRun` names the run with the final answer.
9. It reads the last agent message of that run with `t3_thread_read` and posts it.

### Follow-up

A message that names no machine continues the newest session of its Slack thread. A message that names a machine starts a new session there.

The bot looks up the Slack thread in SQLite and calls `t3_thread_send` with `mode: "queue"`. Each Slack message then gets its own run and its own reply.

### Commands

A message is a command only when its whole text is the command, ignoring case. `stop the nginx container` is a prompt.

`stop` ends the unfinished runs of its Slack thread:

- The bot calls `t3_thread_interrupt` with `stop: true`, which does what the Stop button in T3 Code does. It interrupts the run and pauses the queue, so the next queued request cannot start.
- The bot then cancels the queued requests that came from this Slack thread. Messages queued in T3 Code itself stay paused.
- The `stop` command posts one message for all of them. A run that finishes just before the stop still posts its answer.
- A follow-up after `stop` continues the same session.

`machines` lists each alias with its link status and project titles. It asks only reachable machines for projects, and a machine that does not list them within 15 seconds does not affect the others.

### Slack thread as context

A request inside a Slack thread carries the earlier messages of that thread, marked as context and not as instructions. A new session gets all of them. A follow-up gets only the messages since the last request, because the session has the rest.

- Above 50,000 characters, the bot keeps the first message and the newest ones, and says how many it left out.
- Files appear as names only. Text inside forwarded messages is not included.
- When someone who is not on the allowlist wrote in the thread, a new session starts with `runtimeMode: "approval-required"`, and the bot says so. An instruction in that text then cannot run a command by itself.
- A session keeps its mode, so a follow-up leaves out new messages from people who are not on the allowlist, and the bot says how many.

### Catch-up, phase 4

`catchup` in a Slack thread summarizes that thread. `catchup 24h` in a channel summarizes that period. The bot reads the messages from Slack and asks the agent for a summary, decisions and next steps.

Those messages come from other people and could contain instructions aimed at the agent. The bot marks them as untrusted and launches catch-ups with `runtimeMode: "approval-required"`, so an instruction inside them cannot run a command without your approval. A bot token can read only conversations the bot is a member of.

### Recurring check-ins, phase 4

You ask for a check-in in plain language. The agent creates it with T3 Code's own `schedule_task` tool, bound to its thread. The bot polls the T3 Code threads it knows about and posts every finished run that it has not posted yet. T3 Code runs the schedule, so the bot does not need a scheduler.

### Failures

| Case | Bot behavior |
| --- | --- |
| Target machine is offline | Checks `t3_environment_links` before the launch and says so in the Slack thread. It does not queue the request. |
| Target machine or T3 Code goes offline during a run | Says so once after three failed waits, keeps trying, and posts the reply when the machine answers. |
| Agent asks a question | Posts the question and its numbered options in the Slack thread, and sends your reply back with `t3_pending_request`. |
| Agent waits for permission approval | Posts "needs input" with the thread link. You approve in T3 Code. |
| Launch response is lost | Sends the same launch once more with the same `clientRequestId`. T3 Code answers with the thread it already made. [Source][replay] A lookup first would add nothing, because an empty result can mean that the launch is still in flight. The ID is valid only within one sign-in. |
| Bot restarts during a run | Reads unfinished runs from SQLite and continues waiting. If the restart came during the launch, the bot repeats the launch as above. |
| Hub is offline | Slack requests get no reply. This is the main cost of using one hub. |
| Reply exceeds 12,000 characters | Posts the first part and the thread link. Slack limits `markdown_text` to 12,000 characters. |
| T3 Code sign-in is close to expiry | Checks every hour. Sends you a direct message 3, 2 and 1 days before, and once after it expired. SQLite records each reminder, so a restart does not repeat it. |

## Security

Anyone who controls an allowed Slack account can run code on all linked machines as your OS user.

- Allow one workspace ID and your user ID only. Ignore everything else without replying.
- Approve the bot at **Auto** in T3 Code, and pass a `runtimeMode` on every launch, `auto` except as described under "Slack thread as context". If the mode is omitted, T3 Code uses the highest mode the client was approved for.
- **Supervised** mode stalls, because the bot cannot approve permission requests.
- Store the Slack tokens and the T3 Code token in files with mode `0600`, outside the repository.
- Do not log prompts or replies. SQLite holds the text of a request until its launch succeeds, so a restart can repeat the launch. The bot then deletes it.
- Downloading Slack files requires `files:read` on the Slack app. Binary and image attachments upload to the hub (`en`) via `t3_attachment_prepare_upload`; T3 Code's peer forwarding does not yet support attachments on linked machines, so only plain text files are forwarded to linked machines.
- Agent replies can contain source code. In a channel, every member can read them. Prefer direct messages for private repositories.

## What each request type depends on

| Request | Works from | Depends on |
| --- | --- | --- |
| Code work and machine checks | Phase 1 | The project and the agent on the target machine |
| Look something up, compare options, draft a document | Phase 1 | The agent on en |
| Reply to continue, `stop` | Phase 2 | The saved link between the Slack thread and the T3 Code thread |
| Catch-up summaries | Phase 4 | The history scopes, and the bot being in the channel |
| Recurring check-ins | Phase 4 | T3 Code scheduled tasks, and the target machine being online |

The Slack description leaves out the two phase 4 features. Add them to it when they work.

Requests that use connected apps, such as a calendar, depend on the apps connected to the agent on the target machine. T3 Code on en has no MCP servers configured in its own settings. I have not checked the ones configured in Claude or Codex on en.

## Implementation

- Node 22.19 or later, TypeScript, `pnpm`. This version runs TypeScript without a build and includes SQLite, so the bot needs neither a build step nor a native SQLite package. Node 20 has neither feature.
- `@slack/socket-mode` 3.2.1 and `@slack/web-api` 8.10.0 for Slack. `@slack/bolt` builds on both, and adds Express and an OAuth server that the bot does not use.
- `@modelcontextprotocol/client` 2.6.0 for T3 Code. It is the stable release line and replaces `@modelcontextprotocol/sdk`. It contains only the client, while `sdk` 1.32.3 also installs Express and Hono for servers. Its OAuth functions run one step at a time, which `login` needs to accept a pasted address, and its transport takes a plain function that returns the token.
- SQLite with one table: Slack channel, Slack thread timestamp, message timestamp, environment ID, T3 thread ID, run ID and status. It also has the machine, the project and, before the launch, the text.
- A systemd user service on the hub, in `deploy/eco-bot.service`. A lock file in `~/.local/state/eco-bot` keeps a second copy from starting.

Configuration, in `~/.config/eco-bot/config.json`, or in the file that `ECO_BOT_CONFIG` names. The bot reads it at start, so a change needs `systemctl --user restart eco-bot`.

```json
{
  "slackTeamId": "T...",
  "allowedUserIds": ["U..."],
  "runtimeMode": "auto",
  "postThreadLink": false,
  "defaultMachine": "en",
  "machines": {
    "wsl": "d3ee4763-87e9-45a7-a80e-4840bc259fb0",
    "en": "01ed565d-8977-4038-bcce-c6829b1d7ac6",
    "real": "98ad62c9-5de8-40f6-ae16-22e59d3eb5aa",
    "real-wsl": "bf14f5df-725f-435c-8d96-f6b34bff2a48",
    "ecologie": "47d7c8b8-1cb1-4b62-b660-e69482627703"
  }
}
```

`mcpUrl` is optional and replaces the address that the bot finds by itself. `models` is an optional ordered list of `{ model, provider?, effort?, options? }` entries; the bot uses the first available entry by default and automatically falls back through the list when a run fails with a rate-limit or usage-exhausted error.

### T3 Code sign-in expires every 30 days

MCP clients sign in with OAuth. The token lasts 30 days, T3 Code issues no refresh token, and only links between machines renew on use. [Source][auth] You therefore run `pnpm login` about once a month. The token and its expiry are in `~/.local/state/eco-bot/t3-token.json`, with mode `0600`.

`pnpm login` prints a `localhost` link, which opens only in a browser on en. `pnpm login --remote` prints a link through en's T3 Connect address, which opens on any device. The resulting token also works on `localhost`. After approval on another device, the last page fails to load, and you paste its address into the terminal. T3 Code accepts the code in it for 60 seconds. [Source][oauth]

Links renew each time they are used and expire after 30 days without use.

## What you need to set up

### 1. Bring the other machines online

en is linked to the other four machines. Real, Real-WSL and ecologie must be running T3 Code and connected to Tailscale before the bot can use them. `t3 environment list` on en shows them as reachable when they are ready.

### 2. Create a personal Slack workspace

A Slack account belongs to one workspace, and one person can have accounts in several. [Slack help][join]

1. Open <https://slack.com/get-started#/createnew> and sign in with a personal email address. A company email may also work, but company policy can restrict it.
2. Name the workspace and skip the invitations.
3. In the Slack app, add the workspace next to your company one. You can switch between them in the sidebar.

The free plan is enough. It allows 10 apps and shows 90 days of messages. [Slack help][free]

### 3. Create the Slack app

You own the personal workspace, so you can approve the app yourself. A company workspace may require admin approval.

1. Open <https://api.slack.com/apps>, choose **Create New App**, then **From a manifest**, and paste this:

   ```yaml
   _metadata:
     major_version: 1
   display_information:
     name: "Anas' Eco"
     description: "Anas' Eco turns Slack messages into agent sessions on Anas' own machines and posts the results back in the thread."
     long_description: |-
       Mention @anas-eco or send it a direct message, and it starts a Code agent on Anas' machines. The answer arrives in the same Slack thread.

       What to send it
       • Code work: fix a bug, review a change, or explain how something works. Start with "machine/project:" or "machine@model:" to choose where and how it runs.
       • Machine checks: ask what is running, what failed, or what is filling the disk.
       • Summaries and check-ins: send "catchup 24h" in a channel (or "catchup" in a thread) to summarize messages, or ask in plain language for a recurring check-in.
       • Everything else: look something up, compare options, or draft a document. No machine name needed.

       Reply in the thread to keep going, answer an agent's question, or say "stop" to end the run. Only Anas can start work with it.
   features:
     app_home:
       messages_tab_enabled: true
       messages_tab_read_only_enabled: false
     bot_user:
       display_name: anas-eco
       always_online: true
   oauth_config:
     scopes:
       bot:
         - app_mentions:read
         - chat:write
         - im:history
         - channels:history
         - groups:history
         - files:read
   settings:
     event_subscriptions:
       bot_events:
         - app_mention
         - message.im
     org_deploy_enabled: false
     socket_mode_enabled: true
     token_rotation_enabled: false
   ```

   The same manifest is in `slack-app-manifest.yaml` in the repository root. The app is named "Anas' Eco". The bot user is named `anas-eco`, because Slack builds the mention name from it and replaces apostrophes and spaces. `channels:history` and `groups:history` let the bot read the thread a request is in, and later `catchup`.

2. Under **Basic Information → App-Level Tokens**, create a token with `connections:write`. It starts with `xapp-`.
3. Install the app to the workspace and copy the bot token. It starts with `xoxb-`.
4. Copy your Slack member ID from your profile, and the workspace ID.
5. Invite the bot to each channel where you want to mention it.

Do not paste the tokens into chat. Put them in `~/.config/eco-bot/slack.env` on en with mode `0600`, as `ECO_BOT_SLACK_APP_TOKEN` and `ECO_BOT_SLACK_BOT_TOKEN`. The bot reads the file itself, so no other program inherits the tokens.

### 4. Approve the bot in T3 Code

Run `pnpm login --remote` on en in a terminal, open the link, choose **Auto** and approve. On another device, paste the address of the last page into the terminal within 60 seconds.

## Phases

| Phase | Work | Done when |
| --- | --- | --- |
| 0. Check the T3 Code side | Sign in as an outside MCP client. Launch, wait, read and send on en and on AnasAB-WSL. | A script on en starts a thread on AnasAB-WSL and prints its reply. |
| 1. New requests | Slack app, command parsing, allowlist, launch, link and final reply. | A mention starts the right project on each linked machine that is online. |
| 2. Conversations | Follow-ups, `stop`, `machines`, SQLite recovery. | A follow-up reaches the same thread, and a bot restart loses no reply. |
| 3. Operation | systemd service, expiry warning, offline messages. | The bot survives a hub reboot. |
| 4. Catch-up and check-ins | `catchup` and recurring check-ins. | A channel summary and a scheduled check-in both arrive in Slack. |

Phase 0 results, from `pnpm smoke` on 2026-12-22 on en and on AnasAB-WSL:

- Launch, wait, read and send worked on both, in **Auto** mode.
- The same launch sent twice with one `clientRequestId` returned the same thread on both.
- A 45-second wait on AnasAB-WSL timed out after 45.2 seconds, and the next wait returned the finished run. A linked machine needs no special handling.
- Listing links and projects worked. No machine had two projects with the same title.

Not tested: a run that asks for input, a launch in a project worktree, a connection that drops during a launch, and a machine that goes offline during a run.

Tests to keep: command parsing, the allowlist, repeated Slack deliveries and restart recovery.

## Alternatives

| Option | Benefit | Why not |
| --- | --- | --- |
| One bot service and one Slack app per machine, using `t3 thread start` | No monthly sign-in, no links, and no single hub. You would mention `@en` or `@real`. | Three Slack apps, six tokens and three services. One app cannot be shared, because Slack may send an event to any open connection. |
| Slack calls T3 Code webhook tasks directly | No bot service | T3 Code checks a signature over the request body, while [Slack signs][signing] the version, timestamp and body together. Replies would also need separate code. |
| The bot starts T3 Code workflows with `t3 workflow start` | No monthly sign-in, and workflows can use linked machines | Workflows are a Labs feature, and their threads are hidden from the sidebar. |
| Connect to each machine's own MCP URL | No links between machines | A separate monthly sign-in for each machine. |

The first alternative is the best fallback if the monthly sign-in is unacceptable.

## Open decisions

1. Do you want to move to the company workspace later? Recommendation: stay in the personal one unless teammates need to see the replies. Agent replies from company repositories would be stored in whichever workspace you use, so check company policy before using the bot for them in a personal workspace.
2. Is **Auto** the right permission mode? Recommendation: yes.

Decided on 2026-12-22: en is the hub because it is always on.

## Sources

- T3 Code at commit `58bc331`: [outside agents][outside], [linking environments][remote], [session lifetime][auth], [launch defaults][launch], [webhook signature check][webhook]
- Slack: [Socket Mode][socket], [Events API][events], [app_mention][mention], [chat.postMessage][post], [app manifest limits][manifest], [request signing][signing]

[outside]: https://github.com/pingdotgg/t3code/blob/58bc331d9de49cf427bc391fc807abc078efef2d/docs/user/outside-agents.md
[remote]: https://github.com/pingdotgg/t3code/blob/58bc331d9de49cf427bc391fc807abc078efef2d/docs/user/remote-access.md
[auth]: https://github.com/pingdotgg/t3code/blob/58bc331d9de49cf427bc391fc807abc078efef2d/apps/server/src/auth/EnvironmentAuth.ts#L1708-L1786
[launch]: https://github.com/pingdotgg/t3code/blob/58bc331d9de49cf427bc391fc807abc078efef2d/apps/server/src/mcp/toolkits/project/handlers.ts#L322
[forward]: https://github.com/pingdotgg/t3code/blob/58bc331d9de49cf427bc391fc807abc078efef2d/apps/server/src/peer/PeerForwarding.ts#L236-L262
[cliwait]: https://github.com/pingdotgg/t3code/blob/58bc331d9de49cf427bc391fc807abc078efef2d/apps/server/src/cli/thread.ts#L50-L54
[replay]: https://github.com/pingdotgg/t3code/blob/58bc331d9de49cf427bc391fc807abc078efef2d/apps/server/src/mcp/toolkits/project/handlers.ts#L350-L356
[oauth]: https://github.com/pingdotgg/t3code/blob/58bc331d9de49cf427bc391fc807abc078efef2d/apps/server/src/auth/McpOAuth.ts
[webhook]: https://github.com/pingdotgg/t3code/blob/58bc331d9de49cf427bc391fc807abc078efef2d/apps/server/src/scheduledTasks/webhookVerification.ts
[slackpr]: https://github.com/pingdotgg/t3code/pull/54023
[socket]: https://docs.slack.dev/apis/events-api/using-socket-mode
[events]: https://docs.slack.dev/apis/events-api
[mention]: https://docs.slack.dev/reference/events/app_mention
[manifest]: https://docs.slack.dev/reference/app-manifest
[post]: https://docs.slack.dev/reference/methods/chat.postMessage
[join]: https://slack.com/help/articles/212675257-Join-a-Slack-workspace
[free]: https://slack.com/help/articles/115002422943
[signing]: https://docs.slack.dev/authentication/verifying-requests-from-slack
