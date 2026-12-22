# eco-bot

Anas' Eco is a Slack bot, mentioned as `@anas-eco`, that starts T3 Code threads on Anas' machines and posts the results back in the Slack thread.

The design, setup steps and phases are in [docs/spec.md](docs/spec.md). The Slack app is defined in [slack-app-manifest.yaml](slack-app-manifest.yaml).

The T3 Code side and the request handling exist. The Slack connection does not exist yet, so there is no command that starts the bot.

## Setup

Node 22.18 or later and `pnpm`, on the machine that runs T3 Code.

```sh
pnpm install
cp config.example.json config.json   # then fill in the environment IDs from `t3 environment list`
pnpm login --remote                  # approve in a browser and choose Auto
pnpm smoke en                        # start a Scratch thread on a machine and print its replies
```

- `pnpm login` without `--remote` prints a link that opens only in a browser on this machine.
- The sign-in lasts 30 days. The token is in `~/.local/state/eco-bot`, not in this repository.
- `config.json` is ignored by Git. Set `ECO_BOT_CONFIG` to use another path.

## Checks

```sh
pnpm typecheck
pnpm lint
pnpm test
```
