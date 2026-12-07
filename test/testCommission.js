/**
 * Standalone test for the commission read-model.
 * Run: node test/testCommission.js   (or: npm run test:commission)
 *
 * No framework, no database, no network. Only the pure halves are exercised —
 * the resolver that prices one order, the rollup that aggregates rows already in
 * memory, and the IST window maths. Supabase is never called: config/supabase.js
 * builds a client without doing I/O, so requiring the service is safe here.
 *
 * These fixtures are shaped after the real bug: an athlete promoted from 7% to 10%
 * mid-month. Every order row carries the rate it was struck at, and a read-model
 * that multiplies the month's net by today's rate invents money nobody can pay.
 */

const assert = require('assert');
const CommissionService = require('../services/athlete-program/CommissionService');
const CommissionRollup = require('../services/athlete-program/CommissionRollup');

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed++;
    console.log(`FAIL  ${name}`);
    console.log(`      ${err.message}`);
  }
}

const order = (net, rate, extra = {}) => ({
  net_value: net,
  commission_rate: rate,
  commission_amount: rate == null ? null : Math.round(net * rate) / 100,
  commission_status: 'EARNED',
  placed_at: '2026-12-01T10:00:00+05:30',
  is_cancelled: false,
  is_self_purchase: false,
  ...extra
});

// ══ One order, priced at its own rate ══

check('effectiveOf uses the rate frozen on the row, not today\'s rate', () => {
  const eff = CommissionService.effectiveOf(order(10000, 7), { currentRate: 10 });
  assert.strictEqual(eff.rate, 7);
  assert.strictEqual(eff.amount, 700);
  assert.strictEqual(eff.source, 'FROZEN');
});

check('effectiveOf keeps a stored amount that disagrees with net × rate', () => {
  // The row is the money of record: PayoutService pays commission_amount.
  const eff = CommissionService.effectiveOf(
    { net_value: 10000, commission_rate: 7, commission_amount: 690 },
    { currentRate: 10 }
  );
  assert.strictEqual(eff.rate, 7);
  assert.strictEqual(eff.amount, 690);
  assert.strictEqual(eff.source, 'FROZEN');
});

check('effectiveOf derives the rate back out of an amount-only row', () => {
  const eff = CommissionService.effectiveOf({ net_value: 10000, commission_amount: 1000 }, { currentRate: 7 });
  assert.strictEqual(eff.rate, 10);
  assert.strictEqual(eff.source, 'DERIVED');
});

check('effectiveOf falls back to the caller\'s rate and says so', () => {
  const eff = CommissionService.effectiveOf({ net_value: 10000, commission_rate: null, commission_amount: null }, { currentRate: 7 });
  assert.strictEqual(eff.rate, 7);
  assert.strictEqual(eff.amount, 700);
  assert.strictEqual(eff.source, 'CURRENT');
});

check('effectiveOf survives a zero-net and a missing row', () => {
  assert.strictEqual(CommissionService.effectiveOf(null, { currentRate: 7 }).amount, 0);
  assert.strictEqual(CommissionService.effectiveOf({ net_value: 0, commission_rate: 7 }).amount, 0);
});

// ══ The rollup must not re-price history ══

check('a promotion mid-window does not re-price the orders below it', () => {
  const rows = [order(10000, 7), order(20000, 7), order(50000, 10)];
  const out = CommissionRollup.summarise(rows, { bucket: 'monthly', currentRate: 10 });
  // 700 + 1400 + 5000 — not 8000, which is what 10% of the ₹80,000 net would claim.
  assert.strictEqual(out.commission, 7100);
  assert.strictEqual(out.segments.length, 2);
  assert.strictEqual(out.rate_changed ?? out.segments.length > 1, true);
  assert.strictEqual(out.frozen_only, true);
  // 7100 / 80000 = 8.875 → the honest headline is the blended rate, never 10.
  assert.strictEqual(out.blended_rate, 8.88);
});

check('every order priced at today\'s rate is flagged as recomputed', () => {
  const rows = [
    { net_value: 10000, commission_status: 'PENDING', placed_at: '2026-12-01T10:00:00+05:30' }
  ];
  const out = CommissionRollup.summarise(rows, { bucket: null, currentRate: 7 });
  assert.strictEqual(out.frozen_only, false, 'an order with no stored rate must not read as frozen');
  assert.strictEqual(out.commission, 700);
});

