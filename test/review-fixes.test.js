'use strict';

/*
 * Tests des correctifs de la revue de code (décembre 2026)
 * =========================================================
 *   1. Profit factor = RATIO gains/pertes : un bot gagnant sans aucune perte a un PF
 *      infini (jamais une somme en dollars) → shouldDie() ne le tue pas et le fork
 *      n'est pas refusé au seuil PF, même si le gain total est < 1 $.
 *   2. openPosition() refuse l'ouverture quand le compte est halté par le contrôle
 *      de risque (avant, seul maybeEnter() testait haltedByRisk → le trade manuel
 *      /api/trade ouvrait des positions pendant un halt).
 *   3. executor.placeOrder mappe le format « bot » ({symbol, direction, qty}) vers le
 *      format client Kraken ({pair, type, ordertype, volume}) — avant, l'objet du bot
 *      était transmis tel quel → pair/type/volume undefined → ordre réel impossible.
 *   4. _maybeRealOrder refuse l'OUVERTURE SELL en mode réel (le spot Kraken ne sait
 *      pas vendre à découvert) tout en laissant passer BUY et les fermetures.
 *
 * Isolation : répertoires temporaires dédiés (POOL_STATE_FILE / WALLETS_FILE),
 * EXECUTION_MODE=paper pour les tests de pool, fetch mocké (aucun réseau).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs   = require('node:fs');
const os   = require('node:os');
const path = require('node:path');

const { BotPool, BotAccount } = require('../bot.js');
const { createKrakenExecutor } = require('../krakenExecutor.js');

function makeTempEnv(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cryptomelio-fixes-${tag}-`));
  return {
    dir,
    env: {
      POOL_STATE_FILE: path.join(dir, 'pool_state.json'),
      WALLETS_FILE: path.join(dir, 'wallets.json'),
      INITIAL_BALANCE: 500,
      EXECUTION_MODE: 'paper',
    },
  };
}

function makePool(env) {
  const pool = new BotPool(env);
  pool._startBot = async () => true;   // pas de feed réel dans les tests
  return pool;
}

function setTrades(bot, nets) {
  bot.account.metrics.closedTrades = nets.map(net => ({ net }));
  bot.account.metrics.totalProfit = nets.reduce((s, n) => s + n, 0);
}

function makeBot(pool, id, opts = {}) {
  const { budget = 100, fp = { enabled: false }, status = 'active' } = opts;
  const config = { budget, pairs: ['BTCUSD'], timeframe: '1h', forkPolicy: fp };
  pool.createBot(id, id, config, { deductFromTreasury: false });
  const bot = pool.bots.get(id);
  bot.status = status;
  return bot;
}

/* ── [1] Profit factor : ratio, jamais une somme en dollars ─────────────── */

test('PF — bot gagnant sans perte (gain total < 1 $) : PF infini, ni tué ni refusé au fork', async () => {
  const tmp = makeTempEnv('pf-infinite');
  try {
    const pool = makePool(tmp.env);
    const bot = makeBot(pool, 'winner', { budget: 100, fp: { enabled: true } });

    // 30 trades gagnants de +0,02 $ → gain total 0,60 $ (< seuils 0,9 et 1,2 en dollars).
    // Ancien bug : PF = 0,60 « dollars » → shouldDie() (PF < 0,9) tuait le bot et
    // forkBot refusait (PF ≤ 1,2) alors qu'il était 100 % gagnant.
    setTrades(bot, Array(30).fill(0.02));

    assert.equal(bot.shouldDie(), false, 'bot gagnant tué par shouldDie() despite PF infini');

    const r = await pool.forkBot('winner');
    assert.ok(r.ok, `fork refusé à tort : ${r.error}`);
    assert.ok(r.id.startsWith('winner_fork_'));
  } finally { fs.rmSync(tmp.dir, { recursive: true, force: true }); }
});

test('windowTradeStats — PF ratio inchangé quand il y a des pertes (convention verrouillée par les tests mutation)', () => {
  const { windowTradeStats } = require('../bot.js');
  const since = 1000;
  const trades = [
    { openedAt: 1100, t: 1200, net: 4 },    // +4
    { openedAt: 1300, t: 1400, net: -1 },   // -1
    { openedAt: 1500, t: 1600, net: 2 },    // +2
  ];
  const w = windowTradeStats(trades, since, 100);
  assert.equal(w.trades, 3);
  assert.equal(w.profitFactor, 6);          // (4+2)/1 = 6 — ratio, convention d'affichage inchangée
  assert.equal(w.netPnl, 5);
});

