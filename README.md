# eco-bot

Anas' Eco is a Slack bot, mentioned as `@anas-eco`, that starts T3 Code threads on Anas' machines and posts the results back in the Slack thread.

The design, setup steps and phases are in [docs/spec.md](docs/spec.md). The Slack app is defined in [slack-app-manifest.yaml](slack-app-manifest.yaml).

A mention or a direct message starts a T3 Code thread, and a reply in the same Slack thread continues it. A request inside a Slack thread carries the thread's earlier messages as context. `stop` and `machines` do not work yet.

## Setup

Node 22.19 or later and `pnpm`, on the machine that runs T3 Code.

```sh
pnpm install
cp config.example.json config.json   # then fill in the environment IDs from `t3 environment list`
pnpm login --remote                  # approve in a browser and choose Auto
pnpm smoke en                        # start a Scratch thread on a machine and print its replies
pnpm start                           # connect to Slack
```

- `pnpm login` without `--remote` prints a link that opens only in a browser on this machine.
- `pnpm start` reads `ECO_BOT_SLACK_APP_TOKEN` and `ECO_BOT_SLACK_BOT_TOKEN` from `~/.config/eco-bot/slack.env`.
- The sign-in lasts 30 days. The bot sends a direct message on each of the last three days. The token is in `~/.local/state/eco-bot`, not in this repository.
- Set `postThreadLink` to `true` in `config.json` to post the T3 Code link with each start.
- `config.json` is ignored by Git. Set `ECO_BOT_CONFIG` to use another path.

## Run as a service

```sh
systemctl --user enable --now ~/repo/eco-bot/deploy/eco-bot.service
journalctl --user -u eco-bot -f
```

## Checks

```sh
pnpm typecheck
pnpm lint
pnpm test
```
