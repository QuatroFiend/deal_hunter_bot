# deal_hunter_bot

Monitors Avito search results in Chrome on an Android emulator and sends new listings within the price limit to Telegram.

## Commands

- `npm run android:pilot` — one snapshot of the search (add `-- --db` to store it)
- `npm run android:monitor` — long-running monitor: reloads the tab every `PILOT_INTERVAL_SEC` (default 300, min 60), stores to DB, alerts in Telegram
- `npm run db:show` — trackers, match statuses, latest listings
- `npm run tg:hello` — find your `TELEGRAM_CHAT_ID` / send a test alert
- `npm run bot` — Telegram bot with the main menu only (no emulator). Don't run it together with `android:monitor`: the monitor already includes the same menu and both poll one token

## Telegram main menu

`/start` or `/menu` shows the keyboard: **➕ Добавить товар** (link → max price, offered from the Avito price filter → name), **📋 Мои трекеры** (card, pause/resume, new link, retry, soft delete), **📊 Статистика**, **⚙️ Настройки** (read-only for now). Code: `src/modules/bot/main-menu.ts`, link/price parsing: `src/modules/trackers/tracker-input.ts`.

## Tracker lifecycle

`DRAFT → VALIDATING → BASELINE → ACTIVE`, plus `PAUSED`, `ERROR`, `DELETED` (`src/modules/trackers/tracker-status.ts`), stored in `trackers.status`.
`android:monitor` takes every tracker from the DB and opens each link in one Chrome tab (`takeSnapshot({ navigate: true })`). New links are checked first; `assessSnapshot()` decides:

| Page | Result |
|---|---|
| results with cards | baseline without alerts → `ACTIVE`, "✅ Трекер успешно запущен" |
| valid but empty | `DRAFT`, offer: other link / start anyway (`BASELINE`) / delete |
| not a results page, redirect off Avito | `DRAFT`, ask for another link |
| load error (after one retry) | `ERROR`, "Проверить снова" |
| cards unreadable | `ERROR`, HTML saved to `debug/`, logged |
| IP check | everything stops until the check is passed |

An `ACTIVE` tracker with 3 bad pages in a row goes to `ERROR`. A page where every card is unknown (monitor was off for hours) is stored silently as a fresh baseline.
`TRACKER_GAP_SEC` (default 10) — pause between two page loads.

## Monitoring URLs: required params

Every monitoring URL must end with **`presentationType=serp&s=104`**: `s=104` sorts by date (newest first), without it new listings get missed.
When generating URLs, use `withRequiredSearchParams()` from `src/marketplaces/avito/search-url.ts`.