/* ── [2] openPosition refuse pendant un halt de risque ──────────────────── */

test('openPosition — haltedByRisk bloque toute ouverture (trade manuel compris)', () => {
  const account = new BotAccount({ id: 'halt', balance: 100 });
  // Sizing valide pour un solde de 100 $ : risque 0,5 $ → notional 25 $ ≥ min 10 $, marge 25 $ ≤ solde.
  const cfg = { riskPerTrade: 0.005, minTradeAmount: 10, maxLeverage: 1, feeRate: 0.001, slippageRate: 0 };

  // Sans halt : l'ouverture est possible.
  const okOpen = account.openPosition('BTCUSD', 'BUY', 100, { atr: 1 }, cfg, 'manuel');
  assert.ok(okOpen.ok, `ouverture normale refusée à tort : ${okOpen.reason}`);
  account.closePosition('BTCUSD', 101, 'test');

  // Halt de risque → refus explicite.
  account.haltedByRisk = true;
  const blocked = account.openPosition('BTCUSD', 'BUY', 100, { atr: 1 }, cfg, 'manuel');
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /halté/i);

  // Reset manuel (resetSafety) → réouverture possible.
  account.resetSafety();
  const reopened = account.openPosition('BTCUSD', 'BUY', 100, { atr: 1 }, cfg, 'manuel');
  assert.ok(reopened.ok, `réouverture après reset refusée : ${reopened.reason}`);
});

/* ── [3] executor.placeOrder — mapping du format bot → format Kraken ───── */

function makeMockFetch() {
  const calls = [];
  const fetchFn = (url, init) => {
    calls.push({ url, init });
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ error: [], result: {} }) });
  };
  return { fetchFn, calls };
}

const FAKE_SECRET = 'c2VjcmV0';

test('executor.placeOrder — {symbol, direction, qty} → {pair, type, ordertype, volume}', async () => {
  const { fetchFn, calls } = makeMockFetch();
  const ex = createKrakenExecutor({ EXECUTION_MODE: 'live', KRAKEN_API_KEY: 'AK', KRAKEN_SECRET_KEY: FAKE_SECRET }, { fetchFn });
  await ex.placeOrder({ symbol: 'BTCUSD', direction: 'BUY', qty: 0.001, price: 50000 });

  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.endsWith('/0/private/AddOrder'));
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.pair, 'BTCUSD');
  assert.equal(body.type, 'buy');          // direction BUY → type buy
  assert.equal(body.ordertype, 'market');
  assert.equal(body.volume, '0.001');
  assert.equal(body.price, undefined);     // pas de price sur un ordre market
});

test('executor.placeOrder — direction SELL → type sell', async () => {
  const { fetchFn, calls } = makeMockFetch();
  const ex = createKrakenExecutor({ EXECUTION_MODE: 'live', KRAKEN_API_KEY: 'AK', KRAKEN_SECRET_KEY: FAKE_SECRET }, { fetchFn });
  await ex.placeOrder({ symbol: 'ETHUSD', direction: 'SELL', qty: 1.5 });
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.pair, 'ETHUSD');
  assert.equal(body.type, 'sell');
});

/* ── [4] _maybeRealOrder — garde SELL en mode réel ─────────────────────── */

test('_maybeRealOrder — ouverture SELL refusée en live, BUY et fermetures laissés passer', async () => {
  const calls = [];
  const fakeExecutor = {
    mode: 'live',
    placeOrder: (o) => { calls.push(['open', o]); return Promise.resolve(); },
    closeOrder: (o) => { calls.push(['close', o]); return Promise.resolve(); },
  };
  const account = new BotAccount({ id: 'exec-guard', balance: 100, executor: fakeExecutor });

  // Ouverture SELL en réel → refusée (spot Kraken : pas de vente à découvert).
  account._maybeRealOrder('open', { symbol: 'BTCUSD', direction: 'SELL', qty: 0.001 });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(calls.length, 0, 'ordre SELL envoyé en live malgré la garde');

  // Ouverture BUY → transmise.
  account._maybeRealOrder('open', { symbol: 'BTCUSD', direction: 'BUY', qty: 0.001 });
  // Fermeture d'une position SELL (rachat) → transmise via closeOrder.
  account._maybeRealOrder('close', { symbol: 'BTCUSD', direction: 'SELL', qty: 0.001 });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], 'open');
  assert.equal(calls[1][0], 'close');
});