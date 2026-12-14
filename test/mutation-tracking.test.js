'use strict';

/*
 * Mutation au fork + suivi des résultats (bot.js) — tests déterministes
 * =====================================================================
 * Couvre la règle stricte « un seul gène muté par fork » et le suivi persistant
 * de ses résultats :
 *   1. exactement UN paramètre change par mutation (300 seeds, config médiane),
 *   2. amplitude ≤ 5 % de la plage autorisée + bornes min/max respectées (200 seeds aux bords),
 *   3. budget et plafonds de sécurité (maxDrawdown / minBotBalance / maxLeverage) jamais mutés,
 *   4. historique des mutations APPENDU à chaque génération et conservé après
 *      persistance + redémarrage (nouveau BotPool sur le même fichier d'état),
 *   5. lineage legacy (ancien schéma changes[]) migré en mémoire, sans écrasement au fork suivant,
 *   6. fenêtre d'évaluation : résultats réalisés visibles après les 30 premiers trades
 *      clôturés de l'enfant (PnL net après frais, expectancy, profit factor, win rate, drawdown),
 *      comparaison parent sur la même période post-fork + signalement explicite si le parent
 *      n'a pas assez de trades ; exposition via getBotData() (payload dashboard),
 *   7. mode paper forcé — bot.js ne contient AUCUN endpoint d'ordre Kraken (données de
 *      marché publiques uniquement) : aucun ordre réel ne peut être envoyé,
 *   8. fenêtre post-fork STRICTE : un trade ouvert avant le fork et clôturé après n'est pas
 *      compté ; les anciens trades sans date d'ouverture sont exclus et signalés « non
 *      comparables » (jamais attribués arbitrairement) ; parent avec trop peu de trades
 *      admissibles → comparaison signalée insuffisante.
 *
 * Isolation : chaque test utilise un répertoire temporaire dédié (POOL_STATE_FILE /
 * WALLETS_FILE) — data/pool_state.json et data/wallets.json ne sont JAMAIS touchés.
 * Mode paper forcé via l'env explicite des tests (.env ignoré). _startBot est stubbé
 * (aucun feed réel, aucun réseau). RNG injectable (LCG) → résultats reproductibles.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs   = require('node:fs');
const os   = require('node:os');
const path = require('node:path');

function makeTempEnv(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cryptomelio-mutation-${tag}-`));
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

const {
  BotPool, mutateConfig, GENE_BOUNDS,
  normalizeLineage, computeMutationResults, EVAL_WINDOW_TRADES,
} = require('../bot.js');

function makePool(env) {
  const pool = new BotPool(env);
  pool._startBot = async () => true;   // pas de feed réel dans les tests
  return pool;
}

/* ── Helpers déterministes (mêmes conventions que bot-lifecycle.test.js) ─── */

// Historique qualifié pour le fork : 35 gains (+2) / 5 pertes (-1) → PF = 14, net +65.
const QUALIFIED_NETS = [...Array(35).fill(2), ...Array(5).fill(-1)];

function setTrades(bot, nets) {
  bot.account.metrics.closedTrades = nets.map(net => ({ net }));
  bot.account.metrics.totalProfit = nets.reduce((s, n) => s + n, 0);
}

// Trades avec horodatage explicite (fenêtre post-fork stricte) : OUVERTURE et clôture
// après le fork, t croissant depuis `since`. setTrades() ci-dessus ne pose PAS de
// champs t/openedAt — les tests de fenêtre construisent donc leurs propres trades pour
// rester déterministes.
function setWindowTrades(bot, since, nets) {
  const trades = nets.map((net, i) => ({ openedAt: since + i * 1000, t: since + (i + 1) * 1000, net }));
  bot.account.metrics.closedTrades = [...(bot.account.metrics.closedTrades || []), ...trades];
  bot.account.metrics.totalProfit += nets.reduce((s, n) => s + n, 0);
}