check('bucketed totals split by the rate actually paid', () => {
  const rows = [
    order(10000, 7, { placed_at: '2026-11-15T10:00:00+05:30' }),
    order(10000, 10, { placed_at: '2026-12-02T10:00:00+05:30' })
  ];
  const out = CommissionRollup.summarise(rows, { bucket: 'monthly', currentRate: 10 });
  assert.strictEqual(out.buckets['2026-11'].commission, 700);
  assert.strictEqual(out.buckets['2026-12'].commission, 1000);
  assert.strictEqual(out.bucket_list[0].bucket, '2026-11');
});

check('reversals land in reversed, not in earned', () => {
  const rows = [
    order(10000, 10),
    order(5000, 10, { commission_status: 'REVERSED', is_cancelled: true })
  ];
  const out = CommissionRollup.summarise(rows, { bucket: null, currentRate: 10 });
  assert.strictEqual(out.earned, 1000);
  assert.strictEqual(out.reversed, 500);
  assert.strictEqual(out.cancelled, 1);
});

check('status money columns are independent of the bucket split', () => {
  const rows = [order(10000, 10, { commission_status: 'PAID' }), order(10000, 10, { commission_status: 'PENDING' })];
  const out = CommissionRollup.summarise(rows, { bucket: 'monthly', currentRate: 10 });
  assert.strictEqual(out.paid, 1000);
  assert.strictEqual(out.pending, 1000);
  assert.strictEqual(out.commission, 2000);
  const buckets = Object.values(out.buckets);
  assert.strictEqual(buckets.length, 1, 'both orders are in the same IST month');
});

// ══ Days are cut on IST, not UTC ══

check('a 00:10 IST order belongs to that IST date, not the UTC one before it', () => {
  const iso = '2026-12-01T00:10:00+05:30'; // 2026-11-30T18:40Z
  assert.strictEqual(CommissionRollup.monthKey(iso), '2026-12');
  assert.strictEqual(CommissionRollup.weekKey(iso), '2026-11-30'); // Monday of that IST week
});

check('weekKey always lands on a Monday', () => {
  for (const d of ['2026-12-06', '2026-12-07', '2026-12-08', '2026-12-13']) {
    const key = CommissionRollup.weekKey(`${d}T12:00:00+05:30`);
    assert.strictEqual(new Date(`${key}T00:00:00Z`).getUTCDay(), 1, `${d} -> ${key} is not a Monday`);
  }
  assert.strictEqual(CommissionRollup.weekKey('2026-12-07T12:00:00+05:30'), '2026-12-07', 'Monday is its own week start');
});

check('monthKey and weekKey tolerate a missing date', () => {
  assert.strictEqual(CommissionRollup.monthKey(null), null);
  assert.strictEqual(CommissionRollup.weekKey(undefined), null);
});

// ══ Windows ══

const NOV = new Date('2026-11-15T09:00:00+05:30');

check('the month window starts at IST midnight on the 1st', () => {
  const w = CommissionRollup.resolveWindow({ period: 'month' }, NOV);
  assert.strictEqual(w.from, '2026-10-31T18:30:00.000Z'); // 2026-11-01 00:00 IST
  assert.strictEqual(w.label, 'November 2026');
  assert.strictEqual(w.bucket, 'weekly', 'a 15-day month is more useful cut by week');
});

check('last_month is bounded by two IST midnights, not a rolling 30 days', () => {
  const w = CommissionRollup.resolveWindow({ period: 'last_month' }, NOV);
  assert.strictEqual(w.from, '2026-09-30T18:30:00.000Z');
  assert.strictEqual(w.to, '2026-10-31T18:30:00.000Z');
  assert.strictEqual(w.days, 31);
});

check('the week window starts on Monday at IST midnight', () => {
  // 15 Nov 2026 is a Sunday, so its IST week opened on Monday 9 Nov.
  const w = CommissionRollup.resolveWindow({ period: 'week' }, NOV);
  assert.strictEqual(w.from, '2026-11-08T18:30:00.000Z');
  // The instant must read as Monday 00:00 once shifted into IST fields, and the
  // comparison window must be exactly as long as the current one.
  const asIst = new Date(new Date(w.from).getTime() + CommissionRollup.IST_OFFSET_MS);
  assert.strictEqual(asIst.getUTCDay(), 1, `${w.from} is not Monday 00:00 IST`);
  assert.strictEqual(asIst.toISOString(), '2026-11-09T00:00:00.000Z', 'the week must open exactly at IST midnight');
  const span = new Date(w.to) - new Date(w.from);
  assert.strictEqual(new Date(w.prev_to) - new Date(w.prev_from), span, 'the previous window drifted');
});

