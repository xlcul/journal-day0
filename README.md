# JOURNAL — 9:16 Daily Notebook

A minimal, tactile **9:16 portrait** local & self-hostable web journaling app backed by plain-text **Markdown files**, paired with a terminal CLI (`journal`).

## Features
- **9:16 Portrait Window** with warm paper-and-ink theme (+ one-click dark ink mode) and collapsible archive sidebar.
- **Lazy Time-of-Day Sections**:
  - **Morning**: `05:00 – 12:59`
  - **Afternoon**: `13:00 – 17:59`
  - **Evening**: `18:00 – 04:59` (entries between `00:00` and `04:59` attach to the previous day's Evening)
  - Sections are **only created and timestamped** once that window has arrived and you start writing.
- **Pagination (`PAGE 1/2`)** inside the 9:16 frame (`Alt+[` / `Alt+]`).
- **Slash Commands (`/`) for Android & PC**: Type `/` in any line to trigger `/time`, `/todo`, `/done`, `/emoji`, `/divider`, `/next`, `/prev`, `/sidebar`, `/today`, `/theme`, or `/help` without needing desktop modifier keys.
- **Emoji & Kaomoji Search**: Type `:shrug:`, `:sigh:`, `:yay:`, `:coffee:`, etc. for inline autocomplete.
- **Interactive Checkboxes**: Type `- [ ] ` or `[] ` (or `Ctrl+Shift+L`), toggle with click or `Ctrl+Enter`.
- **Timestamp Insert Shortcut**: Press `Alt+T` (or `Ctrl+Shift+T`) to insert `[HH:MM] `.
- **Live Sync (SSE)**: Entries sent from the terminal appear immediately in your open browser window.
- **Plain Markdown Storage**: Saved to `data/YYYY/MM/YYYY-MM-DD.md` — portable, git-friendly, and directly editable in Neovim.
- **Day 0 / Day -1 Epochs**: A living Day 0 anchor document defines rolling epochs. Entries are numbered virtually relative to the active epoch (`DAY 1`, `DAY 2`, …, with `DAY -1` reserved for coupled context and earlier archived days as `DAY -2`, `DAY -3`, …). Promote a new Day 0 to archive the outgoing epoch and one-shot generate a fresh Day -1 context page.

## Day 0 / Day -1

- **Pinned sidebar cards** show `DAY 0` (with an amber dot when edited since the epoch committed) and `DAY -1`. With a draft active, the cards become `DAY 0 (DRAFT)`, read-only `PREV DAY 0`, and `DAY -1`.
- **Editing Day 0**: Changes save automatically. Navigating away from live Day 0 with unacknowledged edits opens a rollover prompt: *Start New Day 0* archives the current epoch and regenerates Day -1, while *Keep Current Epoch* acknowledges the edit and keeps evolving the same epoch.
- **Draft flow**: `+ New` or `/newday0` starts a blank Day 0 draft. Toggle **drafting · Ref** to inspect the previous Day 0 and Day -1 in a read-only reference pane (compact strip on narrow screens, side-by-side on wide screens). **Discard** removes the draft; **Commit** promotes it to a new epoch.
- **Day -1 page**: The upper textarea is **Pinned** (persistent user-authored steering). The lower textarea is **Generated** and automatically refreshed after each rollover through a single OpenAI-compatible chat completions call. Manual edits are kept and marked `edited`. Use `↻` (or **Retry** after a failure) to open the regenerate modal with optional extra instructions.
- **Epoch archive**: Sidebar footer lists every epoch with its start/close timestamps and Day 0 / Day -1 snapshots.
- **LLM configuration**: Set `JOURNAL_LLM_API_KEY` (or `OPENAI_API_KEY`) and optionally `JOURNAL_LLM_API_URL` (default `https://api.openai.com/v1`) and `JOURNAL_LLM_MODEL` (default `gpt-4o-mini`). Generation failures are non-blocking: the failure is recorded on Day -1 with a Retry action, and the original extra instructions are preserved for the next retry.
- **Persistence**: Epoch state is stored atomically in `data/day0-state.json`; journal entries stay in plain Markdown.

---

## Quick Start (HTTPS by default)

```bash
npm install
npm start
```

On first start, the server automatically generates a self-signed ECDSA TLS certificate in `certs/key.pem` and `certs/cert.pem` (including SANs for `localhost`, `127.0.0.1`, `192.168.43.1`, and your current LAN/hotspot IPs) and serves at **`https://localhost:3456`**.

- Regenerate certs with extra IPs: `npm run cert 192.168.137.1`
- Bring your own cert (e.g. Tailscale / mkcert / Let's Encrypt): set `TLS_KEY=/path/key.pem` and `TLS_CERT=/path/cert.pem`
- Run plain HTTP if behind a reverse proxy: `npm run start:http` (or `HTTPS=false npm start`)

### Install the CLI globally

```bash
npm link
```

Now you can run from anywhere:

```bash
journal qt            # Prints last 5 lines, opens multi-line input, saves WITH HH:MM subheading
journal q             # Prints last 5 lines, opens multi-line input, saves WITHOUT subheading
journal qt -n 3       # Show last 3 lines of context before writing
journal "Morning pour-over coffee :coffee:"
journal -t "Pick up groceries"
journal -T "Deep focus block"
journal read
journal open          # Opens a dedicated 9:16 browser app window (450x800)
journal nvim          # Opens today's Markdown file directly in Neovim
```
*(In `journal qt` / `journal q`: `Enter` inserts a new line, `Shift+Enter` or `Ctrl+D` saves, `Ctrl+C` cancels.)*

---

## Hosting on Android (HTTPS Over Hotspot!)

Because `journal-app` has **zero native C++ dependencies**, it runs effortlessly on Android using **Termux** and serves your laptop over **HTTPS** whenever it's connected to your phone's Wi-Fi hotspot.

### 1. On your Android phone (Termux)
Install Termux from F-Droid, then run:

```bash
pkg update && pkg install nodejs openssl git
# Copy or clone journal-app onto your phone, then:
cd journal-app
npm install

# Keep Android from sleeping the server while running
termux-wake-lock

# Start the HTTPS server (auto-generates certs/ and binds to 0.0.0.0:3456)
npm start
```

On startup, the server prints every reachable HTTPS URL, for example:
```text
  Local:    https://localhost:3456
  Network:  https://192.168.43.1:3456  (ap0)
```
*(If your hotspot uses a different IP, regenerate the cert with it included: `npm run cert <phone-hotspot-ip>`.)*

### 2. On your computer (connected to the phone's hotspot)
- **Web UI**: Open `https://<phone-hotspot-ip>:3456` in your browser (accept the one-time self-signed certificate prompt, or trust `certs/cert.pem`).
- **Terminal CLI**: Add to your shell profile (`~/.bashrc` or `~/.zshrc`):
  ```bash
  export JOURNAL_URL="https://192.168.43.1:3456"
  # Recommended: copy certs/cert.pem from the phone and pin it:
  export JOURNAL_CA_CERT="$HOME/.journal-phone-cert.pem"
  # Or for quick testing without copying the cert:
  # export JOURNAL_INSECURE=1
  # Optional if you set JOURNAL_TOKEN on the phone:
  # export JOURNAL_TOKEN="your-secret-token"
  ```
  Now `journal qt` writes straight to your phone's Markdown journal over HTTPS and appears live on both devices!

### 3. Optional Docker Self-Hosting

```bash
docker compose up -d
```
