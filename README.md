# deal_hunter_bot

Monitors Avito search results in Chrome on an Android emulator and sends new listings within the price limit to Telegram.

## Commands

- `npm run android:pilot` — one snapshot of the search (add `-- --db` to store it)
- `npm run android:monitor` — long-running multi-tab monitor (see below): every tracker in its own Chrome tab, full cycle every `MONITOR_CYCLE_SEC` (default 120, min 60), stores to DB, alerts in Telegram
- `npm run db:deploy` — apply new migrations (needed once after pulling the multi-tab monitor: adds `trackers.slot`, `last_check_at`, `error_count`, `last_error`)
  (A4.4 adds `trackers.category`, `catalog_layout`; `android:monitor` and `bot` refuse to start without them)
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

An `ACTIVE` tracker with 3 bad pages in a row (including a redirect off Avito or a tab that did not open the page) goes to `ERROR`; the other trackers keep running. A page where every card is unknown (monitor was off for hours) is stored silently as a fresh baseline.
`TRACKER_GAP_SEC` (default 10) — pause between two page loads.

## Categories and catalog parsers

Supported categories: phones (`/telefony/`) and cars (`/avtomobili/`), decided by whole path segments of the link (`src/marketplaces/avito/category-detector.ts`). The bot refuses a link of another category before saving anything; trackers of other categories created earlier keep running.

The parser is picked by the markup, not by the category (`src/marketplaces/avito/catalog/`):

1. `parser-router.ts` tries the parser of the layout stored for the tracker (`trackers.catalog_layout`).
2. If some card does not fit it, or nothing is stored yet, `layout-detector.ts` looks at the marker sets inside the cards (title + price + link of one layout, nothing of the other): `GRID`, `RICH` or `UNKNOWN`.
3. `grid.parser.ts` / `rich.parser.ts` read each card on its own (`card-reader.ts`). On a mixed page every clear card is read by its own parser; unclear ones are skipped with a warning, and if more than half cannot be read the page is an error.

Listing links without readable cards are `PARSE_ERROR` (an error of that cycle), only a page without listings is `EMPTY`. Category and layout are stored after a page was read successfully; changing them never touches the baseline or the history. The layout goes to the log and the database only, never to Telegram.

## Multi-tab monitoring (pilot)

One Android AVD, one Chrome, `MONITOR_SLOTS` logical search slots (default 2, max 4). Code: `src/modules/monitoring/multi-slot-monitor.ts` (schedule, validation, alerts), `slots.ts` (placing trackers), `slot-browser.ts` (one CDP tab per slot).

- Each tracker gets its own slot (`trackers.slot`, unique) and its own tab; link, limit, baseline and history are kept per tracker id. The same listing on two trackers' pages is alerted once per tracker.
- A slot is freed when its tracker is deleted. A paused / draft / error tracker keeps its slot until a tracker that needs monitoring has none; a tracker without a free slot waits and the user gets one message about it.
- Slots are checked strictly one after another, never two page loads at once; `TRACKER_GAP_SEC` between loads. New links are checked right away, a full cycle (every slot once) starts every `MONITOR_CYCLE_SEC`.
- A problem of one tracker (bad page, broken tab, exception) counts for that tracker only. What stops everything: the IP check page, and Chrome failing 3 loads in a row.
- Slot, last check time, consecutive error count and last error are stored in PostgreSQL, so a restart keeps them.
- Tests on local fixtures: `tests/integration/multi-slot-monitor.test.ts` (real monitor + test DB `<db>_test`, created and migrated automatically when `DATABASE_URL` is local, or `TEST_DATABASE_URL`), `tests/integration/slot-browser.test.ts` (two tabs in one desktop Chrome over CDP).

## Monitoring URLs: required params

Every monitoring URL must end with **`presentationType=serp&s=104`**: `s=104` sorts by date (newest first), without it new listings get missed.
When generating URLs, use `withRequiredSearchParams()` from `src/marketplaces/avito/search-url.ts`.
