# Level-Based Athlete Commission

Commission is no longer one flat rate for every athlete. It is a **step ladder**: a
rate is set on an anchor level and holds on every rung below it until the next
anchor, so a promotion is worth waiting for. Rates are edited in the athlete admin
console, not in code — and one athlete can be **pinned** to a rate of their own.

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

## 4. Where athletes see it

- **Climb tab**: a commission band under the hero shows the current rate, the next
  level's rate and the top-of-ladder rate, with the rupee value of one more level on
  every ₹10,000 of orders. Each ladder rung also lists its own rate. A pinned athlete
  sees `Personal rate` instead: the band states their own rate, the **next** cell
  becomes `If the pin lifts` and shows what their level pays, and no cell promises a
  raise from climbing.
- **Log tab**: the commission hero states the athlete's current rate and what the next
  level pays (or `personal rate` when pinned).

`GET /api/athlete/:token/climb` returns `commission` (`current_pct`, `level_pct`,
`override_pct`, `is_override`, `next_pct`, `top_pct`, names and the full per-level
ladder).
`GET /api/athlete/:token/commissions` returns `summary.commission_rate`,
`commission_level_rate`, `is_override`, `next_rate`, `top_rate` and the level names
used by the Log tab.

## 5. Frontend shipping note

The portal template and its assets are served by Shopify, not Render. Upload, in this
order: `shopify-assets/athlete-portal.js` (`?v=24`), then
`public/page.athlete-portal.liquid` and `public/page.athlete-admin.liquid`. The
migrations and the Render deploy are independent of that upload. Reads degrade while
the override migration has not run: the console shows the ladder rate and nothing else.
