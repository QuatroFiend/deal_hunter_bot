# deal_hunter_bot

Monitors Avito search results in Chrome on an Android emulator and sends new listings within the price limit to Telegram.

## Commands

- `npm run android:pilot` — one snapshot of the search (add `-- --db` to store it)
- `npm run android:monitor` — long-running monitor: reloads the tab every `PILOT_INTERVAL_SEC` (default 300, min 60), stores to DB, alerts in Telegram
- `npm run db:show` — trackers, match statuses, latest listings
- `npm run tg:hello` — find your `TELEGRAM_CHAT_ID` / send a test alert

## Monitoring URLs: required params

Every monitoring URL must end with **`presentationType=serp&s=104`**: `s=104` sorts by date (newest first), without it new listings get missed.
When generating URLs, use `withRequiredSearchParams()` from `src/marketplaces/avito/search-url.ts`.