check('the IST offset is hours, not minutes', () => {
  // Regression: `5.5 * 60 * 1000` is five and a half minutes. Every bucket then
  // turned at 05:24 IST, so small-hours orders landed in the day before they were
  // placed and the first hours of a period fell outside it entirely.
  assert.strictEqual(CommissionRollup.IST_OFFSET_MS, 5.5 * 60 * 60 * 1000);
  // 23:59 IST and 00:00:30 IST on either side of a month must not share a key.
  assert.strictEqual(CommissionRollup.monthKey('2026-11-30T23:59:00+05:30'), '2026-11');
  assert.strictEqual(CommissionRollup.monthKey('2026-12-01T00:00:30+05:30'), '2026-12');
  assert.strictEqual(CommissionRollup.weekKey('2026-11-30T23:30:00+05:30'), '2026-11-30');
  assert.strictEqual(CommissionRollup.weekKey('2026-12-01T00:30:00+05:30'), '2026-11-30');
});

check('a custom range includes the whole end day', () => {
  const w = CommissionRollup.resolveWindow({ period: 'custom', from: '2026-10-01', to: '2026-10-31' }, NOV);
  assert.strictEqual(w.from, '2026-09-30T18:30:00.000Z');
  assert.strictEqual(w.to, '2026-10-31T18:30:00.000Z'); // 1 Nov 00:00 IST — exclusive upper bound
  assert.strictEqual(w.days, 31);
  assert.strictEqual(w.label, '1 Oct – 31 Oct');
});

check('a period with no start date falls back rather than throwing', () => {
  const w = CommissionRollup.resolveWindow({ period: 'custom' }, NOV);
  assert.strictEqual(w.label, 'November 2026');
  const bad = CommissionRollup.resolveWindow({ period: 'nonsense' }, NOV);
  assert.strictEqual(bad.comparable, true);
});

check('bucket follows the span unless the caller forces it', () => {
  assert.strictEqual(CommissionRollup.resolveWindow({ period: 'year' }, NOV).bucket, 'monthly');
  assert.strictEqual(CommissionRollup.resolveWindow({ period: 'week' }, NOV).bucket, 'weekly');
  assert.strictEqual(CommissionRollup.resolveWindow({ period: 'year', bucket: 'weekly' }, NOV).bucket, 'weekly');
  assert.strictEqual(CommissionRollup.resolveWindow({ period: 'week', bucket: 'monthly' }, NOV).bucket, 'monthly');
});

check('"all time" carries no comparison window', () => {
  const w = CommissionRollup.resolveWindow({ period: 'all' }, NOV);
  assert.strictEqual(w.comparable, false);
  assert.strictEqual(w.prev_from, w.from);
  assert.strictEqual(CommissionRollup.resolveWindow({ period: 'month' }, NOV).comparable, true);
});

check('the comparison window is the same slice of the period before', () => {
  // 15 Nov 09:00 IST, six and a half days into the week and the month.
  const month = CommissionRollup.resolveWindow({ period: 'month' }, NOV);
  assert.strictEqual(month.prev_from, '2026-09-30T18:30:00.000Z'); // 1 Oct 00:00 IST
  assert.strictEqual(month.prev_to, '2026-10-15T03:30:00.000Z');   // 15 Oct 09:00 IST

  const week = CommissionRollup.resolveWindow({ period: 'week' }, NOV);
  assert.strictEqual(week.prev_from, '2026-11-01T18:30:00.000Z');  // Mon 2 Nov 00:00 IST
  // Week-over-week has to compare like weekdays, so the shift is exactly seven
  // days and the partial day at the end of the current week carries over.
  assert.strictEqual(new Date(week.prev_to) - new Date(week.prev_from), new Date(week.to) - new Date(week.from));

  // A year is not always 365 days, so the shift is calendar-based.
  const year = CommissionRollup.resolveWindow({ period: 'year' }, NOV);
  assert.strictEqual(year.prev_from, '2024-11-30T18:30:00.000Z'); // 1 Dec 2024 00:00 IST
  assert.strictEqual(year.prev_to, '2025-11-15T03:30:00.000Z');   // 15 Nov 2025 09:00 IST

  const custom = CommissionRollup.resolveWindow({ period: 'custom', from: '2026-10-01', to: '2026-10-31' }, NOV);
  assert.strictEqual(new Date(custom.prev_to) - new Date(custom.prev_from), 31 * 86400000);
  assert.strictEqual(custom.prev_to, custom.from, 'a closed custom range butts up against the period before it');

  [month, week, year, custom].forEach(w => {
    assert.strictEqual(new Date(w.prev_to) - new Date(w.prev_from), new Date(w.to) - new Date(w.from),
      `${w.label}: comparison window is a different length to the window`);
  });
});

