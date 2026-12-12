/**
 * Pincode delivery check — decision matrix.
 *
 *   node test/testDeliveryCheck.js          stubbed carriers (deterministic)
 *   LIVE=1 node test/testDeliveryCheck.js   probes the real carrier APIs
 *
 * server.js is a monolith that starts listening on require(), so the delivery-check
 * block is sliced out of the source text and re-evaluated with injected
 * dependencies (same convention as testM6Ekart.js).
 */
const assert = require('assert');
const fs = require('fs');
const breakerApi = require('../src/utils/circuitBreaker');

const source = fs.readFileSync(__dirname + '/../server.js', 'utf8');

// ── source slices ─────────────────────────────────────────────────────────────
const deliveryStart = source.indexOf('const DELIVERY_CHECK_IST =');
const deliveryEnd = source.indexOf('// 40 checks / 15 min per IP');
assert.ok(deliveryStart > 0 && deliveryEnd > deliveryStart, 'delivery-check block not found in server.js');
const deliveryCode = source.slice(deliveryStart, deliveryEnd);

const composeCode = source.slice(source.indexOf('function composeTimeoutSignal('), source.indexOf('async function fetchWithRetry('));
const retryCode = source.slice(source.indexOf('async function fetchWithRetry('), source.indexOf('/**\n * Runs an advisory'));
const shiprocketCode = source.slice(source.indexOf('let shiprocketToken = null;'), source.indexOf('// ==================== SHIPROCKET HELPERS'));
const ekartCode = source.slice(source.indexOf('const EKART_BASE_URL ='), source.indexOf('// Today / tomorrow in IST'));

assert.ok(composeCode.startsWith('function composeTimeoutSignal('), 'composeTimeoutSignal slice');
assert.ok(retryCode.startsWith('async function fetchWithRetry('), 'fetchWithRetry slice');
assert.ok(shiprocketCode.includes('async function shiprocketAPI('), 'shiprocketAPI slice');
assert.ok(ekartCode.includes('async function ekartAPI('), 'ekartAPI slice');

const compose = new Function(`${composeCode}\nreturn composeTimeoutSignal;`)();
const passthroughBreaker = () => ({ fire: fn => fn() });

/**
 * @param {object} deps.probes  { shiprocket, delhivery, ekart } payloads, or functions
 * @param {object} deps.settings store_settings overrides
 */
function buildHarness(deps = {}) {
    const probes = deps.probes || {};
    const calls = { shiprocket: 0, delhivery: 0, ekart: 0, upserts: 0 };
    const seen = { shiprocketQuery: null, delhiveryQuery: null, ekartEndpoint: null };

    const unwrap = value => (typeof value === 'function' ? value() : value);
    const settings = Object.assign({
        delivery_check_default_tat_days: 5,
        delivery_check_oda_extra_days: 2,
        delivery_check_block_cod_on_ekart_only: true,
        delivery_check_block_cod_when_shiprocket_ekart_only: false,
        delivery_check_cache_hours: 6
    }, deps.settings || {});

    const getSetting = async (key, fallback) => (key in settings ? settings[key] : fallback);
    const getShiprocketToken = async () => 'test-token';
    const ekartConfigured = () => probes.ekart !== undefined;

    const shiprocketAPI = async (endpoint) => {
        calls.shiprocket++;
        seen.shiprocketQuery = new URL(endpoint, 'https://x').searchParams;
        const out = unwrap(probes.shiprocket);
        if (out instanceof Error) throw out;
        return out || { data: { available_courier_companies: [] } };
    };

    const fetchWithRetry = async (url) => {
        calls.delhivery++;
        seen.delhiveryQuery = new URL(url).searchParams;
        const out = unwrap(probes.delhivery);
        if (out instanceof Error) throw out;
        return { ok: true, status: 200, json: async () => (out || { delivery_codes: [] }) };
    };

    const ekartAPI = async (endpoint) => {
        calls.ekart++;
        seen.ekartEndpoint = endpoint;
        const out = unwrap(probes.ekart);
        if (out instanceof Error) throw out;
        return out || { status: false, remark: 'no cover' };
    };

    const supabase = {
        from: () => ({
            upsert: async (row) => {
                calls.upserts++;
                supabase.lastRow = row;
                return deps.persistError ? { error: { message: deps.persistError } } : { error: null };
            }
        })
    };

    const api = new Function(
        'getSetting', 'shiprocketAPI', 'getBreaker', 'fetchWithRetry', 'ekartConfigured', 'ekartAPI', 'supabase',
        `${deliveryCode}\nreturn { buildDeliveryVerdict, checkPincodeDelivery, normalizePincode, parseCarrierEtd, `
        + 'istDateKey, istDateLabel, resolvePickupPincode, cache: _deliveryCheckCache, inflight: _deliveryCheckInflight };'
    )(getSetting, shiprocketAPI, passthroughBreaker, fetchWithRetry, ekartConfigured, ekartAPI, supabase);

    return { api, calls, seen, supabase };
}

