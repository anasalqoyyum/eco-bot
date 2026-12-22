# eco-bot

Anas' Eco is a Slack bot, mentioned as `@anas-eco`, that starts T3 Code threads on Anas' machines and posts the results back in the Slack thread.

The design, setup steps and phases are in [docs/spec.md](docs/spec.md). The Slack app is defined in [slack-app-manifest.yaml](slack-app-manifest.yaml).

A mention or a direct message starts a T3 Code thread, and a reply in the same Slack thread continues it. A request inside a Slack thread carries the thread's earlier messages as context.

Two messages are commands, when they are the whole message:

- `stop` in a Slack thread ends its running session and cancels the requests queued behind it.
- `machines` lists each machine with its status and projects.

## Setup

Node 22.19 or later and `pnpm`, on the machine that runs T3 Code.

```sh
pnpm install
install -Dm 600 config.example.json ~/.config/eco-bot/config.json   # then fill it in
pnpm login --remote                  # approve in a browser and choose Auto
pnpm smoke en                        # start a Scratch thread on a machine and print its replies
pnpm start                           # connect to Slack
```

- The environment IDs for `config.json` are in `t3 environment list`.
- `pnpm login` without `--remote` prints a link that opens only in a browser on this machine.
- `pnpm start` reads `ECO_BOT_SLACK_APP_TOKEN` and `ECO_BOT_SLACK_BOT_TOKEN` from `~/.config/eco-bot/slack.env`.
- The sign-in lasts 30 days. The bot sends a direct message on each of the last three days. The token is in `~/.local/state/eco-bot`, not in this repository.
- Set `postThreadLink` to `true` in `config.json` to post the T3 Code link with each start.
- Every command and the service read `~/.config/eco-bot/config.json`. Set `ECO_BOT_CONFIG` to use another file.

## Run as a service

```sh
systemctl --user enable --now ~/repo/eco-bot/deploy/eco-bot.service
journalctl --user -u eco-bot -f
```

The bot reads `config.json` and `slack.env` only when it starts. After a change, run `systemctl --user restart eco-bot`. Runs in progress continue in T3 Code, and the bot posts their replies after the restart. A new sign-in needs no restart.

Only one copy can run. Stop the service before you use `pnpm start`.

## Checks

```sh
pnpm typecheck
pnpm lint
pnpm test
```
