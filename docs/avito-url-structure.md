# Avito search URL: structure (reverse-engineered)

Decoded from a real link on 21.12.2026, for building search links from the user's choices later.
Avito does not document this format: everything below is **observed**, not guaranteed, and can change.
Re-check against a fresh link from the site before relying on it.

## Example

```
https://www.avito.ru/all/telefony/mobilnye_telefony/apple/iphone_17_pro_max-ASgBAgICA0SywA24hrQVtMANzqs5sMENiPw3
  ?context=H4sIAAAAAAAA_wEmANn_YToxOntzOjE6InkiO3M6MTY6IjdSa01vSlJ4MWNJMXlmdGgiO330AbAWJgAAAA
  &f=ASgBAgECA0SywA24hrQVtMANzqs5sMENiPw3AUXGmgwWeyJmcm9tIjowLCJ0byI6MTAwMDAwfQ
  &s=104
```

## Parts

| Part | Example | Meaning | Editable by hand |
|---|---|---|---|
| region | `/all/` | region slug: `all` = вся Россия, `moskva`, `sankt-peterburg`, … | yes |
| category path | `/telefony/mobilnye_telefony/apple/iphone_17_pro_max` | category → subcategory → brand → model, as words | yes, if the slug exists on Avito |
| path suffix | `-ASgBAgICA0Sy…` | base64url of binary IDs of the same category / filter values | no (binary) |
| price slug (sometimes) | `/do-30tr-ASgB…` | "до 30 тыс." in the path; also `do-2mln` | yes |
| `f=` | `ASgBAgECA0Sy…AUXGmgwW…fQ` | all selected filters, base64url (`~` may stand for `+`), see below | price only |
| `context=` | `H4sIAAAA…` | gzip + base64url of a PHP-serialized search session id, e.g. `a:1:{s:1:"y";s:16:"7RkMoJRx1cI1yfth";}`; does not change the results | drop it |
| `s=104` | | sort by date, newest first | **required** |
| `presentationType=serp` | | plain results list (the layout the parsers read) | **required** |
| `q=` (text search) | `q=iphone+15` | free-text query | yes |

`s=104` and `presentationType=serp` are always set by `withRequiredSearchParams()` (`src/marketplaces/avito/search-url.ts`).

## `f=` and the path suffix (binary)

Decoded bytes of the `f=` above:

```
01 28 01 02 01 02 03 44 | b2c00d b886b415 | b4c00d ceab39 | b0c10d 88fc37 | 01 45 c69a0c 16 {"from":0,"to":100000}
header                  | 221234→44892984 | 221236→939470 | 221360→917000 | range filter 200006, 22-byte JSON
```

- After the header come pairs of **varints** (protobuf-style, 7 bits per byte): `param id → value id`.
  These are Avito's internal ids for category / brand / model; they cannot be read as words.
  To build them we would need a table of ids, collected from real links (pick a filter on the site, decode).
- Then a **range filter**: `01 45`, param id as varint (`200006` = price), one length byte, JSON `{"from":N,"to":M}`.
  Seen with price only; ranges for year / mileage probably look the same with another param id.
- The path suffix `-ASgB…` holds the same header and pairs (without the range), so path and `f=` must agree.

The price is read today by `priceLimitFromUrl()` (`src/modules/trackers/tracker-input.ts`): price slug first,
else exactly one `{"from":…,"to":N}` in the decoded params; several ranges → nothing is guessed.

## What this means for building links

- Easy: region and category slugs in the path, `q=`, the required params.
- Possible: replacing the price JSON inside `f=` (re-encode, fix the length byte).
- Hard: model / characteristics, which need Avito's binary ids. Practical route: start from a link the user
  made on Avito, or keep a small table of ids decoded from real links.
- Always validate a built link by opening it (the monitor's link check) before activating a tracker.
