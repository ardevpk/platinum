# @platinum-dev/cli

`pt` — command-line client for [Platinum](https://github.com/kortix-ai/platinum)
sandbox microVMs.

> **Not on npm yet.** Until the first publish, run from source:
> `bun packages/cli/src/index.ts …` — or `bun run build` for a portable
> `dist/pt.js`, and `bun run build:bin` for self-contained binaries.

## Commands

```
pt health
pt sandbox create [--template T] [--cpu N] [--ram M] [--disk G] [--no-wait]
pt sandbox list [--state S] [--limit N]
pt sandbox get <id>
pt sandbox exec <id> -- <cmd> <args...>
pt sandbox sh <id> "<script>"
pt sandbox expose <id> <port>
pt sandbox delete <id>
pt template list
```

`exec`/`sh` stream the command's stdout/stderr through and exit with the guest
command's exit code, so `pt` composes in shell pipelines.

## Credentials

Environment variables win; `~/.pt/config.json` is the fallback:

```sh
export PT_API_URL=https://api.platinum.dev
export PT_TOKEN=pt_live_...        # mint in the dashboard → API keys
```

```json
// ~/.pt/config.json
{ "token": "pt_live_...", "api_url": "https://api.platinum.dev" }
```

## Example

```sh
id=$(pt sandbox create --template pt-base --ram 512)
pt sandbox exec "$id" -- uname -a
pt sandbox sh "$id" 'echo hello > /tmp/x && cat /tmp/x'
pt sandbox delete "$id"
```

## License

MIT
