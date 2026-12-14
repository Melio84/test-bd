'use strict';
/* ════════════════════════════════════════════════════════════════════════════
   Test du module d'exécution Kraken (krakenExecutor.js)
   ---------------------------------------------------------------------------
   • Signature Kraken v1 — vérifiée OFFLINE contre l'exemple connu-bon des docs.
   • createKrakenExecutor — null en paper / sans clés ; objet si live+clés.
   • KrakenClient — construction du body (JSON), en-têtes, placeOrder, closeOrder,
     validate=true, gestion des erreurs.
   Toutes les demandes réseau sont mockées via fetchFn injecté : aucun appel réel.
   ════════════════════════════════════════════════════════════════════════════ */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { krakenSignature, KrakenClient, createKrakenExecutor } = require('../krakenExecutor');

/* ── Helpers de mock ─────────────────────────────────────────────────────── */
function makeMockFetch(responder) {
  const calls = [];
  const fetchFn = (url, init, ms) => {
    calls.push({ url, init });
    return Promise.resolve(responder({ url, init }));
  };
  return { fetchFn, calls };
}

function mockResponse({ ok = true, status = 200, json = { error: [], result: {} } } = {}) {
  return { ok, status, json: async () => json };
}

const FAKE_SECRET = 'c2VjcmV0';   // base64 d'une chaîne (valide comme secret Kraken)

/* ── [0] Signature Kraken v1 — exemple connu-bon des docs Kraken ─────────── */
test('krakenSignature — exemple connu-bon des docs Kraken', () => {
  const sig = krakenSignature(
    '/0/private/AddOrder',
    '1616492376594',
    'nonce=1616492376594&ordertype=limit&pair=XBTUSD&price=37500&type=buy&volume=1.25',
    'kQH5HW/8p1uGOVjbgWA7FunAmGO8lsSUXNsu3eow76sz84Q18fWxnyRzBHCd3pd5nE9qa99HAZtuZuj6F1huXg=='
  );
  assert.equal(sig, '4/dpxb3iT4tp/ZCVEwSnEsLxx0bqyhLpdfOpc6fn7OR8+UClSV5n9E6aSS8MPtnRfp32bAb0nmbRn6H8ndwLUQ==');
});

/* ── [1] createKrakenExecutor ────────────────────────────────────────────── */
test('createKrakenExecutor — paper → null (aucun appel réseau)', () => {
  assert.equal(createKrakenExecutor({ EXECUTION_MODE: 'paper' }), null);
});
test('createKrakenExecutor — live sans clés → null', () => {
  assert.equal(createKrakenExecutor({ EXECUTION_MODE: 'live' }), null);
});
test('createKrakenExecutor — testnet sans clés → null', () => {
  assert.equal(createKrakenExecutor({ EXECUTION_MODE: 'testnet' }), null);
});
test('createKrakenExecutor — mode sans défini → null', () => {
  assert.equal(createKrakenExecutor({}), null);
});
test('createKrakenExecutor — live + clés → objet fonctionnel', () => {
  const ex = createKrakenExecutor({ EXECUTION_MODE: 'live', KRAKEN_API_KEY: 'AK', KRAKEN_SECRET_KEY: FAKE_SECRET });
  assert.ok(ex, 'exécuter créé');
  assert.equal(ex.mode, 'live');
  assert.ok(typeof ex.placeOrder === 'function');
  assert.ok(typeof ex.closeOrder === 'function');
  assert.ok(typeof ex.getOpenOrders === 'function');
  assert.ok(typeof ex.getBalance === 'function');
  assert.ok(ex.client instanceof KrakenClient);
});

