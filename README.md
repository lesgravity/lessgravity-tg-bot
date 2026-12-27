<div align="center">

<a href="https://github.com/lesgravity/lessgravity-tg-bot">
  <img src="assets/logo.svg" alt="Lessgravity Telegram Bot" width="112" />
</a>

# lessgravity-tg-bot

<p align="center">
  <a href="./README.md"><img src="https://img.shields.io/badge/Language-English-7C3AED?style=for-the-badge" alt="English" /></a>
  <a href="./README.ru.md"><img src="https://img.shields.io/badge/Язык-Русский-1F2937?style=for-the-badge" alt="Русский" /></a>
</p>

**24/7 Server-Side Telegram Bot for [Lessgravity](https://github.com/lesgravity/Lessgravity) with API Token Sign-In**

Installs globally across your Lessgravity Engine server, subscribes directly to the `EventBus`, and runs 24/7. Each user signs in with their own Lessgravity API token to manage sessions, monitor server/proxy/PC Bridge health, and configure personalized push notifications for quota changes.

[![CI Tests](https://img.shields.io/github/actions/workflow/status/lesgravity/lessgravity-tg-bot/test.yml?style=flat-square&label=tests&labelColor=0e0e12&color=27272e)](https://github.com/lesgravity/lessgravity-tg-bot/actions/workflows/test.yml)
[![Release](https://img.shields.io/github/v/release/lesgravity/lessgravity-tg-bot?style=flat-square&labelColor=0e0e12&color=27272e)](https://github.com/lesgravity/lessgravity-tg-bot/releases)
[![Lessgravity Plugin v2](https://img.shields.io/badge/Lessgravity-Plugin%20Platform%20v2-27272e?style=flat-square&labelColor=0e0e12)](https://github.com/lesgravity/Lessgravity)
[![Scope: Global 24/7](https://img.shields.io/badge/Scope-Global%2024%2F7-27272e?style=flat-square&labelColor=0e0e12)](#)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-27272e?style=flat-square&labelColor=0e0e12&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-27272e?style=flat-square&labelColor=0e0e12)](#)
[![License: MIT](https://img.shields.io/badge/License-MIT-27272e?style=flat-square&labelColor=0e0e12)](./LICENSE)

</div>

---

## Features

- **Server-Wide 24/7 Runtime** (`runtime: "server"`, `allowedScopes: ["global"]`): Runs as a persistent Lessgravity Engine background service, reacting immediately to `EventBus` events and scheduled polls.
- **Per-User API Token Authentication** (`/login <token>`):
  - Automatically deletes the user's token message from chat right after verification (`autoDeleteLoginMessages`);
  - Encrypts tokens at rest using **AES-256-GCM** (key stored in `.vault.key` with `0600` permissions);
  - Executes every Engine API call strictly with the user's own token, preserving RBAC isolation and shared-account masking.
- **Session Management from Telegram**:
  - Browse paginated sessions sorted by true latest activity, create new ones (`/new`), attach an active session, and use **direct chat mode** (any plain message goes straight to the agent and is automatically queued if the session is busy);
  - View Markdown-rendered message history (`/history`) with clean `...` truncation, stop (`/stop`), continue, compact context, switch models, rename, manage paginated queues, and delete sessions.
- **Account Status, Proxies & Multi-PC Bridge**:
  - Visual progress bars for remaining quota, 5h / weekly windows, model groups (`Claude / GPT`, `Gemini`, `PAYG` balance), and reset countdowns;
  - Force-refresh quotas, toggle accounts on/off, check 24h server stats (`/status`), inspect paginated proxies sorted by fastest-per-localization ping first (`/proxies`), and monitor all unlimited simultaneous PC Bridge connections with pagination & disconnect controls (`/pc`).
- **Interactive Approvals & Agent Questions**:
  - PC tool approval requests (`pc_approval.requested`) arrive with inline **Approve / Reject** buttons;
  - Agent questions (`session.question`) support single-select, multi-select, and custom text replies.
- **Granular 25-Event Notification System (`/notifications`)**:
  - **5 Categories**:
    1. *Accounts & Quotas (7)*: quota restored (`0% → 100%`), low quota (with hysteresis), quota exhausted (`0% / 429`), quota delta, account health (`401 / 403 / error / model unavailable`), PAYG balance & low-balance threshold (`$`), account added/removed;
    2. *Agent & Sessions (8)*: turn completed (with duration & reply preview), session error, agent question, execution plan completed, context compacted, subagent finished/failed, terminal exited (`exit ≠ 0`), scheduled queue triggers (`automation.triggered`: Cron / timer / quota reset / PC online / session idle);
    3. *PC Bridge & Files (4)*: PC action approvals, PC online/offline transitions, background `.followg` sync, workspace Git operations (`commit`, `push`, `pull`, `sync`, `attach`, `detach`);
    4. *Network & Gateway (3)*: proxy health transitions (degraded / blocked / recovered), API Gateway errors (`HTTP 4xx/5xx`), model routing rule changes;
    5. *System & Updates (3)*: plugin updates & checks, CLI harness installs/updates/errors, Lessgravity Engine & Desktop release alerts;
  - Custom thresholds (`%`, `Δ%`, `$`), anti-spam cooldowns, timezone-aware quiet hours, snooze (`1h` / `8h` / mute), account scope (`All visible` / `Own only`), provider filters, 1-tap **Sync from Lessgravity App**, and interface language (`RU` / `EN`).

---

## Architecture

```mermaid
flowchart LR
    TG["Telegram Bot API\n(Polling or Webhook)"] <-->|"HTTPS / Proxy"| Bot["lessgravity-tg-bot\n(Server Worker 24/7)"]
    Bus["Engine EventBus\n(account, session, approval, question)"] -->|"onEvent()"| Bot
    Bot -->|"Authorization: Bearer <user_token>"| Engine["Lessgravity Engine API\n(/api/sessions, /api/accounts, /api/auth/me)"]
    Bot <-->|"AES-256-GCM"| Vault["Vault Key (.vault.key)\n+ Plugin KV Storage"]
```

---

## Quick Installation

1. Create a bot via [@BotFather](https://t.me/BotFather) using `/newbot` and copy your **Bot Token**.
2. In the Lessgravity Web UI or Desktop app (signed in as an admin), open **Plugins & Harnesses → Install Plugin** and enter the repository URL:

```text
https://github.com/lesgravity/lessgravity-tg-bot
```

3. Open **Settings → Plugins → lessgravity-tg-bot**, paste your `botToken`, and save — the bot starts automatically.
4. Open your bot in Telegram, send `/start`, and sign in with `/login YOUR_LESSGRAVITY_API_TOKEN`.

---

## Plugin Settings (`settingsSchema`)

| Key | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `botToken` | `secret` | — | Telegram bot token from `@BotFather`. Without a token, the plugin stays in `standby` mode. |
| `mode` | `select` | `polling` | `polling` (works without a public IP) or `webhook` (HTTPS). |
| `webhookUrl` | `string` | `""` | Full HTTPS URL `/api/plugins/ext/<pluginId>/webhook` for `webhook` mode. |
| `webhookSecret` | `secret` | auto | Secret for the `X-Telegram-Bot-Api-Secret-Token` header. |
| `telegramApiBaseUrl` | `string` | `https://api.telegram.org` | Telegram Bot API base URL. |
| `telegramProxyUrl` | `string` | `""` | Optional HTTP/HTTPS proxy for reaching the Telegram API. |
| `engineApiUrl` | `string` | `http://127.0.0.1:8787` | Internal Lessgravity Engine API URL on the server. |
| `allowedTelegramIds` | `string` | `""` | Comma-separated allowlist of Telegram user IDs (empty = open to anyone with a valid API token). |
| `autoDeleteLoginMessages` | `boolean` | `true` | Automatically delete the user's `/login` message containing their API token. |
| `defaultLanguage` | `select` | `ru` | Default bot interface language (`ru` or `en`). |
| `quotaCheckIntervalSec` | `number` | `60` | Background interval for quota syncing and token validation (sec). |
| `quotaLowThresholdPct` | `number` | `20` | Default low-quota alert threshold (%). |
| `quotaDeltaThresholdPct` | `number` | `10` | Default quota delta alert threshold (%). |
| `balanceLowThresholdUsd` | `number` | `5` | Default low PAYG balance threshold in USD (`0` disables). |
| `maxSessionReplyChars` | `number` | `3500` | Maximum length of assistant replies in push notifications. |

---

## Bot Commands

| Command | Purpose |
| :--- | :--- |
| `/start`, `/menu` | Main menu with quick action buttons |
| `/login [token]` | Link a Lessgravity account using an API token |
| `/logout` | Unlink the account and wipe the encrypted token |
| `/whoami` | Show user profile, role, and permissions |
| `/sessions` | List and manage sessions |
| `/new [title]` | Create and attach a new session |
| `/stop` | Stop the currently active session |
| `/history` | Show recent messages from the active session |
| `/detach` | Detach the active session from this chat |
| `/quotas`, `/accounts` | View account quotas and health |
| `/status` | Server status, 24h stats, and bot diagnostics |
| `/models` | Browse available models and switch the session model |
| `/proxies` | List and probe proxies |
| `/pc` | PC Bridge status and pending approval requests |
| `/notifications` | Configure notifications, thresholds, and quiet hours |
| `/admin` | Admin panel (poll quotas, reset cooldowns, manage users) |
| `/cancel` | Cancel the current text input prompt |

---

## Plugin HTTP Routes (`/api/plugins/ext/<pluginId>/*`)

| Method | Path | Auth | Purpose |
| :--- | :--- | :--- | :--- |
| `POST` | `/webhook` | `public` | Receive Telegram Webhook updates (verified via `X-Telegram-Bot-Api-Secret-Token`) |
| `GET` | `/status` | `user` | Bot state, transport mode, username, and linked chat count |
| `GET` | `/me` | `user` | Current user's linked Telegram chats and notification preferences |
| `POST` | `/test-notification` | `user` | Send a test notification to the current user's linked chats |

---

## Security

- **AES-256-GCM token encryption**: User API tokens are never stored in plaintext in KV storage and are never printed to logs.
- **Strict RBAC isolation**: Every operation runs against the Engine using that specific user's API token; `EventBus` events are filtered by `ownerUserId` and `canUseSharedAccounts`, and shared accounts remain masked for standard users.
- **Webhook verification**: `X-Telegram-Bot-Api-Secret-Token` is validated using `crypto.timingSafeEqual`.
- **Telegram protocol safety**: All `callback_data` payloads are guaranteed `<= 64` bytes (`CallbackCodec`), and long messages are split into chunks `<= 4000` characters with safe HTML fallback.

---

## Development & Tests

```bash
npm test
```

See our community guidelines: [CONTRIBUTING.md](./CONTRIBUTING.md) · [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) · [Security Policy](https://github.com/lesgravity/.github/blob/main/SECURITY.md).

---

## License

Licensed under the [MIT](./LICENSE) License.
