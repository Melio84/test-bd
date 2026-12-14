'use strict';

/*
 * Audit du cycle de vie des bots (bot.js) — tests déterministes
 * =============================================================
 * Couvre : seuils de fork manuel, cohérence du capital (fork réussi / refusé /
 * échec de démarrage de l'enfant / suppression), snapshots crash-safe pendant un
 * rollback de fork, reprise loadState d'un état intermédiaire « dead », mutations
 * bornées (gènes vs plafonds de sécurité), limite de descendants (plafond durée de
 * vie : descendants vivants ET supprimés, petits-enfants inclus), auto-suppression
 * (seuils stricts + exception faillite — choix A en attente) et redémarrage complet
 * depuis l'état sauvegardé.
 *
 * Isolation : chaque test utilise un répertoire temporaire dédié (POOL_STATE_FILE /
 * WALLETS_FILE) — data/pool_state.json et data/wallets.json ne sont JAMAIS touchés.
 * Mode paper forcé. _startBot est stubbé (aucun feed réel). Données entières →
 * r2() identité : les égalités de capital sont exactes.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs   = require('node:fs');
const os   = require('node:os');
const path = require('node:path');

function makeTempEnv(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cryptomelio-lifecycle-${tag}-`));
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

const { BotPool, mutateConfig, GENE_BOUNDS } = require('../bot.js');

function makePool(env) {
  const pool = new BotPool(env);
  pool._startBot = async () => true;   // pas de feed réel dans les tests
  return pool;
}

/* ── Helpers déterministes ─────────────────────────────────────────────── */

// Historique qualifié pour le fork : 35 gains (+2) / 5 pertes (-1) → PF = 14, net +65.
const QUALIFIED_NETS = [...Array(35).fill(2), ...Array(5).fill(-1)];