// ══ Bucket series ══

check('bucketKeys are gapless and oldest-first', () => {
  const w = CommissionRollup.resolveWindow({ period: 'year' }, NOV);
  const { keys } = CommissionRollup.bucketKeys(w.from, w.to, 'monthly', 24);
  assert.strictEqual(keys.length, 12, `expected 12 months, got ${keys.length}`);
  assert.strictEqual(keys[0], '2025-12');
  assert.strictEqual(keys[keys.length - 1], '2026-11');
  for (let i = 1; i < keys.length; i++) assert.strictEqual(keys[i] > keys[i - 1], true, 'keys must ascend');
});

check('a huge window returns the NEWEST buckets, not the oldest', () => {
  // Regression: forwards generation walked from 2000 and hit the guard, so
  // "All time" charted empty years instead of the months that paid.
  const w = CommissionRollup.resolveWindow({ period: 'all' }, NOV);
  const { keys, capped } = CommissionRollup.bucketKeys(w.from, w.to, 'monthly', 24);
  assert.strictEqual(keys.length, 24);
  assert.strictEqual(capped, true);
  assert.strictEqual(keys[keys.length - 1], '2026-11', 'the newest bucket must be the one we are in');
  assert.strictEqual(keys[0], '2024-12');
});

check('a short window is not reported as capped', () => {
  const w = CommissionRollup.resolveWindow({ period: 'month' }, NOV);
  const { keys, capped } = CommissionRollup.bucketKeys(w.from, w.to, 'weekly', 24);
  assert.strictEqual(capped, false);
  assert.strictEqual(keys[0], '2026-10-26', 'the week containing 1 Nov starts on Mon 26 Oct');
  assert.strictEqual(keys[keys.length - 1], '2026-11-09');
});

check('bucketKeys tolerates an empty window', () => {
  assert.deepStrictEqual(CommissionRollup.bucketKeys(null, null, 'monthly'), { keys: [], capped: false });
});

check('bucketLabel renders a human label for both bucket kinds', () => {
  assert.strictEqual(CommissionRollup.bucketLabel('2026-11', 'monthly'), 'Nov 26');
  assert.strictEqual(CommissionRollup.bucketLabel('2026-11-30', 'weekly'), '30 Nov – 6 Dec');
  assert.strictEqual(CommissionRollup.bucketLabel(null, 'monthly'), '—');
});

// ══ Cache keys ══

check('two calls inside one TTL slot share a cache key', () => {
  // Regression: `to` is "now", so an unfloored key missed on every call and the
  // rollup cache never served anything.
  const a = CommissionRollup.windowKey({ from: '2026-11-30T18:30:00.000Z', to: new Date(Date.now()).toISOString() }, null);
  const b = CommissionRollup.windowKey({ from: '2026-11-30T18:30:00.000Z', to: new Date(Date.now() + 400).toISOString() }, null);
  assert.strictEqual(a, b, 'a 400ms apart read of the same window must hit the cache');
  assert.notStrictEqual(
    CommissionRollup.windowKey({ from: '2026-11-30T18:30:00.000Z', to: new Date().toISOString() }, 7),
    CommissionRollup.windowKey({ from: '2026-11-30T18:30:00.000Z', to: new Date().toISOString() }, 8),
    'a single-athlete read must not answer for another athlete'
  );
});

// ══ Rate resolution for an athlete ══

check('pctOf reads the column first and the perks object second', () => {
  assert.strictEqual(CommissionService.pctOf({ commission_pct: 10, perks: { commission_pct: 5 } }), 10);
  assert.strictEqual(CommissionService.pctOf({ commission_pct: null, perks: { commission_pct: 5 } }), 5);
  assert.strictEqual(CommissionService.pctOf({ commission_pct: '7.5' }), 7.5);
  assert.strictEqual(CommissionService.pctOf(null), null);
  assert.strictEqual(CommissionService.pctOf({}), null);
});

check('overrideOf treats an empty pin as no pin', () => {
  assert.strictEqual(CommissionService.overrideOf({ commission_pct_override: '12' }), 12);
  assert.strictEqual(CommissionService.overrideOf({ commission_pct_override: null }), null);
  assert.strictEqual(CommissionService.overrideOf({}), null);
  assert.strictEqual(CommissionService.overrideOf(null), null);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