function makeBot(pool, id, opts = {}) {
  const { budget = 100, fp = { enabled: false }, dp, evolution, status = 'active' } = opts;
  const config = { budget, pairs: ['BTCUSDT'], timeframe: '1h', forkPolicy: fp };
  if (dp) config.deathPolicy = dp;
  if (evolution) config.evolution = evolution;
  pool.createBot(id, id, config, { deductFromTreasury: false });
  const bot = pool.bots.get(id);
  bot.status = status;
  return bot;
}

function qualifyParent(pool, id = 'parent', fp = { enabled: true }, budget = 100) {
  const bot = makeBot(pool, id, { budget, fp });
  setTrades(bot, QUALIFIED_NETS);
  bot.account.maxDrawdownPercent = 5;   // < seuil de fork (15 %)
  return bot;
}

// Les ids de fork s'appuient sur Date.now() : on espace les forks successifs du même
// parent pour éviter une collision d'ids (« bot existe déjà »).
const sleep = ms => new Promise(r => setTimeout(r, ms));

// LCG déterministe (Numerical Recipes) — injectable dans mutateConfig via opts.rng.
function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

// Config parent avec TOUS les gènes explicites, aux bornes min ou max de GENE_BOUNDS.
function geneConfig(atBounds = 'min') {
  const w = k => (atBounds === 'max' ? GENE_BOUNDS.weights[k][1] : GENE_BOUNDS.weights[k][0]);
  const g = k => (atBounds === 'max' ? GENE_BOUNDS[k][1] : GENE_BOUNDS[k][0]);
  return {
    budget: 100,
    pairs: ['BTCUSDT'],
    timeframe: '1h',
    weights: { trend: w('trend'), momentum: w('momentum'), mean_reversion: w('mean_reversion'), breakout: w('breakout') },
    entryThreshold: g('entryThreshold'),
    trendMinADX: g('trendMinADX'),
    maxADXForMeanReversion: g('maxADXForMeanReversion'),
    breakoutMinADX: g('breakoutMinADX'),
    stopLossATRMult: g('stopLossATRMult'),
    trailingATRMult: g('trailingATRMult'),
    riskReward: g('riskReward'),
    minStopPercent: g('minStopPercent'),
    riskPerTrade: g('riskPerTrade'),
  };
}

// Config médiane : tous les gènes au milieu de leur plage (aucun gène sur une borne).
function midGeneConfig() {
  const w = k => (GENE_BOUNDS.weights[k][0] + GENE_BOUNDS.weights[k][1]) / 2;
  const g = k => (GENE_BOUNDS[k][0] + GENE_BOUNDS[k][1]) / 2;
  return {
    budget: 100,
    pairs: ['BTCUSDT'],
    timeframe: '1h',
    weights: { trend: w('trend'), momentum: w('momentum'), mean_reversion: w('mean_reversion'), breakout: w('breakout') },
    entryThreshold: g('entryThreshold'),
    trendMinADX: g('trendMinADX'),
    maxADXForMeanReversion: g('maxADXForMeanReversion'),
    breakoutMinADX: g('breakoutMinADX'),
    stopLossATRMult: g('stopLossATRMult'),
    trailingATRMult: g('trailingATRMult'),
    riskReward: g('riskReward'),
    minStopPercent: g('minStopPercent'),
    riskPerTrade: g('riskPerTrade'),
  };
}

// Chemins des gènes dont la valeur diffère entre deux configs (poids + scalaires).
function diffGenePaths(a, b) {
  const diffs = [];
  for (const k of Object.keys(GENE_BOUNDS.weights)) {
    if ((a.weights?.[k] ?? null) !== (b.weights?.[k] ?? null)) diffs.push(`weights.${k}`);
  }
  for (const k of Object.keys(GENE_BOUNDS).filter(k => k !== 'weights')) {
    if ((a[k] ?? null) !== (b[k] ?? null)) diffs.push(k);
  }
  return diffs;
}

