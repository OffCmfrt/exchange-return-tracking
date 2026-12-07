# Level-Based Athlete Commission

Commission is no longer one flat rate for every athlete. It is a **step ladder**: a
rate is set on an anchor level and holds on every rung below it until the next
anchor, so a promotion is worth waiting for. Rates are edited in the athlete admin
console, not in code — and one athlete can be **pinned** to a rate of their own.

A rate change takes effect on the **day it is made** and never earlier. Orders already
attributed keep the rate and the rupee amount frozen on their own row, so a promotion
cannot rewrite what an athlete has already earned — see §3.

## 1. Run the migrations

`supabase_migration_level_commission.sql` — Supabase SQL Editor, once:

- adds `comfort_levels.commission_pct NUMERIC(5,2)`;
- seeds the starting ladder only where the column is still empty (safe to re-run);
- keeps the legacy `perks.commission_pct` JSONB in step with the column;
- adds a 0–60 % range check;
- inserts `commission.default_pct = 7` as the fallback for athletes with no level.

Only empty rows, and rows still holding a value an earlier draft of this file wrote,
are seeded — a ladder an operator edited in the admin console keeps its numbers.

| Anchor | Rate | Rungs that earn it |
|---|---|---|
| Comfort Level - 5 (CL5) | 5 % | CL5, CL4 |
| Comfort Level - 3 (CL3) | 10 % | CL3, CL2, CL1 |
| Zero Comfort (ZERO) | 15 % | Zero Comfort |

So the paid ladder reads 5 / 5 / 10 / 10 / 10 / 15 from CL5 up to Zero Comfort: the
rate holds on a rung until the next anchor changes it.

`supabase_migration_athlete_commission_override.sql` — Supabase SQL Editor, once:

- adds `influencers.commission_pct_override NUMERIC(5,2)` (NULL = follow the ladder),
  plus `commission_pct_note` and `commission_pct_updated_at` for the operator's audit
  trail;
- adds the same 0–60 % range check.

The legacy `influencers.commission_rate` column is **not** reused: it belongs to the
old influencer marketing dashboard (it seeds the Shopify discount code) and already
holds a value for every row, so treating it as an override would silently re-price
the whole programme.

## 2. Configure it in the admin console

`/pages/athlete-admin` → **Configuration → Comfort Levels**.

- One **Commission %** input per level.
- **Save All Changes** writes the ladder along with the other configuration.
- Every level must hold a value between 0 and 60 before the save is accepted.
- The **Level Ladder** section and the athlete drawer both show the rate per athlete.

API: `POST /api/athlete-admin/levels/commission` with
`{ "levels": [{ "id": 1, "commission_pct": 5 }, ...] }`.
`GET /api/athlete-admin/levels` and `GET /api/athlete-admin/config/all` return
`commission_pct` resolved on every level row.

### One athlete at a time

**All Athletes** has a **Commission** column (a pinned athlete is marked
`pinned · ladder X%`). Opening an athlete gives a **Commission Override** block:
type a rate, press **Pin**, add an optional internal reason, or press **Use ladder**
to let the level rate apply again. The same controls sit under
**Override Controls** once an athlete is searched.

API: `POST /api/athlete-admin/athletes/:id/commission` with
`{ "commission_pct": 12, "reason": "..." }` — send `null` to clear the pin. The
response reports `override_pct`, `level_pct`, `effective_pct` and `follows_ladder`.
`GET /api/athlete-admin/athletes` returns `commission_pct` (effective),
`commission_pct_override`, `level_commission_pct` and the note per athlete.

A pin changes what **new** orders pay. It does not rewrite orders that were already
attributed, and while a pin is in place a promotion does not move the athlete's rate.

## 3. How a rate is resolved

`services/athlete-program/CommissionService.js` is the only reader:

1. `influencers.commission_pct_override` (per-athlete pin)
2. `comfort_levels.commission_pct`
3. `comfort_levels.perks.commission_pct` (where the ladder was first seeded)
4. `program_settings.commission.default_pct`
5. `7`

A rate is frozen onto the order when the order is attributed
(`attributed_orders.commission_rate`), so editing the ladder or pinning an athlete
never rewrites history — it only changes what future orders pay.

