# Hydra

**Hydra** is a fast, clean, strict-localhost (`127.0.0.1:3026`) multi-provider text AI studio and unified local SDK gateway bringing **Grok**, **Gemini**, and **GPT** together in one interface.

## Highlights

- **Three Frontier AI Heads in One Studio**: Switch seamlessly between **Grok** (`xAI`), **Gemini** (`Google v1beta`), and **GPT** (`OpenAI`)—even mid-conversation—with full **Thinking Level** controls (`Off`, `Low`, `Medium`, `High`, `xHigh`, `Max`, `Auto`).
- **Simple Key Management (`/key-management`)**: Zero hardcoded secrets. Enter and manage your three provider keys directly in the UI; keys stay strictly in a local gitignored `.env` file and are automatically scrubbed from all logs.
- **Real-Time Shared Credit Balance**: Live `o10.top` account balance converted into **Credits** (`1 USD/CNY = 100 Credits`) and updated automatically after every message.
- **SQLite WAL + FTS5 Local Database**: Instant full-text conversation search, persistent multi-turn threads with 36-character RFC 9562 UUIDv7 URLs (`/c/<chat_uid>`), conversation branching, and non-destructive context compaction checkpoints.
- **Adaptive Backoff & Fluid Dark/Light UI**: Clean typography, Dark/Light/System themes, 60fps incremental Markdown & math rendering, live retry progress indicators, and slick toast notifications.
- **Strict Localhost Security**: Bound exclusively to `127.0.0.1:3026` with loopback IP verification, `Host`/`Origin` anti-rebinding checks, `Sec-Fetch-Site` CSRF protection, and strict `Content-Security-Policy` headers.
- **Automatic Background Git Updates**: Continuously checks `rohankorade/hydra` (`main`) in the background (via native Git fast-forward or Gitless GitHub HTTPS fallback for ZIP installs), pulls new releases automatically without touching `.env` or `data/`, and hot-restarts cleanly when idle.
- **Background Detailed Logging**: Non-blocking rotating background logs in `logs/hydra.log` and `logs/events.jsonl` with automatic secret scrubbing.

## Quick Start (Windows)

Requires **Node.js v22.5+** (or **v24+**).

Simply double-click **`start-hydra.bat`** (it automatically installs dependencies on first launch and opens `http://127.0.0.1:3026` in your browser), or run from PowerShell / Command Prompt:

```powershell
npm install
npm start
```

Then open **`http://127.0.0.1:3026`** in your browser and add your provider keys on **`http://127.0.0.1:3026/key-management`**.