// Vérifie qu'une mutation ne touche que des gènes connus et reste dans les bornes.
function assertGenesWithinBounds(m, label) {
  const SAFETY = ['budget', 'maxDrawdown', 'minBotBalance', 'maxLeverage'];
  const VALID = new Set([
    ...Object.keys(GENE_BOUNDS.weights).map(k => `weights.${k}`),
    ...Object.keys(GENE_BOUNDS).filter(k => k !== 'weights'),
  ]);
  for (const c of m.changes) {
    assert.ok(VALID.has(c.key), `${label} : gène inconnu muté (${c.key})`);
    assert.ok(!SAFETY.includes(c.key), `${label} : plafond de sécurité muté (${c.key})`);
    if (c.key.startsWith('weights.')) {
      const sub = c.key.slice('weights.'.length);
      const [lo, hi] = GENE_BOUNDS.weights[sub];
      assert.ok(m.genes.weights[sub] >= lo && m.genes.weights[sub] <= hi, `${label} : weights.${sub} hors bornes`);
    } else {
      const [lo, hi] = GENE_BOUNDS[c.key];
      assert.ok(m.genes[c.key] >= lo && m.genes[c.key] <= hi, `${label} : ${c.key} hors bornes`);
    }
  }
}

// Amplitude de la mutation ≤ 5 % de la plage autorisée (tolérance = demi-pas d'arrondi :
// poids → 3 décimales, scalaires → 4).
function assertAmplitudeAtMost5Percent(m, label) {
  for (const c of m.changes) {
    const isWeight = c.key.startsWith('weights.');
    const [lo, hi] = isWeight ? GENE_BOUNDS.weights[c.key.slice(8)] : GENE_BOUNDS[c.key];
    const maxDelta = 0.05 * (hi - lo);
    const tol = (isWeight ? 5e-4 : 5e-5) + 1e-9;
    assert.ok(Math.abs(c.to - c.from) <= maxDelta + tol,
      `${label} : amplitude ${Math.abs(c.to - c.from)} > 5 % de la plage (${maxDelta}) pour ${c.key}`);
  }
}

// Fork déterministe : Math.random patché autour de forkBot (mutateConfig sans opts.rng).
async function deterministicFork(pool, parentId, ratio, seed) {
  const realRandom = Math.random;
  Math.random = lcg(seed);
  try { return await pool.forkBot(parentId, ratio); } finally { Math.random = realRandom; }
}

/* ── 1. Exactement un gène muté par fork ─────────────────────────────────── */

test('mutation : exactement un gène change par mutation (300 seeds, config médiane)', () => {
  const cfg = midGeneConfig();
  for (let seed = 1; seed <= 300; seed++) {
    const m = mutateConfig(cfg, { rng: lcg(seed) });
    assert.equal(m.changes.length, 1, `seed ${seed} : ${m.changes.length} gènes mutés`);
    const c = m.changes[0];
    assert.ok(c.to !== c.from, `seed ${seed} : variation nulle sur ${c.key}`);
    assertGenesWithinBounds(m, `seed ${seed}`);
    assertAmplitudeAtMost5Percent(m, `seed ${seed}`);
    // Même assemblage que forkBot() : la config enfant ne diffère du parent QUE par ce gène.
    const childCfg = Object.assign({}, cfg, m.genes);
    assert.deepEqual(diffGenePaths(cfg, childCfg), [c.key], `seed ${seed} : gènes différents inattendus`);
  }
});

/* ── 2. Bornes + amplitude aux extrémités de la plage ────────────────────── */

test('mutation : bornes min/max respectées et amplitude ≤ 5 % de la plage (200 seeds aux bords)', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const atMin = seed % 2 === 0;
    const cfg = geneConfig(atMin ? 'min' : 'max');
    const m = mutateConfig(cfg, { rng: lcg(5000 + seed) });
    assert.equal(m.changes.length, 1, `seed ${seed} : ${m.changes.length} gènes mutés`);
    const c = m.changes[0];
    // Gène sur sa borne min → la mutation ne peut que monter ; sur sa borne max → descendre.
    if (atMin) assert.ok(c.to > c.from, `seed ${seed} : gène sous sa borne min (${c.key})`);
    else assert.ok(c.to < c.from, `seed ${seed} : gène au-dessus de sa borne max (${c.key})`);
    assertGenesWithinBounds(m, `seed ${seed}`);
    assertAmplitudeAtMost5Percent(m, `seed ${seed}`);
  }
});

