// ============================================================================
// CommissionService — the single source of truth for commission rates
// ----------------------------------------------------------------------------
// Commission belongs to the comfort level, with one exception an operator can
// set per athlete. Resolution order for the rate an order pays:
//   1. influencers.commission_pct_override    (per-athlete pin, admin-only)
//   2. comfort_levels.commission_pct          (the ladder, admin-editable)
//   3. comfort_levels.perks.commission_pct    (where the ladder was first seeded)
//   4. program_settings 'commission.default_pct'
//   5. 7 — the flat rate the programme launched with
//
// An override is NULL for almost every athlete, so the ladder stays the norm and
// a promotion still raises the rate the day the override is cleared.
//
// The rate an order was placed at is frozen on attributed_orders.commission_rate
// and is never recalculated (domain spec §06: commission is frozen at order
// time), so raising a rate only ever affects future orders. Anything that shows
// history — the portal Log tab, the admin Commissions tab — must read it back
// through effectiveOf() instead of multiplying net_value by today's rate.
// ============================================================================

const supabase = require('../../config/supabase');

const FALLBACK_RATE = 7;
const LADDER_TTL_MS = 15000;
const MAX_RATE = 60;

const ladderCache = { at: 0, rows: null };

// influencers.commission_pct_override ships in code before the SQL runs in
// Supabase. The override is read on the order-attribution hot path, so a
// missing column is remembered after the first failure instead of costing a
// retry query on every read.
let overrideColumnReady = true;

const MISSING_OVERRIDE = 'influencers.commission_pct_override is missing — run supabase_migration_athlete_commission_override.sql in the Supabase SQL Editor first';

function isMissingColumnError(error) {
  return /PGRST204|42703/i.test(String((error && (error.code || '')) + ' ' + ((error && error.message) || error)));
}

function toPct(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : null;
}

function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