/* ── [2] KrakenClient.placeOrder ─────────────────────────────────────────── */
test('KrakenClient.placeOrder — URL, body JSON, en-têtes', async () => {
  const { fetchFn, calls } = makeMockFetch(() => mockResponse());
  const client = new KrakenClient({ apiKey: 'AK', secret: FAKE_SECRET, bodyFormat: 'json', fetchFn });
  await client.placeOrder({ pair: 'BTCUSD', type: 'buy', ordertype: 'market', volume: 0.001 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.kraken.com/0/private/AddOrder');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.pair, 'BTCUSD');
  assert.equal(body.type, 'buy');
  assert.equal(body.ordertype, 'market');
  assert.equal(body.volume, '0.001');
  assert.ok(body.nonce, 'nonce présent dans le body');
  assert.equal(calls[0].init.headers['API-Key'], 'AK');
  assert.ok(calls[0].init.headers['API-Sign'], 'API-Sign présent');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.ok(!('price' in body), 'pas de price pour un order market');
});

test('KrakenClient.placeOrder — validate=true ajoute le paramètre (sans envoyer)', async () => {
  const { fetchFn, calls } = makeMockFetch(() => mockResponse());
  const client = new KrakenClient({ apiKey: 'AK', secret: FAKE_SECRET, bodyFormat: 'json', fetchFn });
  await client.placeOrder({ pair: 'BTCUSD', type: 'buy', ordertype: 'market', volume: 0.001, validate: true });
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.validate, 'true');
});

test('KrakenClient.placeOrder — limit ajoute price', async () => {
  const { fetchFn, calls } = makeMockFetch(() => mockResponse());
  const client = new KrakenClient({ apiKey: 'AK', secret: FAKE_SECRET, bodyFormat: 'json', fetchFn });
  await client.placeOrder({ pair: 'BTCUSD', type: 'buy', ordertype: 'limit', volume: 0.001, price: 50000 });
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.ordertype, 'limit');
  assert.equal(body.price, '50000');
});

test('KrakenClient.placeOrder — format form-encoded', async () => {
  const { fetchFn, calls } = makeMockFetch(() => mockResponse());
  const client = new KrakenClient({ apiKey: 'AK', secret: FAKE_SECRET, bodyFormat: 'form', fetchFn });
  await client.placeOrder({ pair: 'BTCUSD', type: 'buy', ordertype: 'market', volume: 0.001 });
  assert.equal(calls[0].init.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.ok(calls[0].init.body.startsWith('nonce='), 'body form commence par nonce=');
  assert.ok(calls[0].init.body.includes('pair=BTCUSD'));
  assert.ok(calls[0].init.body.includes('ordertype=market'));
});

/* ── [3] executor.closeOrder — mapping du côté ───────────────────────────── */
test('executor.closeOrder — BUY → sell, market', async () => {
  const { fetchFn, calls } = makeMockFetch(() => mockResponse());
  const ex = createKrakenExecutor({ EXECUTION_MODE: 'live', KRAKEN_API_KEY: 'AK', KRAKEN_SECRET_KEY: FAKE_SECRET }, { fetchFn });
  await ex.closeOrder({ symbol: 'BTCUSD', direction: 'BUY', qty: 0.001 });
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.pair, 'BTCUSD');
  assert.equal(body.type, 'sell');       // BUY → sell
  assert.equal(body.ordertype, 'market');
  assert.equal(body.volume, '0.001');
});

test('executor.closeOrder — SELL → buy, market', async () => {
  const { fetchFn, calls } = makeMockFetch(() => mockResponse());
  const ex = createKrakenExecutor({ EXECUTION_MODE: 'live', KRAKEN_API_KEY: 'AK', KRAKEN_SECRET_KEY: FAKE_SECRET }, { fetchFn });
  await ex.closeOrder({ symbol: 'ETHUSD', direction: 'SELL', qty: 1.5 });
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.type, 'buy');        // SELL → buy
  assert.equal(body.ordertype, 'market');
});

/* ── [4] Gestion des erreurs ─────────────────────────────────────────────── */
test('KrakenClient — HTTP non-2xx → throw', async () => {
  const { fetchFn } = makeMockFetch(() => mockResponse({ ok: false, status: 400 }));
  const client = new KrakenClient({ apiKey: 'AK', secret: FAKE_SECRET, fetchFn });
  await assert.rejects(() => client.getBalance(), /HTTP 400/);
});

test('KrakenClient — error: [...] → throw', async () => {
  const { fetchFn } = makeMockFetch(() => mockResponse({ ok: true, status: 200, json: { error: ['EAPI:Invalid API Key'], result: {} } }));
  const client = new KrakenClient({ apiKey: 'AK', secret: FAKE_SECRET, fetchFn });
  await assert.rejects(() => client.getBalance(), /Kraken: EAPI:Invalid API Key/);
});
