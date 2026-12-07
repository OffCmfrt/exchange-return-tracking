// ============================================================================
// CommissionRollup — the commission read-model
// ----------------------------------------------------------------------------
// CommissionService answers "what rate does this athlete earn today". This file
// answers "what did everybody actually earn, bucket by bucket", for the admin
// console's Commissions tab and for the athlete's own Log tab.
//
// Two rules the whole file exists to enforce:
//
//   1. An order is counted at the rate frozen on ITS OWN ROW
//      (CommissionService.effectiveOf). A promotion on the 20th must not re-price
//      the month — the money paid out comes from attributed_orders.commission_amount,
//      so any rollup that re-applies today's rate invents a liability.
//
//   2. Every read pages. PostgREST truncates a SELECT at 1000 rows without
//      erroring, which would silently under-report the programme.
//
// Buckets are cut on Asia/Kolkata days, not UTC ones: a 2am IST order belongs to
// the next date for everyone on this team, and UTC would move it back a day.
// ============================================================================

const supabase = require('../../config/supabase');
const CommissionService = require('./CommissionService');

// IST is UTC+5:30, so a calendar day runs 18:30Z to 18:30Z. This is in
// milliseconds: getting it wrong by a factor of 60 puts every day, week and month
// boundary at 05:24 instead of midnight and quietly drops the small-hours orders
// that make up a real slice of each month's first day.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const PAGE_SIZE = 1000;
// A window wider than this many pages is reported as partial instead of lying.
const MAX_PAGES = 60;
// Order rows only change when Shopify sync runs, so a short TTL keeps the
// console instant without serving a stale number across a sync.
const CACHE_TTL_MS = 30 * 1000;
const CACHE_MAX = 12;
// A trend line past this many buckets stops being readable, and "All time" would
// otherwise ask for 130 columns. Totals still cover the whole window.
const MAX_BUCKETS = 24;

const ORDER_COLS = 'influencer_id, shopify_order_id, net_value, commission_rate, commission_amount, commission_status, placed_at, is_cancelled, is_self_purchase, refunded_amount, code_used';
const LEVEL_HISTORY_COLS = 'influencer_id, occurred_at, direction, reason_code, from_level_id, to_level_id';

// window key -> { at, orders, capped }
const windowCache = new Map();
// The population is read whole on every rollup; it only moves when an athlete is
// approved or pinned, so it is cached and explicitly dropped by those writes.
const athleteCache = { at: 0, rows: null, degraded: false };
const defaultRateCache = { at: 0, value: null };

const ATHLETE_COLS = 'id, name, athlete_no, instagram_handle, athlete_status, level_id, joined_at, level_since, xp_total, coin_balance, standing_score, commission_pct_override, commission_pct_note, commission_pct_updated_at';
const ATHLETE_COLS_SAFE = 'id, name, athlete_no, instagram_handle, athlete_status, level_id, joined_at, level_since, xp_total, coin_balance, standing_score';

function isMissingColumnError(error) {
  return /PGRST204|42703/i.test(String((error && (error.code || '')) + ' ' + ((error && error.message) || error)));
}

function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function num(value) {
  return parseFloat(value) || 0;
}

/** A Date whose UTC fields read as the IST calendar fields of `value`. */
function istShifted(value) {
  return new Date(new Date(value).getTime() + IST_OFFSET_MS);
}

/** Instant (ISO, UTC) of IST midnight on the given IST calendar date. */
function istMidnightUtc(year, month, day) {
  return new Date(Date.UTC(year, month - 1, day) - IST_OFFSET_MS);
}