/* ── 3. Budget et plafonds de sécurité jamais mutés (via fork réel) ──────── */

test('fork : budget et plafonds de sécurité intouchés, un seul gène diffère', async () => {
  const tmp = makeTempEnv('caps');
  try {
    const pool = makePool(tmp.env);
    qualifyParent(pool, 'parent', { enabled: false }, 100);

    const res = await deterministicFork(pool, 'parent', 0.4, 7);
    assert.ok(res.ok, `fork refusé : ${res.error}`);
    const parent = pool.bots.get('parent');
    const child = pool.bots.get(res.id);

    for (const k of ['maxDrawdown', 'minBotBalance', 'maxLeverage']) {
      assert.equal(child.config[k], parent.config[k], `${k} modifié au fork`);
    }
    assert.equal(child.config.budget, 40, `budget enfant ≠ alloc (floor(100 × 0.4))`);

    const lin = child.config.lineage;
    assert.ok(lin && Array.isArray(lin.history) && lin.history.length === 1, 'lineage absent ou mal formé');
    assert.equal(lin.param, lin.history[0].param);
    assert.ok(Number.isFinite(lin.from) && Number.isFinite(lin.to));
    assert.equal(lin.delta, +(lin.to - lin.from).toFixed(6));

    // La config enfant ne diffère de la config parent QUE par le gène muté.
    assert.deepEqual(diffGenePaths(parent.config, child.config), [lin.param]);
  } finally { fs.rmSync(tmp.dir, { recursive: true, force: true }); }
});

/* ── 4. Historique des mutations : append + survie au redémarrage ────────── */

test('lineage : historique conservé à travers les générations et la persistance/redémarrage', async () => {
  const tmp = makeTempEnv('history');
  try {
    const pool = makePool(tmp.env);
    qualifyParent(pool, 'parent', { enabled: false }, 250);

    // Génération 1 : parent → enfant.
    const r1 = await deterministicFork(pool, 'parent', 0.4, 11);
    assert.ok(r1.ok, `fork 1 refusé : ${r1.error}`);
    const child = pool.bots.get(r1.id);
    assert.equal(child.config.lineage.generation, 1);
    assert.equal(child.config.lineage.history.length, 1);

    // Génération 2 : l'enfant devient parent à son tour.
    setTrades(child, QUALIFIED_NETS);
    child.account.maxDrawdownPercent = 5;
    await sleep(5);   // ids de fork basés sur Date.now()
    const r2res = await deterministicFork(pool, r1.id, 0.4, 12);
    assert.ok(r2res.ok, `fork 2 refusé : ${r2res.error}`);
    const grandchild = pool.bots.get(r2res.id);

    // L'historique est APPENDU — l'événement de la génération précédente n'est pas écrasé.
    assert.equal(grandchild.config.lineage.history.length, 2);
    assert.deepEqual(grandchild.config.lineage.history[0], child.config.lineage.history[0]);
    assert.equal(child.config.lineage.history.length, 1, 'historique de l\'enfant écrasé par le fork suivant');

    const e1 = grandchild.config.lineage.history[0];
    const e2 = grandchild.config.lineage.history[1];
    assert.equal(e1.parent, 'parent');
    assert.equal(e1.generation, 1);
    assert.equal(e2.parent, r1.id);
    assert.equal(e2.generation, 2);
    for (const e of [e1, e2]) {
      assert.ok(typeof e.param === 'string' && e.param.length > 0, 'entrée sans param');
      assert.ok(Number.isFinite(e.from) && Number.isFinite(e.to), 'entrée sans from/to');
      assert.equal(e.delta, +(e.to - e.from).toFixed(6));
      assert.ok(Number.isFinite(e.at) && e.at > 0, 'entrée sans date de fork');
    }

    // Redémarrage : nouvel objet BotPool sur le même fichier d'état (loadState au constructeur).
    pool.saveState();
    const pool2 = makePool(tmp.env);
    assert.equal(pool2.executionMode, 'paper', 'mode non paper après redémarrage');
    assert.ok(pool2.bots.has(r1.id) && pool2.bots.has(r2res.id), 'bots perdus au rechargement');

    const child2 = pool2.bots.get(r1.id);
    const grandchild2 = pool2.bots.get(r2res.id);
    assert.equal(child2.config.lineage.history.length, 1);
    assert.equal(grandchild2.config.lineage.history.length, 2);
    assert.deepEqual(grandchild2.config.lineage.history[0], e1, 'événement gén. 1 altéré par la persistance');
    assert.deepEqual(grandchild2.config.lineage.history[1], e2, 'événement gén. 2 altéré par la persistance');

    // Vue unifiée post-rechargement : même historique, génération correcte.
    const lin = normalizeLineage(grandchild2.config.lineage);
    assert.equal(lin.history.length, 2);
    assert.equal(lin.generation, 2);
    assert.equal(lin.param, e2.param);   // le dernier événement décrit la création du bot lui-même
  } finally { fs.rmSync(tmp.dir, { recursive: true, force: true }); }
});