// ── fixtures (payload shapes captured from the live APIs, Dec 2026) ───────────
const SR_COD = {
    data: {
        available_courier_companies: [
            { courier_name: 'Delhivery', cod: 1, etd: 'Dec 19, 2026', estimated_delivery_days: 4, blocked: 0, rate: 55, city: 'New Delhi', state: 'Delhi' },
            { courier_name: 'Ekart Logistics', cod: 1, etd: 'Dec 21, 2026', estimated_delivery_days: 6, blocked: 0, rate: 58 }
        ]
    }
};
const SR_NO_COURIER = { data: { available_courier_companies: [] }, message: 'No courier service available between 123001 and 999999' };
const DH_COD = { delivery_codes: [{ postal_code: { pin: '560008', pre_paid: 'Y', cod: 'Y', cash: 'Y', pickup: 'Y', city: 'Bengaluru', state_code: 'KA', is_oda: 'N', max_amount: '20000' } }] };
const DH_ODA_NO_COD = { delivery_codes: [{ postal_code: { pin: '560008', pre_paid: 'Y', cod: 'N', cash: 'N', pickup: 'Y', city: 'Bengaluru', state_code: 'KA', is_oda: 'Y' } }] };
const DH_NONE = { delivery_codes: [] };
const EK_ONLY = { status: true, remark: 'Serviceable', details: { cod: true, max_cod_amount: 2000, forward_pickup: true, forward_drop: true, reverse_drop: true, city: 'Gwalior', state: 'Madhya Pradesh' } };
const EK_NO = { status: false, remark: 'Pincode not serviceable', details: {} };

const settle = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));

