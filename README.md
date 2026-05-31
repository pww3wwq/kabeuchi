# kabeuchi-cli

Drive **multiple AI chat models in parallel** from your terminal — no API keys
required. `kabeuchi-cli` ("kabeuchi" / 壁打ち = *sounding board* in Japanese)
connects to a Chromium browser you are already signed into and fans a single
prompt out to several models at once (o3-pro, GPT-5.5, Gemini 3.1 Pro, …),
then collects every answer into timestamped files so you can compare them
side by side.

It talks to the browser over the Chrome DevTools Protocol (CDP) with
[Playwright](https://playwright.dev/), so it reuses your existing logged-in
session and free-tier access instead of paid API calls.

## Why

When you want a second (and third, and fourth) opinion on a design decision,
a piece of writing, or an architecture trade-off, pasting the same prompt into
several chat UIs by hand is tedious. `kabeuchi-cli` automates that round-trip:
one command, every model, one folder of answers.

## Tools

| Script | What it does |
|---|---|
| `genspark_kabeuchi.mjs` | Sends one prompt to multiple models in parallel and saves each response. |
| `audit_account.mjs`     | Fetches a public profile's bio + pinned + recent posts (X / Threads / lit.link) to JSON, for content analysis. |

## Requirements

- Node.js 18+
- A Chromium-based browser (Chrome, Brave, Edge…) launched with remote
  debugging enabled, e.g.:
  ```bash
  # macOS / Linux
  chromium --remote-debugging-port=9222

  # Windows (Brave example)
  "C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe" --remote-debugging-port=9222
  ```

## Install

```bash
git clone https://github.com/pww3wwq/kabeuchi.git
cd kabeuchi
npm install
```

## Usage

### Multi-model brainstorming

```bash
# From a prompt file
node genspark_kabeuchi.mjs --prompt-file prompts/example.txt

# Inline prompt
node genspark_kabeuchi.mjs --prompt "Critique this product idea, be blunt."

# From stdin
echo "Your prompt here" | node genspark_kabeuchi.mjs --stdin

# Pick models
node genspark_kabeuchi.mjs --prompt-file prompts/example.txt --models "o3-pro,GPT-5.5"
```

Options:

| Flag | Default | Description |
|---|---|---|
| `--prompt-file <path>` | – | Prompt file (UTF-8) |
| `--prompt <text>` | – | Inline prompt |
| `--stdin` | – | Read prompt from stdin |
| `--models <csv>` | `o3-pro,GPT-5.5,Gemini 3.1 Pro Preview` | Models to query |
| `--cdp-url <url>` | `http://127.0.0.1:9222` | Browser CDP endpoint |
| `--out-dir <path>` | `outputs/<timestamp>` | Where answers are written |
| `--gather-wait <sec>` | `60` | Initial wait before collecting answers |

### Account auditor

```bash
node audit_account.mjs --urls "https://x.com/someprofile,https://www.threads.com/@someprofile"
node audit_account.mjs --urls-file urls.txt --out outputs/audit.json
```

## Notes

- Respects the sites' login state in your own browser; it does **not** store or
  transmit credentials.
- Output folders (`outputs/`) are git-ignored.
- Selectors target third-party web UIs and may need updating as those UIs change.

## License

[MIT](LICENSE)