### Reading it back (this is where the bug was)

Resolving a **current** rate is easy. Resolving what an order *paid* is a separate
question, and every read path must ask it. `CommissionService.effectiveOf(order, ctx)`
is the only allowed way to price a historical row:

| `source` | meaning |
|---|---|
| `FROZEN` | the row carries `commission_rate` (and usually `commission_amount`) — that is the money of record |
| `DERIVED` | only an amount was stored; the rate is back-solved from `amount / net` |
| `CURRENT` | nothing was stored, so today's rate is applied **and the read says so** |

A stored `commission_amount` is never overwritten by `net × rate`, even when the two
disagree — `PayoutService` pays the stored amount, so a read-model that recomputes
invents money nobody can settle.

The rule this replaces: the portal Log tab and `GET /api/athlete/:token/commissions`
multiplied every order's `net_value` by the athlete's *today* rate. A promotion from
7 % to 10 % therefore re-priced the athlete's entire history at 10 %, and the lifetime
figure jumped without a single new order. Both paths now go through `effectiveOf`, and
anywhere a window spans more than one rate the headline is the **blended** rate
(`commission / net`), never the current one.

Measured against production on 7 Dec 2026 — 57 athletes, 28 of them carrying more
than one rate in their history:

- Stored, payable commission across the programme: **₹3,14,636**.
- What the old read displayed: **₹3,80,685** — ₹66,050 (21 %) of liability that no
  payout ledger can settle.
- Worst individual case, `shiven`: ₹59,167 at 7 % (Mar–Oct) + ₹1,473 at 5 % + ₹17,849
  at 10 % = **₹78,489 earned**, displayed as **₹1,05,320** after the promotion to 10 %.

## 4. The Commissions tab (admin console)

`/pages/athlete-admin` → **System → Commissions**.

API: `GET /api/athlete-admin/commissions`, one call per view, query params:

| param | values |
|---|---|
| `period` | `week` `last_week` `month` `last_month` `quarter` `year` `all` `custom` |
| `from` / `to` | `YYYY-MM-DD`, only for `custom`; the end day is inclusive |
| `bucket` | `weekly` `monthly`, or omitted to pick by span (≤ 75 days → weekly) |
| `athlete_id` | narrows the read to one athlete (used by the drawer) |
| `fresh` | `1` bypasses the athlete-population cache |

Every window is cut on **IST calendar days** (`+05:30`), not UTC — an order at 00:10
IST on the 1st belongs to that month. `CommissionRollup.resolveWindow()` returns both
the window and the comparison window, which is the *same slice of the preceding
period*: a week that is six and a half days old is compared against six and a half
days of last week, so the weekdays line up.

What the console shows:

- **Six stat tiles** — commission, orders, net, athletes earning, blended rate,
  paid-vs-pending — each with its comparison delta.
- **Trend chart** and **rate-band chart**, both hand-built SVG (no chart library).
- **Change alerts**: athletes whose rate moved inside the window.
- **Filter bar**: search, level, status, rate source (`ladder` / `pinned` /
  `program default`), rate-changed-in-window, earning-only, minimum commission.
- **13 sortable columns**, expandable per-athlete detail rows showing rate segments
  and level moves, and **Export CSV** of the filtered set.

All filtering, sorting, pagination and export happen client-side against that single
response — the tab never re-queries per keystroke.

Performance and honesty guards, all in `services/athlete-program/CommissionRollup.js`:

- Orders are paged at 1,000 per request up to 60 pages; a window that would exceed
  the cap reports `partial: true` and the console prints the number as "≥" instead of
  presenting a truncated sum as exact.
- Trend series are capped at 24 buckets, generated **backwards** from the newest so
  "All time" charts the months that actually paid; `series_capped` says so.
- Results cache for 30 s keyed on the window floored to the TTL slot, and every write
  path (pin, unpin, ladder save) calls `CommissionRollup.invalidate()`.
- `period=all` has no comparison window at all: no second scan is paid for and the UI
  reads "not compared". A zero-order baseline gives `delta_pct: null` rather than a
  flattering +100 %.