const CommissionRollup = {
  IST_OFFSET_MS,

  /**
   * The athlete population with the rate fields the rollup needs. Cached for
   * CACHE_TTL_MS and read once per rollup instead of once per tab.
   * Degrades to "nobody is pinned" while the override migration has not run.
   */
  async getAthletes({ fresh = false } = {}) {
    if (!fresh && athleteCache.rows && Date.now() - athleteCache.at < CACHE_TTL_MS) return athleteCache.rows;

    let rows = null;
    let { data, error } = await supabase.from('influencers').select(ATHLETE_COLS).order('created_at', { ascending: false });
    if (error && isMissingColumnError(error)) {
      ({ data, error } = await supabase.from('influencers').select(ATHLETE_COLS_SAFE).order('created_at', { ascending: false }));
      athleteCache.degraded = true;
      (data || []).forEach(a => {
        a.commission_pct_override = null;
        a.commission_pct_note = null;
        a.commission_pct_updated_at = null;
      });
    } else if (!error) {
      athleteCache.degraded = false;
    }
    if (error) throw error;

    rows = data || [];
    athleteCache.rows = rows;
    athleteCache.at = Date.now();
    return rows;
  },

  /** program_settings commission.default_pct, read once and held. */
  async getDefaultRate() {
    if (defaultRateCache.value !== null && Date.now() - defaultRateCache.at < 60000) return defaultRateCache.value;
    const value = await CommissionService.getDefaultRate();
    defaultRateCache.value = value;
    defaultRateCache.at = Date.now();
    return value;
  },

  /** 'YYYY-MM' of the IST month an order was placed in. */
  monthKey(value) {
    if (!value) return null;
    const d = istShifted(value);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  },

  /** 'YYYY-MM-DD' of the Monday starting the IST week an order falls in. */
  weekKey(value) {
    if (!value) return null;
    const d = istShifted(value);
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  },

  bucketKey(value, bucket) {
    return bucket === 'weekly' ? this.weekKey(value) : this.monthKey(value);
  },

  /** Human label for a bucket key, so the console never prints a raw ISO string. */
  bucketLabel(key, bucket) {
    if (!key) return '—';
    if (bucket === 'weekly') {
      const start = new Date(`${key}T00:00:00Z`);
      const end = new Date(start.getTime() + 6 * 86400000);
      const fmt = d => d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
      return `${fmt(start)} – ${fmt(end)}`;
    }
    const [y, m] = key.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, 2)).toLocaleDateString('en-IN', { month: 'short', year: '2-digit' });
  },

  /**
   * The bucket keys a window spans, oldest first, with no gaps.
   *
   * Generation walks BACK from the newest bucket and stops at `limit`. Forwards,
   * an "All time" window (26 years of months) trips the guard after 130 steps and
   * hands back 2000–2010 — twenty-four empty buckets in place of the months that
   * actually paid. Newest-first is also the only order a chart wants.
   *
   * @returns {{keys: string[], capped: boolean}}
   */
  bucketKeys(fromIso, toIso, bucket, limit = MAX_BUCKETS) {
    const keys = [];
    if (!fromIso) return { keys, capped: false };
    const firstKey = this.bucketKey(fromIso, bucket);
    const lastKey = this.bucketKey(toIso || new Date(), bucket);
    if (!lastKey) return { keys, capped: false };

    // A cursor whose UTC fields are the IST calendar fields of the bucket start.
    let cursor;
    if (bucket === 'weekly') cursor = new Date(`${lastKey}T00:00:00Z`);
    else {
      const [y, m] = lastKey.split('-').map(Number);
      cursor = new Date(Date.UTC(y, m - 1, 1));
    }

    let capped = false;
    for (let guard = 0; guard < 700; guard++) {
      const p = n => String(n).padStart(2, '0');
      const key = bucket === 'weekly'
        ? `${cursor.getUTCFullYear()}-${p(cursor.getUTCMonth() + 1)}-${p(cursor.getUTCDate())}`
        : `${cursor.getUTCFullYear()}-${p(cursor.getUTCMonth() + 1)}`;
      if (firstKey && key < firstKey) break;
      keys.push(key);
      if (keys.length >= limit) { capped = key > firstKey; break; }
      if (key === firstKey) break;
      if (bucket === 'weekly') cursor.setUTCDate(cursor.getUTCDate() - 7);
      else cursor.setUTCMonth(cursor.getUTCMonth() - 1);
    }
    keys.reverse();
    return { keys, capped };
  },

  /**
   * Resolve the console's period picker into concrete IST-aligned instants.
   *
   * @param {{period?: string, from?: string, to?: string, bucket?: string}} query
   * @param {Date} now
   * @returns {{from: string, to: string, label: string, bucket: string,
   *            prev_from: string, prev_to: string, days: number}}
   */
  resolveWindow(query = {}, now = new Date()) {
    const period = String(query.period || 'month').toLowerCase();
    const ist = istShifted(now);
    const y = ist.getUTCFullYear();
    const m = ist.getUTCMonth() + 1;
    const day = ist.getUTCDate();

    let from;
    let to = now.toISOString();
    let label;

    if (period === 'all') {
      from = new Date(Date.UTC(2000, 0, 1)).toISOString();
      label = 'All time';
    } else if (period === 'week') {
      const dow = (ist.getUTCDay() + 6) % 7;
      const monday = new Date(ist.getTime());
      monday.setUTCDate(monday.getUTCDate() - dow);
      from = istMidnightUtc(monday.getUTCFullYear(), monday.getUTCMonth() + 1, monday.getUTCDate()).toISOString();
      label = `Week of ${monday.getUTCDate()} ${monday.toLocaleDateString('en-IN', { month: 'short', timeZone: 'UTC' })}`;
    } else if (period === 'last_week') {
      const dow = (ist.getUTCDay() + 6) % 7;
      const thisMonday = new Date(ist.getTime());
      thisMonday.setUTCDate(thisMonday.getUTCDate() - dow);
      const lastMonday = new Date(thisMonday.getTime());
      lastMonday.setUTCDate(lastMonday.getUTCDate() - 7);
      from = istMidnightUtc(lastMonday.getUTCFullYear(), lastMonday.getUTCMonth() + 1, lastMonday.getUTCDate()).toISOString();
      to = istMidnightUtc(thisMonday.getUTCFullYear(), thisMonday.getUTCMonth() + 1, thisMonday.getUTCDate()).toISOString();
      label = `Week of ${lastMonday.getUTCDate()} ${lastMonday.toLocaleDateString('en-IN', { month: 'short', timeZone: 'UTC' })}`;
    } else if (period === 'last_month') {
      const prev = m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 };
      from = istMidnightUtc(prev.y, prev.m, 1).toISOString();
      to = istMidnightUtc(y, m, 1).toISOString();
      label = new Date(Date.UTC(prev.y, prev.m - 1, 2)).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
    } else if (period === 'quarter') {
      const back = m - 2 < 1 ? { y: y - 1, m: m - 2 + 12 } : { y, m: m - 2 };
      from = istMidnightUtc(back.y, back.m, 1).toISOString();
      label = 'Last 3 months';
    } else if (period === 'year') {
      const back = m - 11 < 1 ? { y: y - 1, m: m - 11 + 12 } : { y, m: m - 11 };
      from = istMidnightUtc(back.y, back.m, 1).toISOString();
      label = 'Last 12 months';
    } else if (period === 'custom' && query.from) {
      const fromParts = String(query.from).split('-').map(Number);
      from = istMidnightUtc(fromParts[0], fromParts[1] || 1, fromParts[2] || 1).toISOString();
      if (query.to) {
        const toParts = String(query.to).split('-').map(Number);
        const toDay = istMidnightUtc(toParts[0], toParts[1] || 1, toParts[2] || 1);
        to = new Date(toDay.getTime() + 86400000).toISOString(); // inclusive of the whole end day
      }
      const fmt = v => `${v.getUTCDate()} ${v.toLocaleDateString('en-IN', { month: 'short', timeZone: 'UTC' })}`;
      const fromIst = istShifted(from);
      const toIst = istShifted(new Date(new Date(to).getTime() - 1));
      label = `${fmt(fromIst)} – ${fmt(toIst)}`;
    } else {
      from = istMidnightUtc(y, m, 1).toISOString();
      label = new Date(Date.UTC(y, m - 1, 2)).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
    }

    const spanDays = Math.max(1, Math.round((new Date(to) - new Date(from)) / 86400000));
    const bucket = (query.bucket === 'weekly' || query.bucket === 'monthly')
      ? query.bucket
      : (spanDays <= 75 ? 'weekly' : 'monthly');

    // Comparison window: the same slice of the preceding period, measured as an
    // exact instant shift so a week that is six and a half days old is compared
    // against six and a half days of last week. Rounding the span to whole days
    // here both changed the length and slid the comparison onto the wrong weekdays,
    // which is the one thing a week-vs-week read has to hold on to.
    // "All time" has no previous period at all — a delta there would always read
    // "+100%" and would cost a second full scan to produce it.
    const comparable = period !== 'all';
    const shift = comparable ? this.periodShift(period, from, to) : 0;
    const prevFrom = comparable ? new Date(new Date(from).getTime() - shift).toISOString() : from;
    const prevTo = comparable ? new Date(new Date(to).getTime() - shift).toISOString() : to;

    return { from, to, label, bucket, days: spanDays, comparable, shift_ms: shift, prev_from: prevFrom, prev_to: prevTo };
  },

  /**
   * How far back to look for the comparison window: one whole calendar period for
   * named periods, or the exact span for a custom range. Calendar periods are
   * shifted on IST fields because their boundaries are not fixed-length.
   */
  periodShift(period, from, to) {
    const months = { month: 1, last_month: 1, quarter: 3, year: 12 }[period];
    if (months) {
      const ist = istShifted(from);
      // `from` is always the first of an IST month for these periods, so the
      // Date.UTC day overflow (31 Feb) cannot bite.
      const back = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() - months, ist.getUTCDate(),
        ist.getUTCHours(), ist.getUTCMinutes(), ist.getUTCSeconds(), ist.getUTCMilliseconds()));
      return ist.getTime() - back.getTime();
    }
    if (period === 'week' || period === 'last_week') return 7 * 86400000;
    return new Date(to).getTime() - new Date(from).getTime();
  },

  /**
   * Cache key for a window read. `to` is normally "now", so an unfloored key would
   * miss on every call by a few milliseconds and the cache would never be read.
   * Flooring to the TTL boundary keeps a warm hit inside the window where the
   * cached rows are still honestly fresh.
   */
  windowKey(window, influencerId) {
    const who = influencerId || 'all';
    if (!window) return `all|all|${who}`;
    const floor = ms => new Date(Math.floor(ms / CACHE_TTL_MS) * CACHE_TTL_MS).toISOString();
    return `${floor(new Date(window.from).getTime())}|${floor(new Date(window.to).getTime())}|${who}`;
  },

  /**
   * Page through attributed_orders for one window (optionally one athlete).
   * Window reads are cached briefly; a single-athlete read is not, because the
   * portal must always see the order it just ingested.
   */
  async fetchOrders(window, { influencerId = null, useCache = true } = {}) {
    const key = this.windowKey(window, influencerId);
    if (useCache) {
      const hit = windowCache.get(key);
      if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.orders;
    }

    const orders = [];
    let capped = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      let query = supabase
        .from('attributed_orders')
        .select(ORDER_COLS)
        .order('shopify_order_id', { ascending: true })
        .range(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE - 1);

      if (influencerId) query = query.eq('influencer_id', influencerId);
      if (window) {
        query = query.gte('placed_at', window.from).lt('placed_at', window.to);
      }

      const { data, error } = await query;
      if (error) throw error;
      orders.push(...(data || []));
      if (!data || data.length < PAGE_SIZE) break;
      if (page === MAX_PAGES - 1) capped = true;
    }

    if (useCache) {
      // Bound the map: an operator clicking through periods must not grow the heap.
      while (windowCache.size >= CACHE_MAX) windowCache.delete(windowCache.keys().next().value);
      windowCache.set(key, { at: Date.now(), orders, capped });
    }
    return orders;
  },

  /** Level moves inside a window, so the console can say WHY a rate changed. */
  async fetchLevelChanges(window) {
    const key = `lh|${this.windowKey(window, null)}`;
    if (windowCache.has(key)) {
      const hit = windowCache.get(key);
      if (Date.now() - hit.at < CACHE_TTL_MS) return hit.orders;
    }
    const rows = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const { data, error } = await supabase
        .from('level_history')
        .select(LEVEL_HISTORY_COLS)
        .gte('occurred_at', window.prev_from)
        .lt('occurred_at', window.to)
        .order('id', { ascending: true })
        .range(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE - 1);
      // The table is optional until the program migration runs — a missing
      // relation must not take the whole commission tab down with it.
      if (error) {
        if (/PGRST205|42P01|does not exist|relation/i.test(String(error.message || ''))) break;
        throw error;
      }
      rows.push(...(data || []));
      if (!data || data.length < PAGE_SIZE) break;
    }
    while (windowCache.size >= CACHE_MAX) windowCache.delete(windowCache.keys().next().value);
    windowCache.set(key, { at: Date.now(), orders: rows });
    return rows;
  },

  /** Drop cached order reads — call after a sync, a pin or a ladder edit. */
  invalidate() {
    windowCache.clear();
    athleteCache.rows = null;
    athleteCache.at = 0;
    defaultRateCache.value = null;
    defaultRateCache.at = 0;
  },

  /**
   * One athlete's commission for a set of order rows, at their frozen rates.
   * Shared by the admin rollup and the athlete's own commissions endpoint so the
   * two surfaces can never drift apart on how a number is derived.
   *
   * @param {object[]} orders — rows for one athlete only
   * @param {{bucket?: string, currentRate?: number|null, levels?: object[]}} options
   */
  summarise(orders, { bucket = 'monthly', currentRate = null, levels = [] } = {}) {
    const totals = {
      orders: 0,
      revenue: 0,
      commission: 0,
      earned: 0,
      pending: 0,
      paid: 0,
      reversed: 0,
      self_orders: 0,
      cancelled: 0,
      recomputed: 0,
      buckets: {},
      rates: {}
    };
    let derived = 0;

    for (const order of (orders || [])) {
      const eff = CommissionService.effectiveOf(order, { currentRate });
      const net = num(order.net_value);
      const cancelled = order.is_cancelled || order.commission_status === 'REVERSED';
      const status = cancelled ? 'REVERSED' : String(order.commission_status || 'PENDING').toUpperCase();

      totals.orders++;
      totals.revenue += net;
      totals.commission += eff.amount;
      if (totals[status.toLowerCase()] !== undefined) totals[status.toLowerCase()] += eff.amount;
      if (order.is_self_purchase) totals.self_orders++;
      if (cancelled) totals.cancelled++;
      if (eff.source === 'CURRENT') totals.recomputed++;
      if (eff.source === 'DERIVED') derived++;

      const rateKey = String(round2(eff.rate));
      if (!totals.rates[rateKey]) {
        totals.rates[rateKey] = { rate: eff.rate, orders: 0, revenue: 0, commission: 0, from: order.placed_at, to: order.placed_at };
      }
      const seg = totals.rates[rateKey];
      seg.orders++;
      seg.revenue += net;
      seg.commission += eff.amount;
      if (new Date(order.placed_at) < new Date(seg.from)) seg.from = order.placed_at;
      if (new Date(order.placed_at) > new Date(seg.to)) seg.to = order.placed_at;

      if (bucket) {
        const key = this.bucketKey(order.placed_at, bucket);
        if (key) {
          if (!totals.buckets[key]) totals.buckets[key] = { bucket: key, orders: 0, revenue: 0, commission: 0, earned: 0, pending: 0, paid: 0, reversed: 0 };
          totals.buckets[key].orders++;
          totals.buckets[key].revenue += net;
          totals.buckets[key].commission += eff.amount;
          if (totals[status.toLowerCase()] !== undefined) totals.buckets[key][status.toLowerCase()] += eff.amount;
        }
      }
    }

    const segments = Object.values(totals.rates)
      .sort((a, b) => new Date(a.from) - new Date(b.from))
      .map(s => ({
        rate: round2(s.rate),
        orders: s.orders,
        revenue: round2(s.revenue),
        commission: round2(s.commission),
        from: s.from,
        to: s.to
      }));

    const out = {
      orders: totals.orders,
      revenue: round2(totals.revenue),
      commission: round2(totals.commission),
      earned: round2(totals.earned),
      pending: round2(totals.pending),
      paid: round2(totals.paid),
      reversed: round2(totals.reversed),
      self_orders: totals.self_orders,
      cancelled: totals.cancelled,
      // What the money was actually struck at, versus today's headline rate.
      blended_rate: totals.revenue > 0 ? round2(totals.commission / totals.revenue * 100) : 0,
      avg_order_value: totals.orders > 0 ? round2(totals.revenue / totals.orders) : 0,
      frozen_only: totals.recomputed === 0 && derived === 0,
      buckets: totals.buckets,
      segments
    };
    out.bucket_list = Object.values(out.buckets).map(b => ({
      ...b,
      revenue: round2(b.revenue),
      commission: round2(b.commission),
      earned: round2(b.earned),
      pending: round2(b.pending),
      paid: round2(b.paid),
      reversed: round2(b.reversed)
    })).sort((a, b) => String(a.bucket).localeCompare(String(b.bucket)));
    return out;
  },

  /**
   * The admin rollup: every athlete, their frozen-rate commission for one window,
   * the same window split into buckets, and the previous equal-length window for
   * a trend. Filtering and sorting happen in the console afterwards — one fetch,
   * no round-trip per keystroke.
   *
   * @param {{period?: string, from?: string, to?: string, bucket?: string, athlete_id?: number}} query
   */
  async rollup(query = {}) {
    const window = this.resolveWindow(query);
    const parsed = query.athlete_id ? parseInt(query.athlete_id, 10) : null;
    const single = Number.isFinite(parsed) ? parsed : null;

    // One round-trip group. The athlete population and the ladder are cached, so a
    // warm rollup costs the order reads only.
    const [athleteRows, ladder, orders, prevWindowOrders, levelChanges, defaultRate] = await Promise.all([
      this.getAthletes({ fresh: query.fresh === '1' || query.fresh === true }),
      CommissionService.getLadder(),
      this.fetchOrders(window, { influencerId: single, useCache: !single }),
      // One athlete's window is small enough to read twice; the full list needs
      // the comparison period to draw a trend at all. "All time" skips it — there
      // is nothing before it, and the read would cost a full scan.
      window.comparable
        ? this.fetchOrders({ from: window.prev_from, to: window.prev_to }, { influencerId: single, useCache: !single })
        : Promise.resolve([]),
      this.fetchLevelChanges(window),
      this.getDefaultRate()
    ]);

    const ladderMap = {};
    ladder.forEach(l => { ladderMap[l.id] = l; });
    const bucket = window.bucket;
    // Newest buckets only when the window is huge ("All time"), so the payload
    // stays small; the money columns below still sum the entire window.
    const { keys: seriesKeys, capped: seriesCapped } = this.bucketKeys(window.from, window.to, bucket, MAX_BUCKETS);

    const changesByAthlete = {};
    (levelChanges || []).forEach(c => {
      const list = changesByAthlete[c.influencer_id] || (changesByAthlete[c.influencer_id] = []);
      list.push(c);
    });

    const prevByAthlete = {};
    (prevWindowOrders || []).forEach(o => {
      const bucketRow = prevByAthlete[o.influencer_id] || (prevByAthlete[o.influencer_id] = []);
      bucketRow.push(o);
    });

    // Group once: filtering the whole result set per athlete would walk it 57+ times.
    const ordersByAthlete = {};
    (orders || []).forEach(o => {
      const list = ordersByAthlete[o.influencer_id] || (ordersByAthlete[o.influencer_id] = []);
      list.push(o);
    });

    const rows = (single ? (athleteRows || []).filter(a => a.id === single) : (athleteRows || [])).map(a => {
      const own = ordersByAthlete[a.id] || [];
      const level = ladderMap[a.level_id] || null;
      const levelPct = CommissionService.pctOf(level);
      const pinned = a.commission_pct_override === undefined ? null : (parseFloat(a.commission_pct_override) || null);
      const currentRate = pinned ?? levelPct ?? defaultRate;

      const current = this.summarise(own, { bucket, currentRate });
      const previous = window.comparable ? this.summarise(prevByAthlete[a.id] || [], { bucket: null, currentRate }) : null;

      const series = seriesKeys.map(key => {
        const found = current.buckets[key];
        return {
          bucket: key,
          label: this.bucketLabel(key, bucket),
          orders: found ? found.orders : 0,
          revenue: found ? round2(found.revenue) : 0,
          commission: found ? round2(found.commission) : 0
        };
      });

      const changes = (changesByAthlete[a.id] || [])
        .filter(c => new Date(c.occurred_at) >= new Date(window.from))
        .sort((x, y) => new Date(y.occurred_at) - new Date(x.occurred_at));

      // "Rate since" — the date the money currently being promised started to apply.
      const rateSince = pinned !== null ? (a.commission_pct_updated_at || null) : (a.level_since || null);

      return {
        id: a.id,
        name: a.name,
        athlete_no: a.athlete_no,
        instagram_handle: a.instagram_handle,
        athlete_status: a.athlete_status,
        joined_at: a.joined_at,
        level_id: a.level_id,
        level_name: level ? level.display_name : 'Unranked',
        level_code: level ? level.code : null,
        level_ordinal: level ? level.ordinal : 0,
        level_since: a.level_since,
        rate: round2(currentRate),
        rate_source: pinned !== null ? 'PINNED' : (levelPct !== null ? 'LADDER' : 'DEFAULT'),
        rate_pinned_pct: pinned,
        rate_level_pct: levelPct,
        rate_note: a.commission_pct_note || null,
        rate_since: rateSince,
        ladder_rate: levelPct,
        orders: current.orders,
        revenue: current.revenue,
        commission: current.commission,
        earned: current.earned,
        pending: current.pending,
        paid: current.paid,
        reversed: current.reversed,
        self_orders: current.self_orders,
        cancelled: current.cancelled,
        blended_rate: current.blended_rate,
        avg_order_value: current.avg_order_value,
        frozen_only: current.frozen_only,
        rate_segments: current.segments,
        // More than one rate paid inside the window = the deal changed mid-period.
        rate_changed: current.segments.length > 1,
        level_changes: changes.map(c => ({ occurred_at: c.occurred_at, direction: c.direction, reason_code: c.reason_code })),
        prev_commission: previous ? previous.commission : null,
        prev_orders: previous ? previous.orders : null,
        prev_revenue: previous ? previous.revenue : null,
        // No orders in the comparison period means no baseline, not +100% growth.
        // A programme that started in March must not report 100% month-on-month.
        delta_pct: previous == null || previous.orders === 0
          ? null
          : (previous.commission > 0
            ? Math.round(((current.commission - previous.commission) / previous.commission) * 100)
            : (current.commission > 0 ? 100 : null)),
        series,
        best_bucket: current.bucket_list.length
          ? current.bucket_list.reduce((best, b) => (b.commission > best.commission ? b : best), current.bucket_list[0])
          : null
      };
    });

    rows.sort((x, y) => y.commission - x.commission || y.revenue - x.revenue);
    rows.forEach((r, i) => { r.rank = i + 1; });

    const sum = (key) => round2(rows.reduce((s, r) => s + (r[key] || 0), 0));
    const programSeries = seriesKeys.map((key, i) => ({
      bucket: key,
      label: this.bucketLabel(key, bucket),
      orders: rows.reduce((s, r) => s + (r.series[i].orders || 0), 0),
      revenue: round2(rows.reduce((s, r) => s + (r.series[i].revenue || 0), 0)),
      commission: round2(rows.reduce((s, r) => s + (r.series[i].commission || 0), 0))
    }));

    const bands = {};
    rows.forEach(r => {
      const key = String(r.rate);
      if (!bands[key]) bands[key] = { rate: r.rate, athletes: 0, orders: 0, revenue: 0, commission: 0, pinned: 0 };
      bands[key].athletes++;
      bands[key].orders += r.orders;
      bands[key].revenue += r.revenue;
      bands[key].commission += r.commission;
      if (r.rate_source === 'PINNED') bands[key].pinned++;
    });

    const totals = {
      athletes: rows.length,
      earning: rows.filter(r => r.orders > 0).length,
      orders: rows.reduce((s, r) => s + r.orders, 0),
      revenue: sum('revenue'),
      commission: sum('commission'),
      earned: sum('earned'),
      pending: sum('pending'),
      paid: sum('paid'),
      reversed: sum('reversed'),
      self_orders: rows.reduce((s, r) => s + r.self_orders, 0),
      blended_rate: rows.reduce((s, r) => s + r.revenue, 0) > 0
        ? round2(rows.reduce((s, r) => s + r.commission, 0) / rows.reduce((s, r) => s + r.revenue, 0) * 100)
        : 0,
      prev_commission: window.comparable ? sum('prev_commission') : null,
      prev_orders: window.comparable ? rows.reduce((s, r) => s + (r.prev_orders || 0), 0) : 0,
      rate_changed_athletes: rows.filter(r => r.rate_changed).length,
      pinned_athletes: rows.filter(r => r.rate_source === 'PINNED').length
    };
    totals.delta_pct = (!window.comparable || totals.prev_orders === 0)
      ? null
      : (totals.prev_commission > 0
        ? Math.round(((totals.commission - totals.prev_commission) / totals.prev_commission) * 100)
        : (totals.commission > 0 ? 100 : null));
    totals.has_baseline = window.comparable && totals.prev_orders > 0;

    return {
      window: {
        from: window.from,
        to: window.to,
        label: window.label,
        bucket,
        days: window.days,
        comparable: window.comparable,
        prev_from: window.prev_from,
        prev_to: window.prev_to,
        bucket_keys: seriesKeys,
        series_capped: seriesCapped
      },
      ladder: ladder.map(l => ({
        id: l.id,
        code: l.code,
        display_name: l.display_name,
        ordinal: l.ordinal,
        commission_pct: CommissionService.pctOf(l),
        updated_at: l.updated_at || null
      })),
      // The ladder is one shared table: the newest updated_at is when the rates
      // themselves were last edited, which explains a programme-wide shift.
      ladder_updated_at: ladder.reduce((max, l) => (l.updated_at && (!max || l.updated_at > max) ? l.updated_at : max), null),
      rate_columns_available: !athleteCache.degraded,
      default_rate: defaultRate,
      totals,
      bands: Object.values(bands).map(b => ({ ...b, revenue: round2(b.revenue), commission: round2(b.commission) }))
        .sort((a, b) => a.rate - b.rate),
      series: programSeries,
      partial: (windowCache.get(this.windowKey(window, single)) || {}).capped || false,
      rows
    };
  }
};

module.exports = CommissionRollup;