async function testDecisionMatrix() {
    process.env.SHIPROCKET_EMAIL = 'sr@test';
    process.env.SHIPROCKET_PASSWORD = 'sr-pass';
    process.env.DELHIVERY_API_KEY = 'dh-key';
    process.env.EKART_CLIENT_ID = 'ek-client';
    process.env.EKART_PICKUP_PINCODE = '123001';

    // 1. Shiprocket cover with a non-Ekart COD courier -> realtime ETD, COD stays on,
    //    and the fallback carriers are never probed (one sweep, not three).
    let h = buildHarness({ probes: { shiprocket: SR_COD, delhivery: DH_COD, ekart: EK_ONLY } });
    let v = await h.api.buildDeliveryVerdict('560008', { declaredValue: 1200 });
    assert.strictEqual(v.serviceable, true, 'SR: serviceable');
    assert.strictEqual(v.source, 'shiprocket', 'SR: source');
    assert.strictEqual(v.codAvailable, true, 'SR: COD on');
    assert.strictEqual(v.reason, null, 'SR: no COD restriction reason');
    assert.strictEqual(v.etaDate, h.api.istDateKey(new Date('Dec 19, 2026')), 'SR: earliest courier ETD wins');
    assert.strictEqual(v.days, 4, 'SR: days from estimated_delivery_days');
    assert.deepStrictEqual(v.carriers, ['Delhivery', 'Ekart Logistics'], 'SR: courier names');
    assert.strictEqual(v.allCouriersEkart, false, 'SR: mixed courier mix');
    assert.ok(/^Delivery by /.test(v.message), `SR: copy -> ${v.message}`);
    assert.ok(/Cash on Delivery available/.test(v.codMessage), 'SR: COD copy');
    assert.deepStrictEqual([h.calls.shiprocket, h.calls.delhivery, h.calls.ekart], [1, 0, 0], 'SR: no further probes once COD is settled');
    assert.strictEqual(h.seen.shiprocketQuery.get('cod'), '1', 'SR: probed with cod=1');
    assert.strictEqual(h.seen.shiprocketQuery.get('pickup_postcode'), '123001', 'SR: warehouse pickup pin');
    assert.strictEqual(h.seen.shiprocketQuery.get('weight'), '0.5', 'SR: fixed probe weight');

    // 2. Shiprocket empty, Delhivery covers with COD -> Delhivery verdict on the
    //    store default TAT (the pin-code master carries no ETA).
    h = buildHarness({ probes: { shiprocket: SR_NO_COURIER, delhivery: DH_COD, ekart: EK_ONLY } });
    v = await h.api.buildDeliveryVerdict('560008', {});
    assert.strictEqual(v.source, 'delhivery', 'DH: source');
    assert.strictEqual(v.serviceable, true, 'DH: serviceable');
    assert.strictEqual(v.codAvailable, true, 'DH: own COD flag decides');
    assert.strictEqual(v.days, 5, 'DH: default TAT');
    assert.strictEqual(v.city, 'Bengaluru', 'DH: city from pin master');
    assert.strictEqual(v.state, 'KA', 'DH: state code from pin master');
    assert.strictEqual(v.maxCodAmount, 20000, 'DH: max_cod_amount surfaced');
    assert.deepStrictEqual([h.calls.shiprocket, h.calls.delhivery, h.calls.ekart], [1, 1, 0], 'DH: stops after Delhivery COD');

    // 3. Nothing covers the pin -> honest "we don't deliver here".
    h = buildHarness({ probes: { shiprocket: SR_NO_COURIER, delhivery: DH_NONE, ekart: EK_NO } });
    v = await h.api.buildDeliveryVerdict('999999', {});
    assert.strictEqual(v.serviceable, false, 'none: not serviceable');
    assert.strictEqual(v.source, 'none', 'none: source');
    assert.strictEqual(v.codAvailable, false, 'none: no COD claim');
    assert.strictEqual(v.etaLabel, null, 'none: no date promised');
    assert.ok(/don't deliver/.test(v.message), `none: copy -> ${v.message}`);
    assert.strictEqual(h.calls.ekart, 1, 'none: Ekart is the last probe');

    // 4. The rule the feature exists for: aggregators/refunder fail, direct Ekart
    //    covers -> deliverable, but COD is switched off and flagged for GoKwik.
    h = buildHarness({ probes: { shiprocket: SR_NO_COURIER, delhivery: DH_NONE, ekart: EK_ONLY } });
    v = await h.api.buildDeliveryVerdict('474005', {});
    assert.strictEqual(v.serviceable, true, 'ekart-only: still deliverable');
    assert.strictEqual(v.source, 'ekart', 'ekart-only: source');
    assert.strictEqual(v.codAvailable, false, 'ekart-only: COD disabled');
    assert.strictEqual(v.reason, 'ekart_only', 'ekart-only: reason exported to GoKwik rules');
    assert.strictEqual(v.days, 7, 'ekart-only: default TAT + Ekart surcharge');
    assert.strictEqual(v.city, 'Gwalior', 'ekart-only: city');
    assert.strictEqual(v.maxCodAmount, 2000, 'ekart-only: Ekart cap surfaced');
    assert.ok(/Ekart/.test(v.codMessage), `ekart-only: copy explains why -> ${v.codMessage}`);
    assert.ok(/^Delivery by /.test(v.message), `ekart-only: still gives a date -> ${v.message}`);

    // 5. Shiprocket cover but prepaid-only couriers -> Delhivery's COD flag settles it.
    const SR_PREPAID = { data: { available_courier_companies: [{ courier_name: 'Blue Dart', cod: 0, etd: 'Dec 20, 2026', estimated_delivery_days: 5, blocked: 0 }] } };
    h = buildHarness({ probes: { shiprocket: SR_PREPAID, delhivery: DH_COD, ekart: EK_ONLY } });
    v = await h.api.buildDeliveryVerdict('560008', {});
    assert.strictEqual(v.source, 'shiprocket', 'prepaid SR: shiprocket keeps the ETA');
    assert.strictEqual(v.codAvailable, true, 'prepaid SR: Delhivery unlocks COD');
    assert.ok(v.carriers.includes('Delhivery'), 'prepaid SR: Delhivery listed as backup');
    assert.strictEqual(v.days, 5, 'prepaid SR: Shiprocket days kept over fallback');

    // 6. Delhivery covers prepaid but not COD, Ekart covers -> COD still off.
    h = buildHarness({ probes: { shiprocket: SR_NO_COURIER, delhivery: DH_ODA_NO_COD, ekart: EK_ONLY } });
    v = await h.api.buildDeliveryVerdict('560008', {});
    assert.strictEqual(v.source, 'delhivery', 'oda: Delhivery verdict stands');
    assert.strictEqual(v.serviceable, true, 'oda: serviceable');
    assert.strictEqual(v.days, 7, 'oda: TAT + oda surcharge');
    assert.strictEqual(v.codAvailable, false, 'oda: COD off');
    assert.ok(h.calls.ekart === 0 || v.reason !== 'ekart_only', 'oda: not mislabelled as ekart-only');

    // 7. Blocked couriers are not cover.
    const SR_BLOCKED = { data: { available_courier_companies: [{ courier_name: 'Delhivery', cod: 1, etd: 'Dec 19, 2026', blocked: 1 }] } };
    h = buildHarness({ probes: { shiprocket: SR_BLOCKED, delhivery: DH_NONE, ekart: EK_NO } });
    v = await h.api.buildDeliveryVerdict('560008', {});
    assert.strictEqual(v.serviceable, false, 'blocked: not counted as cover');
    assert.strictEqual(h.calls.delhivery, 1, 'blocked: falls through to Delhivery');

    // 8. Ekart-only pin, COD-kill switched off -> the raw Ekart COD flag is honoured.
    h = buildHarness({ probes: { shiprocket: SR_NO_COURIER, delhivery: DH_NONE, ekart: EK_ONLY }, settings: { delivery_check_block_cod_on_ekart_only: false } });
    v = await h.api.buildDeliveryVerdict('474005', {});
    assert.strictEqual(v.codAvailable, true, 'kill-switch off: Ekart COD respected');
    assert.strictEqual(v.reason, null, 'kill-switch off: not exported as no-COD');

    // 9. Stricter variant: every COD courier is Ekart -> treated as no reliable COD.
    const SR_EKART_ONLY_COD = { data: { available_courier_companies: [{ courier_name: 'Ekart Logistics', cod: 1, etd: 'Dec 22, 2026', estimated_delivery_days: 7, blocked: 0 }] } };
    h = buildHarness({ probes: { shiprocket: SR_EKART_ONLY_COD, delhivery: DH_NONE, ekart: EK_NO }, settings: { delivery_check_block_cod_when_shiprocket_ekart_only: true } });
    v = await h.api.buildDeliveryVerdict('474005', {});
    assert.strictEqual(v.serviceable, true, 'strict: Shiprocket cover still ships');
    assert.strictEqual(v.codAvailable, false, 'strict: Ekart-only couriers withhold COD');
    assert.strictEqual(h.calls.delhivery, 1, 'strict: keeps probing for a non-Ekart COD leg');

    // 10. Probe failure (auth down) degrades instead of claiming "not deliverable".
    h = buildHarness({ probes: { shiprocket: () => { throw new Error('Shiprocket auth failed: 401'); }, delhivery: DH_NONE, ekart: EK_NO } });
    v = await h.api.buildDeliveryVerdict('560008', {});
    assert.strictEqual(v.serviceable, false, 'failure: conservative verdict');
    assert.strictEqual(v.degraded, true, 'failure: flagged degraded');
    assert.deepStrictEqual(v.probeFailures, ['shiprocket: Shiprocket auth failed: 401'], 'failure: reason recorded');

    // 11. Delhivery pre_paid=N is not delivery cover even when COD says Y.
    const DH_PREPAID_N = { delivery_codes: [{ postal_code: { pin: '560008', pre_paid: 'N', cod: 'Y', city: 'X', state_code: 'Y' } }] };
    h = buildHarness({ probes: { shiprocket: SR_NO_COURIER, delhivery: DH_PREPAID_N, ekart: EK_NO } });
    v = await h.api.buildDeliveryVerdict('560008', {});
    assert.strictEqual(v.serviceable, false, 'pre_paid=N: no forward cover');

    console.log('PASS decision matrix (11 scenarios)');
}

async function testHelpers() {
    const { api } = buildHarness({ probes: {} });

    assert.strictEqual(api.normalizePincode(' 560008 '), '560008');
    assert.strictEqual(api.normalizePincode('56000'), null);
    assert.strictEqual(api.normalizePincode('abcd12'), null);
    assert.strictEqual(api.normalizePincode(null), null);
    assert.strictEqual(api.normalizePincode(123456), '123456');

    assert.strictEqual(api.parseCarrierEtd('Dec 19, 2026').getFullYear(), 2026);
    assert.strictEqual(api.istDateKey(api.parseCarrierEtd('19/12/26')), '2026-12-19', 'dd/mm/yy');
    assert.strictEqual(api.istDateKey(api.parseCarrierEtd('2026-12-19T00:00:00Z')), '2026-12-19', 'ISO');
    assert.strictEqual(api.parseCarrierEtd(''), null);
    assert.strictEqual(api.parseCarrierEtd('soon'), null);
    assert.strictEqual(api.istDateKey(null), null);

    const label = api.istDateLabel(new Date('2026-12-19T00:00:00+05:30'));
    assert.ok(/19 Dec/.test(label) && !/,/.test(label), `IST label -> ${label}`);

    console.log('PASS helpers (pincode, ETD parsing, IST labels)');
}

async function testCacheAndPersistence() {
    process.env.SHIPROCKET_EMAIL = 'sr@test';
    process.env.SHIPROCKET_PASSWORD = 'sr-pass';
    process.env.DELHIVERY_API_KEY = 'dh-key';

    // One sweep per pin, then served from cache; force=1 re-probes.
    let h = buildHarness({ probes: { shiprocket: SR_NO_COURIER, delhivery: DH_NONE, ekart: EK_ONLY } });
    const first = await h.api.checkPincodeDelivery('474005', { declaredValue: 1500 });
    const second = await h.api.checkPincodeDelivery('474005', { declaredValue: 1500 });
    assert.strictEqual(first.cached, false, 'first check is a real probe');
    assert.strictEqual(second.cached, true, 'second check served from cache');
    assert.strictEqual(h.calls.delhivery, 1, 'cached check issues no carrier calls');
    assert.strictEqual(h.supabase.lastRow.cod_available, false, 'verdict persisted for the GoKwik export');
    assert.strictEqual(h.supabase.lastRow.reason, 'ekart_only', 'reason persisted');
    await h.api.checkPincodeDelivery('474005', { declaredValue: 1500, force: true });
    assert.strictEqual(h.calls.delhivery, 2, 'force bypasses cache');

    // Value band is part of the key (courier mix and COD caps move with value).
    await h.api.checkPincodeDelivery('474005', { declaredValue: 9000 });
    assert.strictEqual(h.calls.delhivery, 3, 'different order value = different band');

    // Concurrent shoppers on a fresh pin must share one sweep.
    h = buildHarness({ probes: { shiprocket: SR_NO_COURIER, delhivery: DH_COD, ekart: EK_ONLY } });
    const raced = await Promise.all([1, 2, 3, 4].map(() => h.api.checkPincodeDelivery('380015', {})));
    assert.strictEqual(h.calls.delhivery, 1, '4 concurrent checks = 1 carrier sweep');
    assert.strictEqual(raced.filter(r => r.cached).length, 0, 'in-flight joins are not cache hits');
    assert.strictEqual(h.api.inflight.size, 0, 'in-flight entry cleared');
    assert.strictEqual(h.api.cache.size, 1, 'one cache row');

    // A missing table costs one probe, then writes self-disable for an hour.
    h = buildHarness({ probes: { shiprocket: SR_NO_COURIER, delhivery: DH_COD, ekart: EK_ONLY }, persistError: 'relation "pincode_delivery_checks" does not exist' });
    await h.api.checkPincodeDelivery('380015', {});
    await settle();
    assert.strictEqual(h.calls.upserts, 1, 'a check issues exactly one write attempt');
    await h.api.checkPincodeDelivery('110001', {});
    await h.api.checkPincodeDelivery('600001', {});
    await settle();
    assert.strictEqual(h.calls.upserts, 1, 'a failing table backs off instead of one write per request');
    assert.strictEqual(h.calls.delhivery, 3, 'customer checks keep working without the table');

    // Invalid input never reaches a carrier.
    h = buildHarness({ probes: { shiprocket: SR_COD, delhivery: DH_COD, ekart: EK_ONLY } });
    await assert.rejects(
        () => h.api.checkPincodeDelivery('1234', {}),
        err => err.code === 'INVALID_PINCODE' && err.status === 400,
        'invalid pincode rejects with 400'
    );
    assert.strictEqual(h.calls.shiprocket, 0, 'invalid pincode issues no probe');

    console.log('PASS cache, single-flight, write backoff, validation');
}

// ── HTTP layer: the two public routes exactly as server.js mounts them ─────────
const routeCode = source.slice(deliveryStart, source.indexOf('// ==================== ADMIN ENDPOINTS'));
assert.ok(routeCode.includes("app.post('/api/delivery/check'"), 'public POST route is inside the sliced block');
assert.ok(routeCode.includes("app.get('/api/delivery/check/:pincode'"), 'public GET route is inside the sliced block');

async function testHttpLayer() {
    process.env.SHIPROCKET_EMAIL = 'sr@test';
    process.env.SHIPROCKET_PASSWORD = 'sr-pass';
    process.env.DELHIVERY_API_KEY = 'dh-key';

    // Build the mini app from the route slice with mutable settings.
    const settings = { delivery_check_default_tat_days: 5, delivery_check_oda_extra_days: 2 };
    const getSetting = async (key, fallback) => (key in settings ? settings[key] : fallback);
    const express = require('express');
    const rateLimit = require('express-rate-limit');
    const handlerCode = source.slice(source.indexOf('function rateLimitHandler('), source.indexOf('// Simple suspicious activity tracker'));
    const rateLimitHandler = new Function('logger', `${handlerCode}\nreturn rateLimitHandler;`)({ warn: () => {} });

    const calls = { shiprocket: 0, delhivery: 0, ekart: 0 };
    const shiprocketAPI = async () => { calls.shiprocket++; return SR_NO_COURIER; };
    const fetchWithRetry = async () => { calls.delhivery++; return { ok: true, json: async () => DH_NONE }; };
    const ekartAPI = async () => { calls.ekart++; return EK_ONLY; };

    const app = express();
    app.use(express.json());
    new Function('app', 'rateLimit', 'rateLimitHandler', 'getSetting', 'shiprocketAPI', 'getBreaker',
        'fetchWithRetry', 'ekartConfigured', 'ekartAPI', 'supabase', routeCode)(
        app, rateLimit, rateLimitHandler, getSetting, shiprocketAPI, passthroughBreaker,
        fetchWithRetry, () => true, ekartAPI, { from: () => ({ upsert: async () => ({ error: null }) }) });

    const server = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/delivery/check`;
    const post = (body, headers = {}) => fetch(base, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body)
    });

    try {
        // The widget's exact call: Ekart-only pin -> deliverable, COD withheld, a date given.
        let res = await post({ pincode: '474005', orderValue: 1499 });
        assert.strictEqual(res.status, 200, 'POST 200');
        let v = await res.json();
        assert.deepStrictEqual(
            [v.success, v.serviceable, v.codAvailable, v.source, v.reason, v.cached],
            [true, true, false, 'ekart', 'ekart_only', false], 'route response shape');
        for (const field of ['pincode', 'message', 'codMessage', 'etaLabel', 'etaDate', 'days', 'carriers', 'checkedAt']) {
            assert.ok(v[field] !== undefined && v[field] !== '', `widget reads ${field} - it must be present`);
        }
        assert.strictEqual(v.pincode, '474005');

        // GET form of the same check.
        res = await fetch(`${base}/560008?force=1`);
        v = await res.json();
        assert.strictEqual(res.status, 200, 'GET 200');
        assert.strictEqual(v.serviceable, true, 'GET answers the pin in the path');
        assert.strictEqual(v.cached, false, 'force=1 re-probes');

        // Junk input is rejected before any carrier is touched.
        const before = calls.shiprocket;
        res = await post({ pincode: '474' });
        assert.strictEqual(res.status, 400, 'short pincode -> 400');
        assert.match((await res.json()).error, /6-digit/, '400 copy is user-facing');
        res = await post({});
        assert.strictEqual(res.status, 400, 'missing pincode -> 400');
        assert.strictEqual(calls.shiprocket, before, 'invalid input issues no carrier probe');

        // Kill switch: one store setting takes the widget offline without a deploy.
        settings.delivery_check_enabled = false;
        res = await post({ pincode: '474005' });
        assert.strictEqual(res.status, 503, 'disabled -> 503');
        assert.strictEqual((await res.json()).disabled, true, 'disabled flag for the widget');
        delete settings.delivery_check_enabled;

        // Abuse guard: 40 checks / 15 min per IP, and authenticated callers are exempt.
        let limited = 0, accepted = 0;
        for (let i = 0; i < 55; i++) {
            const r = await post({ pincode: String(700000 + i) });
            r.status === 429 ? limited++ : accepted++;
        }
        assert.ok(limited > 0, `anonymous flood hits the limiter (${limited} x 429)`);
        let bearerLimited = 0;
        for (let i = 0; i < 8; i++) {
            const r = await post({ pincode: String(800000 + i) }, { Authorization: 'Bearer internal' });
            if (r.status === 429) bearerLimited++;
        }
        assert.strictEqual(bearerLimited, 0, 'bearer (ops / bot) calls skip the storefront limiter');
        assert.ok(accepted > 0 && accepted <= 40, `storefront limiter budget is ~40 (got ${accepted} accepted)`);
    } finally {
        server.close();
    }

    // The routes must sit after app.use(cors()) or the widget gets blocked by the browser.
    assert.ok(source.indexOf('app.use(cors(') < source.indexOf("app.post('/api/delivery/check'"),
        'delivery routes are mounted after cors()');

    console.log('PASS http layer (routes, status codes, kill switch, rate limit, cors order)');
}

// ── LIVE mode: real carrier APIs, read-only probes ───────────────────────────
async function runLive(pincodes) {
    // override: true — the deterministic phase above deliberately sets fake carrier
    // credentials, and dotenv leaves already-set vars alone without it.
    require('dotenv').config({ path: __dirname + '/../.env', override: true });
    process.env.CIRCUIT_BREAKER_ENABLED = 'false';

    const realFetchWithRetry = new Function('composeTimeoutSignal', 'OUTBOUND_TIMEOUT_MS', 'console',
        `${retryCode}\nreturn fetchWithRetry;`)(compose, 20000, console);
    const shiprocket = new Function('fetchWithRetry', 'getBreaker', 'isBreakerOpen',
        `${shiprocketCode}\nreturn { shiprocketAPI, getShiprocketToken };`)(realFetchWithRetry, breakerApi.getBreaker, breakerApi.isBreakerOpen);
    const ekart = new Function('composeTimeoutSignal', 'getBreaker', 'isBreakerOpen', 'fetchWithRetry',
        `${ekartCode}\nreturn { ekartAPI, ekartConfigured };`)(compose, breakerApi.getBreaker, breakerApi.isBreakerOpen, realFetchWithRetry);

    const settings = { delivery_check_default_tat_days: 5, delivery_check_oda_extra_days: 2 };
    const getSetting = async (key, fallback) => (key in settings ? settings[key] : fallback);
    const api = new Function(
        'getSetting', 'shiprocketAPI', 'getBreaker', 'fetchWithRetry', 'ekartConfigured', 'ekartAPI', 'supabase',
        `${deliveryCode}\nreturn { buildDeliveryVerdict, resolvePickupPincode };`
    )(
        getSetting,
        shiprocket.shiprocketAPI,
        breakerApi.getBreaker,
        realFetchWithRetry,
        ekart.ekartConfigured,
        ekart.ekartAPI,
        { from: () => ({ upsert: async () => ({ error: { message: 'live test: persistence disabled' } }) }) }
    );

    console.log(`\nLIVE probes (pickup pin ${await api.resolvePickupPincode()})`);
    let ekartOnly = 0;
    for (const pin of pincodes) {
        const v = await api.buildDeliveryVerdict(pin, { declaredValue: 1500 });
        const eta = v.etaLabel ? `${v.etaLabel} (${v.days}d)` : 'no date';
        console.log(`  ${pin}  ${v.serviceable ? 'DELIVERABLE' : 'NO COVER   '}  ${v.source.padEnd(10)} ${eta.padEnd(20)} COD:${v.codAvailable ? 'yes' : 'no '}  ${(v.carriers || []).slice(0, 3).join('/') || '-'}${v.probeFailures ? '  failures: ' + v.probeFailures.join(', ') : ''}`);
        // Invariants that must hold against real payloads.
        assert.ok(v.message, `${pin}: customer copy is always present`);
        assert.strictEqual(typeof v.codAvailable, 'boolean', `${pin}: codAvailable boolean`);
        if (v.serviceable) assert.ok(v.etaLabel, `${pin}: deliverable pins carry a date`);
        if (v.source === 'ekart') {
            ekartOnly++;
            assert.strictEqual(v.codAvailable, false, `${pin}: Ekart-only must not promise COD`);
            assert.strictEqual(v.reason, 'ekart_only', `${pin}: Ekart-only flagged for GoKwik export`);
        }
    }
    console.log(`LIVE: ${pincodes.length} pincodes checked, ${ekartOnly} Ekart-only (COD withheld)`);
}

async function run() {
    await testHelpers();
    await testDecisionMatrix();
    await testCacheAndPersistence();
    await testHttpLayer();
    if (process.env.LIVE === '1') {
        await runLive((process.env.LIVE_PINS || '560008,110001,474005,999999').split(',').map(p => p.trim()).filter(Boolean));
    } else {
        console.log('\n(stubbed run — LIVE=1 node test/testDeliveryCheck.js to probe real carrier APIs)');
    }
}

run().catch(error => { console.error('FAIL delivery-check:', error); process.exitCode = 1; });
