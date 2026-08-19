# chrome-claude

Call `claude -p` from any web page via a keyboard shortcut, using your existing Claude Code login — no API key.

## Why

Copy-pasting text into a terminal to ask Claude something, then pasting the answer back, is slow. This extension puts Claude one shortcut away, inline in whatever page you're on. It also reuses your Claude Code subscription/login instead of requiring a separate Anthropic API key.

## How it works

```
Chrome extension (content script)
        |
        v
background service worker  --- fetch --->  http://127.0.0.1:8787/run
                                                    |
                                                    v
                                          Bun server spawns:
                                          claude -p --model ... --system-prompt ...
                                                    |
                                                    v
                                            stdout text  ---> back to the page
```

The content script never talks to the network directly — the background service worker owns the `fetch` call to avoid CORS/mixed-content issues.

## Shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl+Space` | Translate the focused input/textarea/contenteditable in place (VI->EN, EN->VI, auto-detected). Press again within 10s to undo. With text selected outside an editable field, the translation opens in the result panel instead. |
| `Ctrl+Shift+Space` | Open a menu: "Suggest customer reply", "Analyse the problem", "Screenshot & ask". |

## Requirements

- [Bun](https://bun.sh)
- Claude Code CLI installed and logged in (`claude` on `PATH`)
- Chrome

## Install

1. Start the bridge server:

   ```
   bun run server.ts
   ```

   Optional env vars: `PORT` (default `8787`), `CLAUDE_MODEL` (default `sonnet`).

2. Load the extension: open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, select the `extension/` folder.

The server must be running for the extension to work.

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `PORT` | `8787` | Port the bridge server binds to, on `127.0.0.1`. |
| `CLAUDE_MODEL` | `sonnet` | Model passed to `claude -p --model`. |
| `WARM_IDLE_MS` | `0` (never) | Idle milliseconds before the pre-warmed translate process is killed. `0` keeps it alive for the life of the server. |

## Security

- The server binds to `127.0.0.1` only — not reachable from the network.
- There is **no auth**. Any web page open in Chrome can, via the extension, trigger a call to your local `claude` CLI. A malicious or compromised page in another tab could invoke it too.
- Page content (and, for "Screenshot & ask", a screenshot) is sent to Claude as part of the prompt.
- Screenshots are written to a fixed path, `/tmp/chrome-claude-shot.png`, and overwritten on each screenshot call.
- Do not run this on a shared machine.

## Limitations

- Latency is dominated by `claude` session startup, not inference: translating one word costs about as much as a full sentence. Translation keeps one pre-warmed process idling and answers in ~2s; the other actions start a fresh session and take ~5s plus generation time.
- That warm spare holds ~290MB of RAM for as long as the server runs. Set `WARM_IDLE_MS` if you would rather give the memory back between bursts.
- The extension reads `document.body.innerText` for page content; there is no per-site parsing.
- No auto-fill of form fields with the result — you copy/paste or it replaces the focused field (translate only).

## License

MIT.

## Autostart (Linux / systemd)

`chrome-claude.service` is a systemd **user** unit. Edit the paths, then:

```sh
cp chrome-claude.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now chrome-claude.service
```

It sleeps 45s before starting so it does not compete with the rest of the login session.