Regression cover: `npm run test:commission` (30 assertions, no DB, no network).

## 5. Where athletes see it

- **Climb tab**: a commission band under the hero shows the current rate, the next
  level's rate and the top-of-ladder rate, with the rupee value of one more level on
  every ₹10,000 of orders. Each ladder rung also lists its own rate. A pinned athlete
  sees `Personal rate` instead: the band states their own rate, the **next** cell
  becomes `If the pin lifts` and shows what their level pays, and no cell promises a
  raise from climbing.
- **Log tab**: each order line shows the rate it was actually struck at, with that
  day's rupee amount above it. Where an order's rate differs from today's rate the
  line carries a small rate pill ("5 %", tooltip: *struck at 5 % the day this order was
  placed*) and a **CHANGED** filter chip appears, so an athlete can see the orders
  priced under the old deal instead of wondering why the maths looks wrong.
  The hero reads `earned at 8.46 % blended · you are on 10 % now (3 rates)` whenever a
  period spans more than one rate, and the month rows carry their own rate chips.
  Nothing in the tab multiplies an old order by the current rate any more.

`GET /api/athlete/:token/climb` returns `commission` (`current_pct`, `level_pct`,
`override_pct`, `is_override`, `next_pct`, `top_pct`, names and the full per-level
ladder).
`GET /api/athlete/:token/commissions` returns `summary.commission_rate`,
`commission_level_rate`, `is_override`, `next_rate`, `top_rate` and the level names
used by the Log tab, plus `summary.blended_rate`, `summary.frozen_only`,
`summary.rate_segments` and a `rates[]` per month so the portal can price each order
the way the ledger did.

## 6. Frontend shipping note

Nothing here reaches a browser through Render — the portal and the admin console are
Shopify theme files (`ATHLETE_PORTAL_ACCESS.md` has the full page-record setup).
Upload in this order, oldest dependency first:

1. **Backend first** — deploy to Render. `GET /api/athlete-admin/commissions` must
   exist before the admin tab is uploaded, or the tab renders its error state.
2. `supabase_migration_athlete_commission_override.sql` — Supabase SQL Editor. Until
   it runs, the Commissions tab loads but shows a **Migration pending** banner: rate
   source, pins and the `pinned` filter are unavailable, and every athlete reads as
   following the ladder.
3. Shopify → Online Store → Themes → Edit code → **Assets**: replace
   `athlete-portal.css` and `athlete-portal.js` (keep the filenames).
4. Shopify → **templates**: replace `page.athlete-portal.liquid` — it now points at
   `athlete-portal.css?v=24` and `athlete-portal.js?v=26`. The version bump is part of
   the change; without it browsers keep the old script and the Log tab goes on
   re-pricing history.
5. Shopify → **templates**: replace `page.athlete-admin.liquid` (self-contained — all
   its CSS and JS are inline, so it needs no asset and no version parameter).

Verify each upload landed, rather than trusting the save dialog:

```sh
# did the admin tab land?
curl -s https://offcomfrt.in/pages/athlete-admin | grep -c 'sec-commissions'      # expect > 0

# which portal script version is the page asking for? a stale ?v=25 means the
# template upload did not take, not that the browser is caching.
curl -s https://offcomfrt.in/pages/athlete-portal | grep -o 'athlete-portal\.js?v=[0-9]*'
```

A zero count after an upload means the file did not land; a current version string with
old behaviour in the browser is cache — hard-refresh (the athlete portal is a PWA, so a
service-worker reload may also be needed).

## 7. Known caveat: admin auth

`services/athlete-program/routes.js` guards every `/api/athlete-admin/*` route with a
local `authAdmin` that accepts **any non-empty** `Bearer` value — it never verifies the
JWT that `authenticateAdmin` in `server.js` checks. This predates the Commissions tab,
but the tab widens what is exposed: anyone holding any string can now read
programme-wide commission figures for all 57 athletes. The console authenticates with
the real admin JWT pasted into its token box, so swapping `authAdmin` for the existing
`authenticateAdmin` should work without touching the UI — it is deliberately left out
of this change because it fails closed on every other athlete-admin caller and needs
its own test pass.
