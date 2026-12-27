<div align="center">

<a href="https://github.com/lesgravity/lessgravity-tg-bot">
  <img src="assets/logo.svg" alt="Lessgravity Telegram Bot" width="112" />
</a>

# lessgravity-tg-bot

<p align="center">
  <a href="./README.md"><img src="https://img.shields.io/badge/Language-English-1F2937?style=for-the-badge" alt="English" /></a>
  <a href="./README.ru.md"><img src="https://img.shields.io/badge/Язык-Русский-7C3AED?style=for-the-badge" alt="Русский" /></a>
</p>

**Серверный 24/7 Telegram-бот для [Lessgravity](https://github.com/lesgravity/Lessgravity) с входом по API-токену**

Устанавливается глобально на весь сервер Lessgravity Engine, подключается к шине событий `EventBus` и работает круглосуточно 24/7. Каждый пользователь входит в боте по своему API-токену Lessgravity, управляет сессиями, отслеживает статусы сервера/прокси/PC Bridge и настраивает персональные push-уведомления об обновлении квот.

[![CI Tests](https://img.shields.io/github/actions/workflow/status/lesgravity/lessgravity-tg-bot/test.yml?style=flat-square&label=tests&labelColor=0e0e12&color=27272e)](https://github.com/lesgravity/lessgravity-tg-bot/actions/workflows/test.yml)
[![Release](https://img.shields.io/github/v/release/lesgravity/lessgravity-tg-bot?style=flat-square&labelColor=0e0e12&color=27272e)](https://github.com/lesgravity/lessgravity-tg-bot/releases)
[![Lessgravity Plugin v2](https://img.shields.io/badge/Lessgravity-Plugin%20Platform%20v2-27272e?style=flat-square&labelColor=0e0e12)](https://github.com/lesgravity/Lessgravity)
[![Scope: Global 24/7](https://img.shields.io/badge/Scope-Global%2024%2F7-27272e?style=flat-square&labelColor=0e0e12)](#)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-27272e?style=flat-square&labelColor=0e0e12&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-27272e?style=flat-square&labelColor=0e0e12)](#)
[![License: MIT](https://img.shields.io/badge/License-MIT-27272e?style=flat-square&labelColor=0e0e12)](./LICENSE)

</div>

---

## Возможности

- **Работает на уровне всего сервера 24/7** (`runtime: "server"`, `allowedScopes: ["global"]`): запускается как фоновый сервис Lessgravity Engine и реагирует мгновенно на события `EventBus` и периодические опросы.
- **Авторизация пользователей по API-токену** (`/login <token>`):
  - Автоматически удаляет сообщение с токеном из чата сразу после проверки (`autoDeleteLoginMessages`);
  - Шифрует токен в покое через **AES-256-GCM** (ключ в `.vault.key` с правами `0600`);
  - Все запросы к Engine выполняются строго с токеном конкретного пользователя, сохраняя изоляцию прав (RBAC) и маскирование общих аккаунтов.
- **Управление сессиями из Telegram**:
  - Постраничный список сессий с сортировкой по реальному последнему сообщению/активности, создание (`/new`), выбор активной сессии и **режим прямого чата** (любое сообщение без команды уходит агенту и автоматически ставится в очередь, если сессия занята);
  - История сообщений с корректным Markdown и аккуратной обрезкой с `...` (`/history`), остановка (`/stop`), продолжение, сжатие контекста, переключение модели, переименование, постраничная очередь и удаление.
- **Статусы, прокси и Multi-PC Bridge**:
  - Прогресс-бары по общему остатку, окнам 5ч / недельному лимиту и группам моделей (`Claude / GPT`, `Gemini`, `PAYG` баланс), таймеры до сброса;
  - Принудительное обновление квот, включение/отключение аккаунта, статус сервера за 24ч (`/status`), постраничные прокси с сортировкой «сначала самый быстрый от каждой страны по пингу, далее вторые и т.д.» (`/proxies`) и показ всех неограниченных подключений PC Bridge с пагинацией и отключением (`/pc`).
- **Интерактивные подтверждения и вопросы агента**:
  - Запросы подтверждения инструментов ПК (`pc_approval.requested`) приходят с кнопками **Разрешить / Отклонить**;
  - Вопросы агента (`session.question`) с одиночным/множественным выбором и своим текстовым ответом.
- **Гибкая система уведомлений — 25 типов событий (`/notifications`)**:
  - **5 категорий**:
    1. *Аккаунты и квоты (7)*: восстановление квот (`0% → 100%`), низкая квота с гистерезисом, исчерпание (`0% / 429`), дельта изменений, здоровье и ошибки (`401 / 403 / недоступная модель`), баланс PAYG и порог низкого остатка (`$`), добавление/удаление аккаунта;
    2. *Агент и сессии (8)*: завершение шага (с длительностью и превью ответа), ошибка сессии, вопрос агента, завершение плана выполнения, сжатие контекста, итоги и ошибки сабагентов, ошибка команды в терминале (`exit ≠ 0`), срабатывание отложенных триггеров очереди (`Cron` / таймер / сброс квоты / ПК онлайн / простой сессии);
    3. *PC Bridge и файлы (4)*: запросы подтверждения действий на ПК, переходы PC Bridge онлайн/офлайн, фоновая синхронизация `.followg`, Git-операции (`commit`, `push`, `pull`, `sync`, `attach`, `detach`);
    4. *Сеть и API-шлюз (3)*: переходы состояния прокси (сбой / блокировка / восстановление), ошибки API-шлюза (`HTTP 4xx/5xx`), изменения правил маршрутизации моделей;
    5. *Система и обновления (3)*: обновления и проверки плагинов, установка/обновления/ошибки CLI-оболочек (`Harnesses`), новые релизы Lessgravity Engine и Desktop;
  - Пороги (`%`, `Δ%`, `$`), антиспам-интервал, тихие часы с часовым поясом, пауза на `1ч` / `8ч` / выкл, охват аккаунтов (`Все видимые` / `Только свои`), фильтр по провайдерам, кнопка **Импорт из приложения Lessgravity** и язык (`RU` / `EN`).

---

## Архитектура

```mermaid
flowchart LR
    TG["Telegram Bot API\n(Polling или Webhook)"] <-->|"HTTPS / Proxy"| Bot["lessgravity-tg-bot\n(Server Worker 24/7)"]
    Bus["Engine EventBus\n(account, session, approval, question)"] -->|"onEvent()"| Bot
    Bot -->|"Authorization: Bearer <user_token>"| Engine["Lessgravity Engine API\n(/api/sessions, /api/accounts, /api/auth/me)"]
    Bot <-->|"AES-256-GCM"| Vault["Vault Key (.vault.key)\n+ Plugin KV Storage"]
```

---

## Быстрая установка

1. Создайте бота через [@BotFather](https://t.me/BotFather) командой `/newbot` и скопируйте **Bot Token**.
2. В веб-интерфейсе или Desktop-приложении Lessgravity (под учётной записью администратора) откройте **Плагины и Харнессы → Установить плагин** и укажите репозиторий:

```text
https://github.com/lesgravity/lessgravity-tg-bot
```

3. Откройте **Настройки → Плагины → lessgravity-tg-bot**, вставьте `botToken` и сохраните настройки — бот запустится автоматически.
4. Откройте своего бота в Telegram, отправьте `/start` и войдите командой `/login ВАШ_API_ТОКЕН_LESSGRAVITY`.

---

## Настройки плагина (`settingsSchema`)

| Ключ | Тип | По умолчанию | Описание |
| :--- | :--- | :--- | :--- |
| `botToken` | `secret` | — | Токен Telegram-бота от `@BotFather`. Без токена плагин ждёт в режиме `standby`. |
| `mode` | `select` | `polling` | `polling` (работает без белого IP) или `webhook` (HTTPS). |
| `webhookUrl` | `string` | `""` | Полный HTTPS-адрес `/api/plugins/ext/<pluginId>/webhook` для режима `webhook`. |
| `webhookSecret` | `secret` | авто | Секрет заголовка `X-Telegram-Bot-Api-Secret-Token`. |
| `telegramApiBaseUrl` | `string` | `https://api.telegram.org` | Базовый URL Telegram Bot API. |
| `telegramProxyUrl` | `string` | `""` | Необязательный HTTP/HTTPS-прокси для доступа к Telegram API. |
| `engineApiUrl` | `string` | `http://127.0.0.1:8787` | Адрес Lessgravity Engine API внутри сервера. |
| `allowedTelegramIds` | `string` | `""` | Белый список Telegram ID через запятую (пусто = открыто для всех с API-токеном). |
| `autoDeleteLoginMessages` | `boolean` | `true` | Автоматически удалять сообщение пользователя с API-токеном при `/login`. |
| `defaultLanguage` | `select` | `ru` | Язык интерфейса по умолчанию (`ru` или `en`). |
| `quotaCheckIntervalSec` | `number` | `60` | Интервал фоновой синхронизации квот и валидации токенов (сек). |
| `quotaLowThresholdPct` | `number` | `20` | Порог низкой квоты по умолчанию (%). |
| `quotaDeltaThresholdPct` | `number` | `10` | Дельта изменения квоты по умолчанию (%). |
| `balanceLowThresholdUsd` | `number` | `5` | Порог низкого баланса PAYG по умолчанию в USD (`0` — выкл). |
| `maxSessionReplyChars` | `number` | `3500` | Максимальная длина ответа ассистента в push-уведомлении. |

---

## Команды бота

| Команда | Назначение |
| :--- | :--- |
| `/start`, `/menu` | Главное меню с быстрыми кнопками |
| `/login [токен]` | Привязать аккаунт Lessgravity по API-токену |
| `/logout` | Отвязать аккаунт и удалить зашифрованный токен |
| `/whoami` | Профиль пользователя, роль и права |
| `/sessions` | Список сессий и управление ими |
| `/new [название]` | Создать и активировать новую сессию |
| `/stop` | Остановить текущую активную сессию |
| `/history` | Показать последние сообщения активной сессии |
| `/detach` | Отвязать активную сессию от чата |
| `/quotas`, `/accounts` | Квоты и здоровье аккаунтов |
| `/status` | Статус сервера, статистика за 24ч и состояние бота |
| `/models` | Доступные модели и переключение модели сессии |
| `/proxies` | Список прокси и их проверка |
| `/pc` | Статус PC Bridge и ожидающие подтверждения |
| `/notifications` | Меню настройки уведомлений, порогов и тихих часов |
| `/admin` | Панель администратора (опрос квот, сброс кулдаунов, пользователи) |
| `/cancel` | Отменить текущий текстовый ввод |

---

## HTTP-маршруты плагина (`/api/plugins/ext/<pluginId>/*`)

| Метод | Путь | Авторизация | Назначение |
| :--- | :--- | :--- | :--- |
| `POST` | `/webhook` | `public` | Приём обновлений Telegram Webhook (проверка `X-Telegram-Bot-Api-Secret-Token`) |
| `GET` | `/status` | `user` | Состояние бота, режим, username, число привязанных чатов |
| `GET` | `/me` | `user` | Привязанные Telegram-чаты и настройки уведомлений текущего пользователя |
| `POST` | `/test-notification` | `user` | Отправка тестового уведомления в чаты текущего пользователя |

---

## Безопасность

- **AES-256-GCM шифрование токенов**: пользовательские API-токены никогда не сохраняются в открытом виде в KV-хранилище и не выводятся в логи.
- **Строгая изоляция RBAC**: все операции выполняются через Engine с API-токеном конкретного пользователя; события `EventBus` фильтруются по `ownerUserId` и `canUseSharedAccounts`, а общие аккаунты маскируются для обычных пользователей.
- **Защита Webhook**: заголовок `X-Telegram-Bot-Api-Secret-Token` проверяется через `crypto.timingSafeEqual`.
- **Лимиты Telegram**: все `callback_data` гарантированно `<= 64` байт (`CallbackCodec`), длинные ответы разбиваются на части `<= 4000` символов с безопасным фолбэком HTML.

---

## Разработка и тесты

```bash
npm test
```

Подробнее о правилах участия: [CONTRIBUTING.md](./CONTRIBUTING.md) · [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) · [Security Policy](https://github.com/lesgravity/.github/blob/main/SECURITY.md).

---

## Лицензия

Распространяется под лицензией [MIT](./LICENSE).