const CommissionService = {
  FALLBACK_RATE,

  /** Resolve one level row's commission %, column first, then the perks object. */
  pctOf(level) {
    if (!level) return null;
    const column = toPct(level.commission_pct);
    return column !== null ? column : toPct(level.perks?.commission_pct);
  },

  /** An athlete row's own pinned rate, or null when they follow the ladder. */
  overrideOf(athlete) {
    return athlete ? toPct(athlete.commission_pct_override) : null;
  },

  /**
   * What ONE order paid, from the values frozen on its own row.
   *
   * This is the only honest way to show history: an order placed at 7 % still
   * earns 7 % the day after the athlete is promoted to 10 %. PayoutService pays
   * attributed_orders.commission_amount, so every read that disagrees with this
   * helper is a number nobody can be paid against.
   *
   * Order of preference:
   *   1. commission_rate + commission_amount as stored (the normal case)
   *   2. rate derived back out of the stored amount (rows written without a rate)
   *   3. the caller's current rate, flagged as 'CURRENT' — used only for a row
   *      that carries neither rate nor amount, so nothing is hidden as zero.
   *
   * @param {object} order — needs net_value and may carry commission_rate/commission_amount
   * @param {{currentRate?: number|null}} options — today's rate, for the last resort
   * @returns {{rate: number, amount: number, source: 'FROZEN'|'DERIVED'|'CURRENT'}}
   */
  effectiveOf(order, { currentRate = null } = {}) {
    const net = parseFloat(order && order.net_value) || 0;
    const storedRate = toPct(order && order.commission_rate);
    const storedAmount = toPct(order && order.commission_amount);

    if (storedRate !== null && storedRate > 0) {
      const amount = storedAmount !== null && storedAmount > 0
        ? round2(storedAmount)
        : round2(net * storedRate / 100);
      return { rate: storedRate, amount, source: 'FROZEN' };
    }
    if (storedAmount !== null && storedAmount > 0 && net > 0) {
      return { rate: round2(storedAmount / net * 100), amount: round2(storedAmount), source: 'DERIVED' };
    }
    const rate = toPct(currentRate) ?? 0;
    return { rate, amount: round2(net * rate / 100), source: 'CURRENT' };
  },

  /** Drop the cached ladder — call after an admin edit so athletes see it immediately. */
  invalidate() {
    ladderCache.at = 0;
    ladderCache.rows = null;
  },

  /**
   * All levels ordered by seniority with commission_pct resolved on each row.
   * Six rows, cached briefly because every commission read needs the ladder.
   */
  async getLadder({ fresh = false } = {}) {
    if (!fresh && ladderCache.rows && Date.now() - ladderCache.at < LADDER_TTL_MS) {
      return ladderCache.rows;
    }
    const { data, error } = await supabase.from('comfort_levels').select('*').order('ordinal');
    if (error) throw error;
    const rows = (data || []).map(level => ({ ...level, commission_pct: this.pctOf(level) }));
    ladderCache.rows = rows;
    ladderCache.at = Date.now();
    return rows;
  },

  async getDefaultRate() {
    const { data } = await supabase
      .from('program_settings')
      .select('value')
      .eq('key', 'commission.default_pct')
      .maybeSingle();
    return toPct(data?.value) ?? FALLBACK_RATE;
  },

  /**
   * One athlete's pinned rate, or null when they follow the ladder. Reads only
   * the override column so the note (an internal reason) never travels with it.
   * Degrades to null while the migration has not run.
   */
  async getOverride(influencerId) {
    if (!overrideColumnReady) return null;
    const { data, error } = await supabase
      .from('influencers')
      .select('id, commission_pct_override')
      .eq('id', influencerId)
      .maybeSingle();
    if (error) {
      if (isMissingColumnError(error)) {
        overrideColumnReady = false;
        return null;
      }
      throw error;
    }
    return toPct(data?.commission_pct_override);
  },

  /**
   * Pinned rates for many athletes at once — id -> { commission_pct, note,
   * updated_at }. Used by the admin console list so it never needs N queries.
   * Empty when the migration has not run.
   */
  async getOverridesFor(influencerIds) {
    const map = {};
    const ids = (influencerIds || []).filter(Boolean);
    if (!ids.length || !overrideColumnReady) return map;

    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      const { data, error } = await supabase
        .from('influencers')
        .select('id, commission_pct_override, commission_pct_note, commission_pct_updated_at')
        .in('id', chunk);
      if (error) {
        if (isMissingColumnError(error)) {
          overrideColumnReady = false;
          break;
        }
        throw error;
      }
      (data || []).forEach(row => {
        map[row.id] = {
          commission_pct: toPct(row.commission_pct_override),
          note: row.commission_pct_note || null,
          updated_at: row.commission_pct_updated_at || null
        };
      });
    }
    return map;
  },

  /**
   * Rate for one athlete: their pinned rate if they have one, otherwise their
   * level's rate, plus the next and top rungs, so a caller can render "you are
   * at 5%, 7% at the next level" without extra reads.
   *
   * Rates hold across rungs (a level keeps the rate of the anchor below it),
   * so next_rate is the rung right above while next_change_rate is the next rung
   * that actually pays differently — the one a raise is worth waiting for.
   *
   * @param {number} influencerId
   * @param {{fallback?: number|null}} options — rate to use when the athlete has no level
   */
  async getForAthlete(influencerId, { fallback = null } = {}) {
    let athlete = null;
    let readOverride = false;
    if (overrideColumnReady) {
      const { data, error } = await supabase
        .from('influencers')
        .select('level_id, commission_pct_override')
        .eq('id', influencerId)
        .maybeSingle();
      if (error && isMissingColumnError(error)) {
        overrideColumnReady = false;
      } else if (error) {
        throw error;
      } else {
        athlete = data;
        readOverride = true;
      }
    }
    if (!readOverride) {
      const { data, error } = await supabase
        .from('influencers')
        .select('level_id')
        .eq('id', influencerId)
        .maybeSingle();
      if (error) throw error;
      athlete = data;
    }

    const ladder = await this.getLadder();
    const current = athlete?.level_id ? ladder.find(l => l.id === athlete.level_id) || null : null;
    const next = current ? ladder.find(l => l.ordinal === current.ordinal + 1) || null : null;
    const top = ladder.length ? ladder[ladder.length - 1] : null;

    const overridePct = this.overrideOf(athlete);
    const levelPct = this.pctOf(current);
    const rate = overridePct ?? levelPct ?? fallback ?? await this.getDefaultRate();
    // A pinned rate sits outside the ladder, so rungs that pay less than the pin
    // are not a raise — only name a rung that actually pays more.
    const raise = current
      ? ladder.find(l => {
          const pct = this.pctOf(l);
          if (l.ordinal <= current.ordinal || pct === null) return false;
          return overridePct !== null ? pct > rate : pct !== rate;
        }) || null
      : null;

    return {
      rate,
      override_pct: overridePct,
      level_pct: levelPct,
      is_override: overridePct !== null,
      level_id: current?.id ?? null,
      level_name: current?.display_name ?? null,
      level_display_number: current?.display_number ?? null,
      next_rate: this.pctOf(next),
      next_level_name: next?.display_name ?? null,
      next_change_rate: this.pctOf(raise),
      next_change_level_name: raise?.display_name ?? null,
      top_rate: this.pctOf(top),
      top_level_name: top?.display_name ?? null
    };
  },

  /**
   * Admin write: set the commission % of one or more levels.
   * Validates the whole batch before touching the table, so a typo can never
   * leave half the ladder updated.
   *
   * @param {Array<{id:number|string, commission_pct:number|string}>} updates
   */
  async setLevelRates(updates) {
    if (!Array.isArray(updates) || updates.length === 0) throw new Error('levels array is required');

    const clean = updates.map(item => {
      const id = parseInt(item.id);
      const pct = toPct(item.commission_pct);
      if (!id) throw new Error('Every level needs an id');
      if (pct === null) throw new Error(`Every level needs a commission percentage (level ${id})`);
      if (pct < 0 || pct > MAX_RATE) throw new Error(`Commission must be between 0 and ${MAX_RATE}% (level ${id})`);
      return { id, commission_pct: Math.round(pct * 100) / 100 };
    });

    const written = [];
    for (const item of clean) {
      const { data: level, error: readError } = await supabase
        .from('comfort_levels')
        .select('id, perks')
        .eq('id', item.id)
        .single();
      if (readError) throw readError;

      // Keep perks in step with the column: older readers still look there.
      const perks = { ...(level.perks || {}), commission_pct: item.commission_pct };
      const { data, error } = await supabase
        .from('comfort_levels')
        .update({ commission_pct: item.commission_pct, perks, updated_at: new Date().toISOString() })
        .eq('id', item.id)
        .select()
        .single();

      if (error) {
        if (error.code === '42703' || /commission_pct/.test(error.message || '')) {
          throw new Error('comfort_levels.commission_pct is missing — run supabase_migration_level_commission.sql in the Supabase SQL Editor first');
        }
        throw error;
      }
      written.push(data);
    }

    this.invalidate();
    return written;
  },

  /**
   * Admin write: pin one athlete's per-order commission %, or clear the pin so
   * they follow the ladder again.
   *
   * Only future orders move — an order already attributed keeps the rate frozen
   * on its row, same as a ladder edit.
   *
   * @param {number|string} influencerId
   * @param {number|string|null} pct — blank, null or 'clear' removes the override
   * @param {{note?: string}} options — internal reason, shown in the console only
   */
  async setAthleteRate(influencerId, pct, { note = null } = {}) {
    const id = parseInt(influencerId);
    if (!id) throw new Error('A valid athlete id is required');

    const clear = pct === null || pct === undefined || pct === '' || String(pct).toLowerCase() === 'clear';
    let value = null;
    if (!clear) {
      value = toPct(pct);
      if (value === null) throw new Error('Enter a commission percentage, or clear the override');
      if (value < 0 || value > MAX_RATE) throw new Error(`Commission must be between 0 and ${MAX_RATE}%`);
      value = Math.round(value * 100) / 100;
    }

    const { data: athlete, error: readError } = await supabase
      .from('influencers')
      .select('id, name, level_id')
      .eq('id', id)
      .maybeSingle();
    if (readError) throw readError;
    if (!athlete) throw new Error('Athlete not found');

    const row = {
      commission_pct_override: value,
      commission_pct_note: note ? String(note).slice(0, 300) : null,
      commission_pct_updated_at: new Date().toISOString()
    };

    const { data, error } = await supabase
      .from('influencers')
      .update(row)
      .eq('id', id)
      .select('id, name, level_id, commission_pct_override, commission_pct_note, commission_pct_updated_at')
      .single();

    if (error) {
      if (isMissingColumnError(error)) {
        overrideColumnReady = false;
        throw new Error(MISSING_OVERRIDE);
      }
      throw error;
    }

    overrideColumnReady = true;
    const ladder = await this.getLadder();
    const levelPct = this.pctOf(ladder.find(l => l.id === athlete.level_id) || null);

    return {
      athlete: data,
      override_pct: toPct(data.commission_pct_override),
      level_pct: levelPct,
      effective_pct: toPct(data.commission_pct_override) ?? levelPct ?? await this.getDefaultRate(),
      follows_ladder: toPct(data.commission_pct_override) === null
    };
  }
};

module.exports = CommissionService;