/* ── 5. Migration en mémoire du schéma legacy (changes[]) ────────────────── */

test('lineage : schéma legacy migré en mémoire — historique reconstruit, append au fork suivant', async () => {
  const tmp = makeTempEnv('legacy');
  try {
    // État écrit à la main avec le VIEUX schéma de lineage (avant cette fonctionnalité).
    const legacyLineage = {
      parent: 'root', generation: 1, mutated: true,
      changes: [{ key: 'entryThreshold', from: 0.4, to: 0.42 }],
      at: 1700000000000,
    };
    fs.writeFileSync(tmp.env.POOL_STATE_FILE, JSON.stringify({
      savedAt: new Date(1700000000000).toISOString(),
      executionMode: 'paper',
      autoForkEnabled: false,
      treasuryBalance: 400,
      initialBalance: 500,
      deadBots: {},
      bots: {
        legacy: {
          id: 'legacy', strategyName: 'strategy', status: 'active',
          config: { budget: 100, pairs: ['BTCUSDT'], timeframe: '1h', forkPolicy: { enabled: false }, lineage: legacyLineage },
          walletId: 'wallet_legacy',
          account: {
            balance: 100, initialBalance: 100, highWaterMark: 100, positions: {}, lastTradeAt: {},
            metrics: { wins: 35, losses: 5, totalProfit: 65, feesPaid: 0, avgWin: 2, avgLoss: -1, closedTrades: [] },
          },
          performanceHistory: [],
          updatedAt: 1700000000000,
        },
      },
    }, null, 2));

    const pool = makePool(tmp.env);   // loadState() dans le constructeur
    const bot = pool.bots.get('legacy');
    assert.ok(bot, 'bot legacy non chargé');

    // Migration en mémoire : l'ancien événement devient la première entrée de history.
    const lin = normalizeLineage(bot.config.lineage);
    assert.equal(lin.history.length, 1);
    assert.equal(lin.param, 'entryThreshold');
    assert.equal(lin.from, 0.4);
    assert.equal(lin.to, 0.42);
    assert.equal(lin.delta, 0.02);
    assert.equal(lin.parent, 'root');

    // Un fork de ce bot APPEND l'événement nouveau à l'historique reconstruit (pas d'écrasement).
    setTrades(bot, QUALIFIED_NETS);
    bot.account.maxDrawdownPercent = 5;
    const res = await deterministicFork(pool, 'legacy', 0.4, 21);
    assert.ok(res.ok, `fork refusé : ${res.error}`);
    const child = pool.bots.get(res.id);
    assert.equal(child.config.lineage.history.length, 2);
    assert.equal(child.config.lineage.history[0].param, 'entryThreshold', 'événement legacy écrasé');
    assert.equal(child.config.lineage.generation, 2, 'génération enfant ≠ legacy(1) + 1');
  } finally { fs.rmSync(tmp.dir, { recursive: true, force: true }); }
});

/* ── 6. Fenêtre d'évaluation : 30 trades clôturés de l'enfant ────────────── */

