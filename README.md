# pi-usage-bars

Subscription quota for **opencode-go**, **Anthropic (Claude)** and **OpenAI Codex (`openai-codex`)** in the [pi](https://pi.dev) footer, placed on the right next to the model and effort/thinking text.

OpenAI usage is shown only for models using pi's `openai-codex` provider with a Codex subscription login. Pi's separate `openai` provider, including its ChatGPT login and API keys, is not supported.

```
~/Projects/my-app (main)                              ↑12.3k ↓4.1k R88k 23.4%/200k
                  Go 5h 0%(4h38) w 12%(21h43) m 41%(28d14)  (opencode-go) glm-5.4 • high
```

Only the provider backing the **currently selected model** is shown. Switch to any other provider and the quota segment disappears (and polling stops).

## Install

```bash
pi install git:github.com/Catfish-Interactive/pi-usage-bars
```

Or try it for a single run without touching settings:

```bash
pi -e git:github.com/Catfish-Interactive/pi-usage-bars
```

Requires pi 1.8+ and Node 22.6+.

## What you get

| Provider | Windows | API |
|---|---|---|
| `opencode-go` | rolling **5h**, **weekly**, **monthly** | `GET https://opencode.ai/zen/go/v1/usage` |
| `anthropic` | **5h** (`five_hour`), **weekly** (`seven_day`) | `GET https://api.anthropic.com/api/oauth/usage` |
| `openai-codex` | Subscription windows, typically **5h** and **weekly** | `GET https://chatgpt.com/backend-api/wham/usage` |

Anthropic exposes no monthly window, so none is shown for Claude. Codex windows depend on the subscription; their labels reflect the durations reported by OpenAI.

Each window renders as `<label> <pct>%(<time until reset>)`, colour-coded by utilization: green below 50%, yellow at 50%+, red at 80%+.

## `/usage`

`/usage` toggles a detail panel with bars and full reset countdowns for the active provider:

```
usage  0m ago
  Go      5h ██░░░░░░░░  18%  resets in 4h38m
           w ███░░░░░░░  31%  resets in 21h43m
           m ████░░░░░░  41%  resets in 28d14h
  /usage to hide
```

## How authentication works

No config file, no separate token, nothing to keep in sync. Credentials are resolved through pi's own registry:

```ts
ctx.modelRegistry.getProviderAuth("opencode-go")   // { auth: { apiKey, headers } }
ctx.modelRegistry.getProviderAuth("anthropic")     // OAuth access token, refreshed by pi
ctx.modelRegistry.getProviderAuth("openai-codex")   // ChatGPT OAuth access token, refreshed by pi
```

So whatever you did in `/login` is what gets used, including OAuth refresh. The extension never reads another application's credential store.

## Behaviour

- Refreshes every 60s, and immediately on `/model` changes. Responses are cached per provider for 60s, so flipping models does not refetch.
- Requests time out after 10s; failures show as `Go !` / `Claude !` rather than disappearing silently.
- In non-TUI modes (print/JSON) there is no footer to draw into, so it stays quiet.

### Caveats

- Codex usage requires a ChatGPT subscription login via pi's `openai-codex` provider. Its usage endpoint is undocumented and may change.
- The extension installs a **custom footer**, replacing pi's built-in one so the quota can sit beside the model text. It reproduces the built-in layout (cwd + branch + session name, token totals, cache-hit rate, cost, context usage, and other extensions' `setStatus` lines) but does **not** show pi's `(auto)` auto-compact marker or virtual-model routing arrow.
- If another extension calls `ui.setFooter()` after this one, that footer wins and the quota line is not rendered.

## Development

```bash
npm test        # pure-logic tests: parsing, formatting, width math
```

The extension has no runtime dependencies and no imports from pi packages beyond types, so the pure functions run directly under `node --experimental-strip-types`.

Layout:

```
extensions/pi-usage-bars/index.ts   # everything: fetch, parse, render, footer
tests/usage-bars.test.ts            # node:test suite
```

## License

MIT © Catfish Interactive