function setTrades(bot, nets) {
  bot.account.metrics.closedTrades = nets.map(net => ({ net }));
  bot.account.metrics.totalProfit = nets.reduce((s, n) => s + n, 0);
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

// Invariant de capital : trésorerie + bots vivants + records deadBots.
// Les records transférés en trésorerie ont balance 0 → pas de double comptage.
function totalCapital(pool) {
  let t = pool.treasuryBalance;
  for (const b of pool.bots.values()) t += b.account.balance;
  for (const r of Object.values(pool.deadBots)) t += r.balance;
  return t;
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

// Chemins des gènes dont la valeur diffère entre deux configs (ordre stable).
function diffGenePaths(a, b) {
  const out = [];
  for (const key of [
    ...Object.keys(GENE_BOUNDS.weights).map(k => `weights.${k}`),
    ...Object.keys(GENE_BOUNDS).filter(k => k !== 'weights'),
  ]) {
    const av = key.startsWith('weights.') ? a?.weights?.[key.slice(8)] : a?.[key];
    const bv = key.startsWith('weights.') ? b?.weights?.[key.slice(8)] : b?.[key];
    if (av !== bv) out.push(key);
  }
  return out;
}

/* ════════════════════════════════════════════════════════════════════════
   Groupe 1 — Seuils de fork manuel (forkBot)
   Ordre des checks dans forkBot : trades → PF (≤) → expectancy (>0) → DD (>)
   → maxChildren → capital (hors force).
   ════════════════════════════════════════════════════════════════════════ */

test('fork manuel : historique insuffisant (< minTradesBeforeFork) → refusé', async t => {
  const tmp = makeTempEnv('trades');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  const pool = makePool(tmp.env);

  const bot = makeBot(pool, 'parent', { fp: { enabled: false } });
  setTrades(bot, [...Array(25).fill(1), ...Array(4).fill(-1)]);   // 29 trades, PF élevé
  bot.account.maxDrawdownPercent = 5;

  const res = await pool.forkBot('parent', 0.4);
  assert.equal(res.ok, false);
  assert.match(res.error, /trades insuffisants \(29 < 30\)/);
  assert.equal(pool.bots.size, 1);
  assert.equal(bot.account.balance, 100);
  assert.equal(totalCapital(pool), 600);
});

test('fork manuel : PF = 1.2 exactement → refusé (seuil inclusif ≤)', async t => {
  const tmp = makeTempEnv('pf-border');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  const pool = makePool(tmp.env);

  // 30 gains (+1) / 25 pertes (-1) → PF = 30/25 = 1.2 (même double que le littéral).
  const bot = makeBot(pool, 'parent', { fp: { enabled: false } });
  setTrades(bot, [...Array(30).fill(1), ...Array(25).fill(-1)]);
  bot.account.maxDrawdownPercent = 5;

  const res = await pool.forkBot('parent', 0.4);
  assert.equal(res.ok, false);
  assert.match(res.error, /profit factor insuffisant \(1\.20 ≤ 1\.2\)/);
  assert.equal(pool.bots.size, 1);
});

test('fork manuel : PF > 1.2 → accepté (solde parent/enfant exacts)', async t => {
  const tmp = makeTempEnv('pf-ok');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  const pool = makePool(tmp.env);

  // 31 gains (+1) / 24 pertes (-1) → PF ≈ 1.29 > 1.2.
  const bot = makeBot(pool, 'parent', { fp: { enabled: false } });
  setTrades(bot, [...Array(31).fill(1), ...Array(24).fill(-1)]);
  bot.account.maxDrawdownPercent = 5;

  const res = await pool.forkBot('parent', 0.4);
  assert.equal(res.ok, true);
  const child = pool.bots.get(res.id);
  assert.ok(child.id.startsWith('parent_fork_'));
  assert.equal(child.account.balance, 40);   // floor(100 * 0.4)
  assert.equal(bot.account.balance, 60);     // solde parent restant
  assert.equal(pool.treasuryBalance, 500);   // trésorerie non touchée (deductFromTreasury:false)
  assert.equal(totalCapital(pool), 600);
});

test('fork manuel : expectancy non positive → refusé (check défensif)', async t => {
  const tmp = makeTempEnv('expectancy');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  const pool = makePool(tmp.env);

  // Avec la convention PF (PF > 1.2 ⇒ total net > 0), ce check est normalement injoignable :
  // il est défensif dans forkBot. On le teste par incohérence de données contrôlée
  // (historique PF = 14 mais metrics.totalProfit forcé à 0 → expectancy = 0).
  const bot = makeBot(pool, 'parent', { fp: { enabled: false } });
  setTrades(bot, QUALIFIED_NETS);
  bot.account.metrics.totalProfit = 0;
  bot.account.maxDrawdownPercent = 5;

  const res = await pool.forkBot('parent', 0.4);
  assert.equal(res.ok, false);
  assert.match(res.error, /expectancy non positive/);
});

test('fork manuel : drawdown = seuil (15 %) accepté, au-delà refusé (> strict)', async t => {
  // Cas accepté — DD exactement au seuil (comparaison stricte >).
  const tmpOk = makeTempEnv('dd-border-ok');
  const tmpKo = makeTempEnv('dd-border-ko');
  t.after(() => {
    fs.rmSync(tmpOk.dir, { recursive: true, force: true });
    fs.rmSync(tmpKo.dir, { recursive: true, force: true });
  });

  const poolOk = makePool(tmpOk.env);
  const botOk = qualifyParent(poolOk, 'parent', { enabled: false });
  botOk.account.maxDrawdownPercent = 15;
  const resOk = await poolOk.forkBot('parent', 0.4);
  assert.equal(resOk.ok, true, `DD=15 devrait passer : ${resOk.error || ''}`);

  // Cas refusé — DD au-delà du seuil.
  const poolKo = makePool(tmpKo.env);
  const botKo = qualifyParent(poolKo, 'parent', { enabled: false });
  botKo.account.maxDrawdownPercent = 15.1;
  const resKo = await poolKo.forkBot('parent', 0.4);
  assert.equal(resKo.ok, false);
  assert.match(resKo.error, /drawdown trop élevé \(15\.1% > 15%\)/);
});

test('fork manuel : capital enfant < minBotBalance → refusé', async t => {
  const tmp = makeTempEnv('child-budget');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  const pool = makePool(tmp.env);

  // budget 70 × ratio 0.4 → alloc = floor(28) = 28 < minBotBalance (30).
  const bot = qualifyParent(pool, 'parent', { enabled: false }, 70);
  const res = await pool.forkBot('parent', 0.4);
  assert.equal(res.ok, false);
  assert.match(res.error, /budget fork insuffisant \(child=28, restant=42, min=30\)/);
  assert.equal(bot.account.balance, 70);   // non débité
});

test('fork manuel : solde parent restant < minBotBalance → refusé', async t => {
  const tmp = makeTempEnv('parent-budget');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  const pool = makePool(tmp.env);

  // budget 100 × ratio 0.95 → alloc 95 ≥ 30 mais restant 5 < minBotBalance (30).
  const bot = qualifyParent(pool, 'parent', { enabled: false }, 100);
  const res = await pool.forkBot('parent', 0.95);
  assert.equal(res.ok, false);
  assert.match(res.error, /budget fork insuffisant \(child=95, restant=5, min=30\)/);
  assert.equal(bot.account.balance, 100);   // non débité
});

/* ════════════════════════════════════════════════════════════════════════
   Groupe 2 — Cohérence du capital (invariant totalCapital constant)
   ════════════════════════════════════════════════════════════════════════ */

test('capital : invariant après fork refusé', async t => {
  const tmp = makeTempEnv('cap-rejected');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  const pool = makePool(tmp.env);

  const bot = makeBot(pool, 'parent', { fp: { enabled: false } });
  setTrades(bot, [...Array(10).fill(-2)]);   // trop peu de trades → refusé
  assert.equal(totalCapital(pool), 600);

  const res = await pool.forkBot('parent', 0.4);
  assert.equal(res.ok, false);
  assert.equal(bot.account.balance, 100);
  assert.equal(pool.treasuryBalance, 500);
  assert.equal(totalCapital(pool), 600);
});

test('capital : rollback complet si le démarrage de l’enfant échoue', async t => {
  const tmp = makeTempEnv('cap-startfail');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  const pool = makePool(tmp.env);

  qualifyParent(pool, 'parent', { enabled: false });
  assert.equal(totalCapital(pool), 600);

  // Échec du feed → rollback : enfant retiré de la map, parent restauré.
  pool._startBot = async () => { throw new Error('feed indisponible (test)'); };
  const res = await pool.forkBot('parent', 0.4);
  assert.equal(res.ok, false);
  assert.match(res.error, /aucun feed démarré/);

  const parent = pool.bots.get('parent');
  assert.equal(parent.account.balance, 100);              // solde restauré
  assert.equal(pool.bots.size, 1);                        // enfant retiré de la map
  assert.equal(Object.keys(pool.deadBots).length, 0);     // rollback ≠ mort : pas de record
  assert.equal(totalCapital(pool), 600);                  // ni perte ni duplication
});

test('capital : suppression avec transfert trésorerie conserve le total', async t => {
  const tmp = makeTempEnv('cap-treasury');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  const pool = makePool(tmp.env);

  qualifyParent(pool, 'parent', { enabled: false });   // budget 100
  assert.equal(totalCapital(pool), 600);

  const res = pool.removeBot('parent');                // onDeathTransfer par défaut : 'treasury'
  assert.equal(res.ok, true);
  assert.equal(pool.bots.size, 0);
  assert.equal(pool.treasuryBalance, 600);              // 500 + 100 transférés

  const rec = pool.deadBots['parent'];
  assert.equal(rec.balance, 0);                         // solde déjà en trésorerie → pas de double comptage
  assert.equal(rec.meta.transferredToTreasury, true);
  assert.equal(rec.meta.balanceAtDeath, 100);
  assert.equal(totalCapital(pool), 600);
});

test('capital : suppression avec onDeathTransfer « wallet » conserve le total', async t => {
  const tmp = makeTempEnv('cap-wallet');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  const pool = makePool(tmp.env);

  const bot = qualifyParent(pool, 'parent', { enabled: false });   // budget 100
  bot.config.onDeathTransfer = 'wallet';
  assert.equal(totalCapital(pool), 600);

  pool.removeBot('parent');
  assert.equal(pool.bots.size, 0);
  assert.equal(pool.treasuryBalance, 500);              // trésorerie non touchée

  const rec = pool.deadBots['parent'];
  assert.equal(rec.balance, 100);                       // solde conservé dans le record
  assert.equal(rec.meta.transferredToTreasury, undefined);
  assert.equal(totalCapital(pool), 600);
});

/* ════════════════════════════════════════════════════════════════════════
   Groupe 3 — Fenêtre de crash : chaque snapshot persisté pendant un rollback
   de fork doit être cohérent en capital (fixes « enfant créé avant débit » et
   « rollback sans transfert en trésorerie »).
   ════════════════════════════════════════════════════════════════════════ */

test('crash : chaque snapshot persisté pendant un rollback de fork est cohérent en capital', async t => {
  const tmp = makeTempEnv('crash');
  const cleanups = [tmp];
  t.after(() => { for (const c of cleanups) fs.rmSync(c.dir, { recursive: true, force: true }); });

  const pool = makePool(tmp.env);
  qualifyParent(pool, 'parent', { enabled: false });   // budget 100
  const initialTotal = totalCapital(pool);             // 600

  // Capture chaque état réellement écrit sur disque.
  const snapshots = [];
  const origSave = pool.saveState.bind(pool);
  pool.saveState = () => {
    const ok = origSave();
    if (ok) snapshots.push(JSON.parse(fs.readFileSync(tmp.env.POOL_STATE_FILE, 'utf8')));
    return ok;
  };

  // Échec du démarrage de l'enfant → rollback complet.
  pool._startBot = async () => { throw new Error('feed indisponible (test)'); };
  const res = await pool.forkBot('parent', 0.4);
  assert.equal(res.ok, false);

  // Au moins deux écritures : l'état « parent débité + enfant créé » puis la restauration.
  assert.ok(snapshots.length >= 2, `snapshots attendus ≥ 2, obtenus ${snapshots.length}`);

  // Chaque snapshot est rechargé comme après un crash : le capital total doit être intact.
  for (let i = 0; i < snapshots.length; i++) {
    const tmp2 = makeTempEnv(`crash-${i}`);
    cleanups.push(tmp2);
    fs.writeFileSync(tmp2.env.POOL_STATE_FILE, JSON.stringify(snapshots[i]));
    if (fs.existsSync(tmp.env.WALLETS_FILE)) {
      fs.copyFileSync(tmp.env.WALLETS_FILE, tmp2.env.WALLETS_FILE);
    }
    const pool2 = new BotPool(tmp2.env);   // redémarrage « après crash » sur ce snapshot
    assert.equal(totalCapital(pool2), initialTotal, `snapshot ${i} incohérent en capital`);
  }

  // État final : parent restauré, enfant disparu.
  assert.equal(pool.bots.size, 1);
  assert.equal(pool.bots.get('parent').account.balance, 100);
});

/* ════════════════════════════════════════════════════════════════════════
   Groupe 4 — Reprise loadState d'un état intermédiaire « dead » persisté
   dans la map (crash pendant removeBot ou rollback de fork).
   ════════════════════════════════════════════════════════════════════════ */

test('reprise : un bot « dead » persisté dans la map restitue son capital en trésorerie', async t => {
  const tmp = makeTempEnv('recover-treasury');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const pool = makePool(tmp.env);
  qualifyParent(pool, 'parent', { enabled: false });   // budget 100
  assert.equal(pool.saveState(), true);

  // Simulation d'un crash pendant removeBot : le bot est « dead » mais encore dans la map.
  const raw = JSON.parse(fs.readFileSync(tmp.env.POOL_STATE_FILE, 'utf8'));
  raw.bots['parent'].status = 'dead';
  fs.writeFileSync(tmp.env.POOL_STATE_FILE, JSON.stringify(raw));

  const pool2 = new BotPool(tmp.env);
  assert.equal(pool2.bots.size, 0);                    // bot absent de la map après reprise
  assert.equal(pool2.treasuryBalance, 600);            // 500 + 100 restitués (défaut 'treasury')
  assert.equal(totalCapital(pool2), 600);              // capital conservé
});

test('reprise : variante onDeathTransfer « wallet » → record deadBots', async t => {
  const tmp = makeTempEnv('recover-wallet');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const pool = makePool(tmp.env);
  const bot = qualifyParent(pool, 'parent', { enabled: false });   // budget 100
  bot.config.onDeathTransfer = 'wallet';
  assert.equal(pool.saveState(), true);

  const raw = JSON.parse(fs.readFileSync(tmp.env.POOL_STATE_FILE, 'utf8'));
  raw.bots['parent'].status = 'dead';
  fs.writeFileSync(tmp.env.POOL_STATE_FILE, JSON.stringify(raw));

  const pool2 = new BotPool(tmp.env);
  assert.equal(pool2.bots.size, 0);
  assert.equal(pool2.treasuryBalance, 500);            // trésorerie non touchée

  const rec = pool2.deadBots['parent'];
  assert.ok(rec, 'record deadBots attendu');
  assert.equal(rec.balance, 100);                      // solde conservé dans le record
  assert.equal(rec.meta.recoveredFromCrashState, true);
  assert.equal(totalCapital(pool2), 600);
});

/* ════════════════════════════════════════════════════════════════════════
   Groupe 5 — Mutations : bornes strictes, plafonds de sécurité intouchés,
   lineage documenté, pas d'aliasing parent/enfant.
   ════════════════════════════════════════════════════════════════════════ */

test('mutation : exactement un gène muté, amplitude ≤ 5 % de la plage, bornes respectées', () => {
  const m = mutateConfig(geneConfig(), { rng: lcg(42) });
  assert.equal(m.changes.length, 1, 'exactement un gène muté par fork');
  assertGenesWithinBounds(m, 'seed 42');
  assertAmplitudeAtMost5Percent(m, 'seed 42');
});

test('mutation : gènes aux bornes min/max, 200 seeds → un seul gène, amplitude ≤ 5 %, bornes respectées', () => {
  for (let seed = 0; seed < 200; seed++) {
    const cfg = geneConfig(seed % 2 === 0 ? 'min' : 'max');
    const m = mutateConfig(cfg, { rng: lcg(seed) });
    assert.equal(m.changes.length, 1, `seed ${seed} : exactement un gène muté`);
    assertGenesWithinBounds(m, `seed ${seed}`);
    assertAmplitudeAtMost5Percent(m, `seed ${seed}`);
  }
});

test('fork : mutation appliquée — lineage, gènes différents, plafonds identiques, pas d’aliasing', async t => {
  const tmp = makeTempEnv('mutate-fork');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  const pool = makePool(tmp.env);
  const parent = qualifyParent(pool, 'parent', { enabled: false });

  // Math.random patché (save/restore) : mutateConfig consomme le rng de façon synchrone.
  const realRandom = Math.random;
  Math.random = lcg(7);
  let res;
  try {
    res = await pool.forkBot('parent', 0.4);
  } finally {
    Math.random = realRandom;
  }
  assert.equal(res.ok, true);
  const child = pool.bots.get(res.id);

  // Lineage : parent, génération 1, mutation documentée (schéma unifié + history).
  const lin = child.config.lineage;
  assert.equal(lin.parent, 'parent');
  assert.equal(lin.generation, 1);
  assert.equal(lin.mutated, true);
  assert.ok(typeof lin.param === 'string' && lin.param.length > 0, 'paramètre muté documenté');
  assert.ok(Number.isFinite(lin.from) && Number.isFinite(lin.to), 'valeurs avant/après documentées');
  assert.equal(lin.delta, +(lin.to - lin.from).toFixed(6));
  assert.ok(Array.isArray(lin.history) && lin.history.length === 1, 'history : un événement (création de l’enfant)');
  const entry = lin.history[0];
  for (const k of ['parent', 'generation', 'at', 'param', 'from', 'to', 'delta']) {
    assert.equal(entry[k], lin[k], `history[0].${k} identique au top-level`);
  }

  // EXACTEMENT un gène diffère du parent, et c’est celui documenté dans le lineage.
  const diffs = diffGenePaths(parent.config, child.config);
  assert.deepEqual(diffs, [lin.param], 'un seul gène muté, cohérent avec le lineage');

  // Plafonds de sécurité : jamais mutés. Le budget est l'allocation du fork (par conception).
  for (const k of ['maxDrawdown', 'minBotBalance', 'maxLeverage']) {
    assert.equal(child.config[k], parent.config[k]);
  }
  assert.equal(child.config.budget, 40);

  // FIX aliasing : objets imbriqués égaux en valeur mais références distinctes.
  for (const k of ['pairs', 'evolution', 'forkPolicy', 'deathPolicy']) {
    assert.notEqual(child.config[k], parent.config[k]);
    assert.deepEqual(child.config[k], parent.config[k]);
  }
});

test('fork : évolution désactivée → gènes copiés à l’identique, lien de parenté explicite sans mutation', async t => {
  const tmp = makeTempEnv('no-evolution');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  const pool = makePool(tmp.env);

  const parent = makeBot(pool, 'parent', { fp: { enabled: false }, evolution: { enabled: false } });
  setTrades(parent, QUALIFIED_NETS);
  parent.account.maxDrawdownPercent = 5;

  const res = await pool.forkBot('parent', 0.4);   // Math.random non patché : ne doit pas être consommé
  assert.equal(res.ok, true);
  const child = pool.bots.get(res.id);

  // Lien de parenté explicite persisté même SANS mutation (nécessaire au comptage durée
  // vie des descendants) — mais aucun gène n'est documenté comme muté.
  const lin = child.config.lineage;
  assert.equal(lin.parent, 'parent');
  assert.equal(lin.generation, 1);
  assert.equal(lin.mutated, false);
  for (const k of ['param', 'from', 'to', 'delta']) {
    assert.equal(lin[k], null, `${k} : aucune mutation documentée`);
  }
  assert.deepEqual(lin.history.map(e => e.parent), ['parent']);

  // Gènes copiés à l'identique (évolution désactivée).
  for (const k of Object.keys(GENE_BOUNDS)) {
    if (k === 'weights') continue;
    assert.equal(child.config[k], parent.config[k]);
  }
  assert.deepEqual(child.config.weights, parent.config.weights);
});

/* ════════════════════════════════════════════════════════════════════════
   Groupe 6 — Limite de descendants (maxChildren)
   Plafond DURÉE DE VIE : tous les descendants du parent sont comptés, vivants
   (pool.bots) ET supprimés (deadBots), petits-enfants inclus. Retirer un enfant ne
   libère PAS sa place. Liens de parenté persistés explicitement (+ convention d'ids).
   ════════════════════════════════════════════════════════════════════════ */

test('descendants : plafond maxChildren=2 respecté (3e fork refusé)', async t => {
  const tmp = makeTempEnv('maxchildren');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  const pool = makePool(tmp.env);

  // budget 250 : le capital ne bloque jamais avant la limite (alloc 100/60/36).
  const parent = qualifyParent(pool, 'parent', { enabled: true, maxChildren: 2 }, 250);

  const r1 = await pool.forkBot('parent', 0.4);   // alloc floor(250*.4)=100 → parent 150
  assert.equal(r1.ok, true);
  await sleep(5);
  const r2 = await pool.forkBot('parent', 0.4);   // alloc floor(150*.4)=60 → parent 90
  assert.equal(r2.ok, true);
  await sleep(5);
  const r3 = await pool.forkBot('parent', 0.4);   // descendance 2/2 → refusé AVANT le check capital
  assert.equal(r3.ok, false);
  assert.match(r3.error, /descendance maximale atteinte \(2\/2\)/);

  assert.equal(pool.bots.size, 3);
  assert.equal(parent.account.balance, 90);        // non débité par la tentative refusée
});

test('descendants : les petits-enfants comptent dans la limite du grand-parent', async t => {
  const tmp = makeTempEnv('grandchildren');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  const pool = makePool(tmp.env);

  // maxChildren=1 : l'enfant hérite du plafond ; le préfixe chaîné compte les petits-enfants.
  const parent = qualifyParent(pool, 'parent', { enabled: true, maxChildren: 1 }, 250);

  const r1 = await pool.forkBot('parent', 0.4);   // child balance floor(250*.4)=100
  assert.equal(r1.ok, true);
  await sleep(5);

  // L'enfant est qualifié et forke à son tour (plafond hérité : maxChildren=1).
  const child = pool.bots.get(r1.id);
  setTrades(child, QUALIFIED_NETS);
  child.account.maxDrawdownPercent = 5;
  const r2 = await pool.forkBot(r1.id, 0.4);      // grandchild balance floor(100*.4)=40
  assert.equal(r2.ok, true);

  // Le grand-parent voit maintenant 2 descendants (enfant + petit-enfant) ≥ maxChildren=1.
  await sleep(5);
  const r3 = await pool.forkBot('parent', 0.4);
  assert.equal(r3.ok, false);
  assert.match(r3.error, /descendance maximale atteinte \(2\/1\)/);
});

test('descendants : les bots supprimés comptent toujours dans la limite (durée de vie)', async t => {
  // Plafond durée de vie : un descendant retiré (removeBot) ne libère PAS sa place.
  // Le lien de parenté est persisté dans le record deadBots → le comptage survit au
  // retrait et au redémarrage (voir groupe 8).
  const tmp = makeTempEnv('dead-descendants');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  const pool = makePool(tmp.env);

  const parent = qualifyParent(pool, 'parent', { enabled: true, maxChildren: 2 }, 250);

  const r1 = await pool.forkBot('parent', 0.4);   // alloc floor(250*.4)=100 → parent 150
  assert.equal(r1.ok, true);
  await sleep(5);
  const r2 = await pool.forkBot('parent', 0.4);   // descendance 1/2, alloc floor(150*.4)=60 → parent 90
  assert.equal(r2.ok, true);
  await sleep(5);

  pool.removeBot(r1.id);                           // descendant retiré (transfert trésorerie) — place NON libérée
  await sleep(5);

  const r3 = await pool.forkBot('parent', 0.4);   // descendance totale = 2/2 (r2 vivant + r1 supprimé) → refusé
  assert.equal(r3.ok, false);
  assert.match(r3.error, /descendance maximale atteinte \(2\/2\)/);

  // Lien de parenté persisté sur le record du bot supprimé.
  assert.equal(pool.deadBots[r1.id].parent, 'parent');
});

/* ════════════════════════════════════════════════════════════════════════
   Groupe 7 — Auto-suppression (manageOnce → shouldDie)
   Ordre des checks : faillite (equity ≤ 1e-6) → trades (< minTradesBeforeDie)
   → PF (< strict) → expectancy (< -1 strict) → DD (> strict).
   ════════════════════════════════════════════════════════════════════════ */

test('auto-suppression : bot avec moins de minTradesBeforeDie trades conservé', async t => {
  const tmp = makeTempEnv('die-trades');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  const pool = makePool(tmp.env);

  // 10 trades perdants : PF inexistant (aucun gain) mais pas assez d'historique → conservé.
  const bot = makeBot(pool, 'loser', { fp: { enabled: false } });   // deathPolicy par défaut : enabled
  setTrades(bot, [...Array(10).fill(-2)]);
  bot.account.maxDrawdownPercent = 5;

  await pool.manageOnce();
  assert.ok(pool.bots.has('loser'), 'bot à court d’historique ne doit pas être supprimé');
  assert.equal(pool.bots.get('loser').account.balance, 100);
});

test('auto-suppression : faillite (solde 0) supprimée même sans historique — choix A confirmé', async t => {
  // shouldDie() teste la faillite AVANT le seuil de trades : un bot insolvable est retiré
  // quel que soit son historique. C'est l'exception documentée au principe « pas assez de
  // trades → pas de suppression » (choix A du rapport d'audit — comportement actuel conservé).
  const tmp = makeTempEnv('die-bankrupt');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  const pool = makePool(tmp.env);

  const bot = makeBot(pool, 'bankrupt', { fp: { enabled: false } });
  bot.account.balance = 0;   // faillite simulée (aucune position), 0 trade

  await pool.manageOnce();
  assert.ok(!pool.bots.has('bankrupt'), 'bot failli doit être supprimé');
  const rec = pool.deadBots['bankrupt'];
  assert.equal(rec.meta.transferredToTreasury, true);
  assert.equal(pool.treasuryBalance, 500);   // solde 0 transféré — trésorerie inchangée
});

test('auto-suppression : PF = 0.9 exactement → conservé (< strict)', async t => {
  const tmp = makeTempEnv('die-pf-border');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  const pool = makePool(tmp.env);

  // 27 gains (+1) / 30 pertes (-1) → PF = 27/30 = 0.9 (même double que le littéral).
  const bot = makeBot(pool, 'border', { fp: { enabled: false } });
  setTrades(bot, [...Array(27).fill(1), ...Array(30).fill(-1)]);   // expectancy ≈ -0.05 > -1
  bot.account.maxDrawdownPercent = 5;

  await pool.manageOnce();
  assert.ok(pool.bots.has('border'), 'PF exactement au seuil doit être conservé');
});

test('auto-suppression : PF < 0.9 → supprimé', async t => {
  const tmp = makeTempEnv('die-pf-bad');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  const pool = makePool(tmp.env);

  // 26 gains (+1) / 30 pertes (-1) → PF ≈ 0.867 < 0.9.
  const bot = makeBot(pool, 'bad', { fp: { enabled: false } });
  setTrades(bot, [...Array(26).fill(1), ...Array(30).fill(-1)]);
  bot.account.maxDrawdownPercent = 5;

  await pool.manageOnce();
  assert.ok(!pool.bots.has('bad'), 'bot sous le seuil PF doit être supprimé');
  assert.equal(pool.treasuryBalance, 600);   // solde 100 transféré en trésorerie
  assert.equal(totalCapital(pool), 600);
});

test('auto-suppression : expectancy = -1 exactement → conservée (< -1 strict)', async t => {
  const tmp = makeTempEnv('die-exp-border');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  const pool = makePool(tmp.env);

  // Historique PF = 14 (check PF passé) mais totalProfit forcé à -40 sur 40 trades
  // → expectancy = -1 exactement : incohérence de données contrôlée pour isoler le check.
  const bot = makeBot(pool, 'exp-border', { fp: { enabled: false } });
  setTrades(bot, QUALIFIED_NETS);
  bot.account.metrics.totalProfit = -40;
  bot.account.maxDrawdownPercent = 5;

  await pool.manageOnce();
  assert.ok(pool.bots.has('exp-border'), 'expectancy exactement à -1 doit être conservée');
});

test('auto-suppression : expectancy < -1 → supprimée', async t => {
  const tmp = makeTempEnv('die-exp-bad');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  const pool = makePool(tmp.env);

  // totalProfit forcé à -41 sur 40 trades → expectancy = -1.025 < -1.
  const bot = makeBot(pool, 'exp-bad', { fp: { enabled: false } });
  setTrades(bot, QUALIFIED_NETS);
  bot.account.metrics.totalProfit = -41;
  bot.account.maxDrawdownPercent = 5;

  await pool.manageOnce();
  assert.ok(!pool.bots.has('exp-bad'), 'expectancy sous -1 doit être supprimée');
  assert.equal(pool.treasuryBalance, 600);   // solde 100 transféré en trésorerie
});

test('auto-suppression : drawdown = seuil (25 %) conservé, au-delà supprimé (> strict)', async t => {
  const tmpOk = makeTempEnv('die-dd-border');
  const tmpKo = makeTempEnv('die-dd-bad');
  t.after(() => {
    fs.rmSync(tmpOk.dir, { recursive: true, force: true });
    fs.rmSync(tmpKo.dir, { recursive: true, force: true });
  });

  // Cas conservé — DD exactement au seuil.
  const poolOk = makePool(tmpOk.env);
  const botOk = makeBot(poolOk, 'dd-border', { fp: { enabled: false } });
  setTrades(botOk, QUALIFIED_NETS);
  botOk.account.maxDrawdownPercent = 25;
  await poolOk.manageOnce();
  assert.ok(poolOk.bots.has('dd-border'), 'DD exactement au seuil doit être conservé');

  // Cas supprimé — DD au-delà du seuil.
  const poolKo = makePool(tmpKo.env);
  const botKo = makeBot(poolKo, 'dd-bad', { fp: { enabled: false } });
  setTrades(botKo, QUALIFIED_NETS);
  botKo.account.maxDrawdownPercent = 26;
  await poolKo.manageOnce();
  assert.ok(!poolKo.bots.has('dd-bad'), 'DD au-delà du seuil doit être supprimé');
  assert.equal(poolKo.treasuryBalance, 600);   // solde 100 transféré en trésorerie
});

/* ════════════════════════════════════════════════════════════════════════
   Groupe 8 — Redémarrage depuis l'état sauvegardé (persistance complète)
   ════════════════════════════════════════════════════════════════════════ */

test('redémarrage : état complet restauré (bots, soldes exacts, trésorerie, deadBots, autoForkEnabled)', async t => {
  const tmp = makeTempEnv('restart');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const pool = makePool(tmp.env);
  qualifyParent(pool, 'parent', { enabled: false });   // budget 100
  const forkRes = await pool.forkBot('parent', 0.4);   // parent 60 / child 40
  assert.equal(forkRes.ok, true);
  const third = makeBot(pool, 'third', { fp: { enabled: false }, budget: 50 });
  setTrades(third, QUALIFIED_NETS);
  pool.removeBot('third');                             // trésorerie += 50 → 550
  assert.equal(pool.setAutoForkEnabled(false), true);

  const memTotal = totalCapital(pool);                 // 550 + 60 + 40 = 650
  assert.equal(memTotal, 650);

  // Redémarrage : nouvel instance sur le même état persisté.
  const pool2 = new BotPool(tmp.env);
  assert.equal(pool2.bots.size, 2);
  assert.equal(pool2.treasuryBalance, 550);
  assert.equal(pool2.autoForkEnabled, false);

  const parent2 = pool2.bots.get('parent');
  assert.ok(parent2, 'parent restauré');
  assert.equal(parent2.account.balance, 60);
  const childId = [...pool2.bots.keys()].find(k => k.startsWith('parent_fork_'));
  assert.ok(childId, 'enfant restauré');
  assert.equal(pool2.bots.get(childId).account.balance, 40);

  const rec = pool2.deadBots['third'];
  assert.ok(rec, 'record deadBot restauré');
  assert.equal(rec.balance, 0);                        // transféré en trésorerie
  assert.equal(rec.meta.transferredToTreasury, true);
  assert.equal(rec.meta.balanceAtDeath, 50);
  assert.equal(rec.parent, null);                      // bot racine : aucun parent persisté
  assert.equal(totalCapital(pool2), memTotal);         // total mémoire === total avant redémarrage
});

test('redémarrage : un descendant supprimé compte toujours dans le plafond après redémarrage', async t => {
  const tmp = makeTempEnv('restart-dead-cap');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const pool = makePool(tmp.env);
  const parent = qualifyParent(pool, 'parent', { enabled: true, maxChildren: 1 }, 250);

  const r1 = await pool.forkBot('parent', 0.4);   // alloc floor(250*.4)=100 → parent 150
  assert.equal(r1.ok, true);
  pool.removeBot(r1.id);                           // lien de parenté persisté dans deadBots
  assert.equal(pool.deadBots[r1.id].parent, 'parent');

  const r2 = await pool.forkBot('parent', 0.4);   // descendance totale 1/1 (r1 supprimé) → refusé
  assert.equal(r2.ok, false);
  assert.match(r2.error, /descendance maximale atteinte \(1\/1\)/);

  // Redémarrage : le comptage durée de vie est reconstruit depuis l'état persisté.
  const pool2 = new BotPool(tmp.env);
  assert.equal(pool2.countDescendants('parent'), 1);
  const r3 = await pool2.forkBot('parent', 0.4);   // toujours refusé après redémarrage
  assert.equal(r3.ok, false);
  assert.match(r3.error, /descendance maximale atteinte \(1\/1\)/);
});

test('redémarrage : total disque === total mémoire', async t => {
  const tmp = makeTempEnv('restart-disk');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const pool = makePool(tmp.env);
  qualifyParent(pool, 'parent', { enabled: false });   // budget 100
  await pool.forkBot('parent', 0.4);                   // parent 60 / child 40
  assert.equal(pool.saveState(), true);

  // Total calculé directement depuis le fichier persisté (données entières → exact).
  const raw = JSON.parse(fs.readFileSync(tmp.env.POOL_STATE_FILE, 'utf8'));
  let diskTotal = raw.treasuryBalance;
  for (const b of Object.values(raw.bots)) diskTotal += b.account.balance;
  for (const d of Object.values(raw.deadBots || {})) diskTotal += d.balance;

  assert.equal(diskTotal, totalCapital(pool), 'le capital persisté doit égaler le capital mémoire');
});