test('suivi : résultats réalisés visibles après les 30 premiers trades clôturés (fenêtre post-fork)', async () => {
  const tmp = makeTempEnv('window');
  try {
    assert.equal(EVAL_WINDOW_TRADES, 30);
    const pool = makePool(tmp.env);
    qualifyParent(pool, 'parent', { enabled: false }, 100);

    const res = await deterministicFork(pool, 'parent', 0.4, 99);
    assert.ok(res.ok, `fork refusé : ${res.error}`);
    const parent = pool.bots.get('parent');
    const child = pool.bots.get(res.id);
    const at = Number(child.config.lineage.at);
    assert.ok(Number.isFinite(at) && at > 0, 'date de fork absente du lineage');

    // 29 trades clôturés de l'enfant depuis le fork : fenêtre pas encore atteinte.
    setWindowTrades(child, at, [...Array(25).fill(2), ...Array(4).fill(-1)]);
    let r = computeMutationResults(child, parent);
    assert.equal(r.ready, false, 'fenêtre déclarée prête avant 30 trades');
    assert.equal(r.child.trades, 29);
    assert.equal(r.windowTrades, 30);

    // 30e trade → fenêtre atteinte : résultats réalisés de l'enfant.
    setWindowTrades(child, at, [2]);
    r = computeMutationResults(child, parent);
    assert.equal(r.ready, true);
    assert.equal(r.param, child.config.lineage.param);
    assert.equal(r.forkAt, at);
    assert.equal(r.generation, 1);
    // 26 gains (+2) / 4 pertes (-1) : net = 52 − 4 = 48 ; PF = 52/4 = 13.
    assert.deepEqual(r.child, {
      trades: 30, netPnl: 48, expectancy: 1.6, profitFactor: 13, winRate: 86.67, maxDrawdown: 4, maxDrawdownPercent: 10, unattributedTrades: 0,
    });

    // Parent : seulement 5 trades depuis le fork → comparaison impossible, signalée clairement.
    setWindowTrades(parent, at, [2, -1, 2, -1, 2]);
    r = computeMutationResults(child, parent);
    assert.equal(r.ready, true);
    assert.equal(r.parent.trades, 5);
    assert.equal(r.note, 'trades parent insuffisants pour comparer (5/30)');

    // Parent : ≥ 30 trades depuis le fork → comparaison complète, note levée.
    setWindowTrades(parent, at, [...Array(25).fill(1)]);
    r = computeMutationResults(child, parent);
    assert.equal(r.note, null);
    // [2,-1,2,-1,2] + 25×(+1) : net = 6 − 2 + 25 = 29 ; PF = 31/2 = 15.5 ; dd max = 1 $.
    assert.deepEqual(r.parent, {
      trades: 30, netPnl: 29, expectancy: 0.97, profitFactor: 15.5, winRate: 93.33, maxDrawdown: 1, maxDrawdownPercent: 1.67, unattributedTrades: 0,
    });

    // Visibilité API : getBotData() expose la même vue (payload dashboard / WS).
    const bd = child.getBotData();
    assert.ok(bd.mutation, 'mutation absente de getBotData()');
    assert.equal(bd.mutation.ready, true);
    assert.deepEqual(bd.mutation, computeMutationResults(child, parent));

    // Bot racine (jamais forké) → pas de suivi.
    assert.equal(computeMutationResults(parent, child), null);
  } finally { fs.rmSync(tmp.dir, { recursive: true, force: true }); }
});

/* ── 7. Mode paper — aucun ordre réel Kraken possible ───────────────────── */

test('mode : paper forcé et aucun endpoint d\'ordre Kraken dans bot.js (données de marché publiques uniquement)', () => {
  const tmp = makeTempEnv('paper');
  try {
    const pool = makePool(tmp.env);
    assert.equal(pool.executionMode, 'paper', 'mode non paper malgré EXECUTION_MODE=paper');

    // Garantie statique : bot.js ne contient AUCUN endpoint d'ordre signé. Si aucun chemin
    // de code n'existe pour placer un ordre, aucun ordre réel ne peut être envoyé.
    const src = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
    assert.ok(!src.includes('/0/private/'), 'endpoint privé Kraken présent dans bot.js');

    // Toutes les URLs HTTP(S) du module sont des lectures publiques Kraken (OHLC).
    const urls = [...src.matchAll(/https?:\/\/[^\s'`]+/g)].map(m => m[0]);
    assert.ok(urls.length > 0, 'aucune URL trouvée — assertion invalide');
    const PUBLIC_ENDPOINTS = ['/0/public/OHLC', '/0/public/Ticker'];
    for (const u of urls) {
      assert.ok(PUBLIC_ENDPOINTS.some(p => u.includes(p)), `URL non publique dans bot.js : ${u}`);
    }
  } finally { fs.rmSync(tmp.dir, { recursive: true, force: true }); }
});

/* ── 8. Fenêtre post-fork stricte (ouverture APRÈS le fork) ──────────────── */

test('fenêtre stricte : un trade du parent ouvert avant le fork et clôturé après n\'est pas compté post-fork', async () => {
  const tmp = makeTempEnv('strict-pre');
  try {
    const pool = makePool(tmp.env);
    qualifyParent(pool, 'parent', { enabled: false }, 100);

    const res = await deterministicFork(pool, 'parent', 0.4, 301);
    assert.ok(res.ok, `fork refusé : ${res.error}`);
    const parent = pool.bots.get('parent');
    const child = pool.bots.get(res.id);
    const at = Number(child.config.lineage.at);

    // Trade du parent OUVERT avant le fork et CLÔTURÉ après : il reflète l'ancienne
    // configuration — il ne doit PAS entrer dans les statistiques post-fork.
    parent.account.metrics.closedTrades.push({ openedAt: at - 60_000, t: at + 5_000, net: 10 });

    // 30 trades admissibles (ouverts ET clôturés après le fork) : fenêtre complète.
    setWindowTrades(parent, at, [...Array(29).fill(1), -1]);   // net = 28

    const r = computeMutationResults(child, parent);
    assert.equal(r.parent.trades, 30, 'trade ouvert avant le fork compté dans la fenêtre post-fork');
    assert.equal(r.parent.netPnl, 28, `netPnl inclut le trade pré-fork (attendu 28, obtenu ${r.parent.netPnl})`);
    assert.equal(r.parent.unattributedTrades, 0, 'trade daté ouvert avant le fork signalé à tort comme non comparable');
    assert.equal(r.note, null, `note inattendue : ${r.note}`);
  } finally { fs.rmSync(tmp.dir, { recursive: true, force: true }); }
});

test('fenêtre stricte : trades ouverts ET clôturés après le fork sont comptés (parent et enfant)', async () => {
  const tmp = makeTempEnv('strict-post');
  try {
    const pool = makePool(tmp.env);
    qualifyParent(pool, 'parent', { enabled: false }, 100);

    const res = await deterministicFork(pool, 'parent', 0.4, 302);
    assert.ok(res.ok, `fork refusé : ${res.error}`);
    const parent = pool.bots.get('parent');
    const child = pool.bots.get(res.id);
    const at = Number(child.config.lineage.at);

    // Parent et enfant : 30 trades chacun ouverts ET clôturés après le fork.
    setWindowTrades(parent, at, [...Array(25).fill(1), ...Array(5).fill(-1)]);   // net = 20 ; PF = 5 ; dd max = 5 (sommet +25 → +20)
    setWindowTrades(child, at, [...Array(30).fill(2)]);                          // net = 60

    const r = computeMutationResults(child, parent);
    assert.equal(r.ready, true, 'fenêtre enfant non prête malgré 30 trades admissibles');
    assert.deepEqual(r.parent, {
      trades: 30, netPnl: 20, expectancy: 0.67, profitFactor: 5, winRate: 83.33, maxDrawdown: 5, maxDrawdownPercent: 8.33, unattributedTrades: 0,
    });
    assert.deepEqual(r.child, {
      trades: 30, netPnl: 60, expectancy: 2, profitFactor: 60, winRate: 100, maxDrawdown: 0, maxDrawdownPercent: 0, unattributedTrades: 0,
    });
    assert.equal(r.note, null);
  } finally { fs.rmSync(tmp.dir, { recursive: true, force: true }); }
});

test('fenêtre stricte : anciens trades sans date d\'ouverture — exclus et signalés non comparables', async () => {
  const tmp = makeTempEnv('strict-legacy');
  try {
    const pool = makePool(tmp.env);
    qualifyParent(pool, 'parent', { enabled: false }, 100);

    const res = await deterministicFork(pool, 'parent', 0.4, 303);
    assert.ok(res.ok, `fork refusé : ${res.error}`);
    const parent = pool.bots.get('parent');
    const child = pool.bots.get(res.id);
    const at = Number(child.config.lineage.at);

    // 25 trades admissibles + 10 anciens trades SANS date d'ouverture, clôturés après le fork.
    setWindowTrades(parent, at, [...Array(25).fill(1)]);
    for (let i = 0; i < 10; i++) {
      parent.account.metrics.closedTrades.push({ t: at + 60_000 + i * 1000, net: 99 });   // schéma legacy : pas d'openedAt
    }

    const r = computeMutationResults(child, parent);
    assert.equal(r.parent.trades, 25, 'trades sans date d\'ouverture comptés dans la fenêtre post-fork');
    assert.equal(r.parent.netPnl, 25, `netPnl inclut des trades non datables (attendu 25, obtenu ${r.parent.netPnl})`);
    assert.equal(r.parent.unattributedTrades, 10);
    // Signalement explicite : données historiques non comparables + insuffisance.
    assert.ok(r.note.includes("sans date d'ouverture"), `note sans mention des trades non datables : ${r.note}`);
    assert.ok(r.note.includes('non comparables'), `note sans mention « non comparables » : ${r.note}`);
    assert.ok(r.note.includes('(25/30)'), `note sans insuffisance (25/30) : ${r.note}`);

    // 30 trades admissibles + legacy → comparaison complète, signalement conservé.
    setWindowTrades(parent, at, [1, 1, 1, 1, 1]);
    const r2 = computeMutationResults(child, parent);
    assert.equal(r2.parent.trades, 30);
    assert.equal(r2.note, "parent : 10 trade(s) historique(s) sans date d'ouverture — non comparables");
  } finally { fs.rmSync(tmp.dir, { recursive: true, force: true }); }
});

test('fenêtre stricte : parent avec trop peu de trades comparables — signalé insuffisant', async () => {
  const tmp = makeTempEnv('strict-few');
  try {
    const pool = makePool(tmp.env);
    qualifyParent(pool, 'parent', { enabled: false }, 100);

    const res = await deterministicFork(pool, 'parent', 0.4, 304);
    assert.ok(res.ok, `fork refusé : ${res.error}`);
    const parent = pool.bots.get('parent');
    const child = pool.bots.get(res.id);
    const at = Number(child.config.lineage.at);

    // Enfant : fenêtre complète. Parent : seulement 12 trades admissibles + 8 legacy.
    setWindowTrades(child, at, [...Array(30).fill(2)]);
    setWindowTrades(parent, at, [...Array(12).fill(1)]);
    for (let i = 0; i < 8; i++) {
      parent.account.metrics.closedTrades.push({ t: at + 60_000 + i * 1000, net: -3 });   // schéma legacy : pas d'openedAt
    }

    const r = computeMutationResults(child, parent);
    assert.equal(r.ready, true);
    assert.equal(r.parent.trades, 12, 'trades non datables comptés comme admissibles');
    assert.equal(r.parent.unattributedTrades, 8);
    // Le dashboard affiche la comparaison comme insuffisante (note = état « indisponible »).
    assert.equal(
      r.note,
      "parent : 8 trade(s) historique(s) sans date d'ouverture — non comparables · trades parent insuffisants pour comparer (12/30)",
    );

    // Visibilité API : la note est exposée via getBotData() (payload dashboard).
    const bd = child.getBotData();
    assert.equal(bd.mutation.note, r.note);
  } finally { fs.rmSync(tmp.dir, { recursive: true, force: true }); }
});
