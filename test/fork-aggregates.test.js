'use strict';

/*
 * Suivi post-fork au-delà du plafond de 500 trades (bot.js) — tests
 * =====================================================================
 * L'historique détaillé des trades clôturés est plafonné aux 500 dernières
 * entrées (closedTrades). Pour un bot de longue durée, les résultats « depuis
 * le fork » calculés sur ce détail seul seraient incomplets. Ces tests
 * vérifient le mécanisme d'agrégats persistants et bornés
 * (account.metrics.forkAggregates) qui maintient au-delà du plafond :
 * PnL net, nombre de trades, gains/pertes, expectancy, profit factor et
 * drawdown réalisé — sur les trades admissibles depuis le fork selon la date
 * d'ouverture ET la date de clôture (fenêtre stricte).
 *
 *   A. Plus de 500 trades RÉELS (API openPosition/closePosition) pour le
 *      parent ET l'enfant :
 *        - statistiques exactes AVANT redémarrage — identiques à une
 *          recomputation complète sur tous les trades capturés ;
 *        - APRÈS redémarrage (nouveau BotPool sur le même fichier d'état) :
 *          pas de double comptage, agrégats inchangés, stats toujours exactes ;
 *        - saveState() répété + rechargement : idempotent ;
 *        - l'historique détaillé ne dépasse JAMAIS 500 entrées.
 *   B. État pré-migration (aucun agrégat persisté) :
 *        - loadState() amorce des agrégats partial=true à partir du détail
 *          restant — honnêteté : les statistiques démarrent à la migration,
 *          pas au fork (les trades évincés avant ne sont PAS reconstruits) ;
 *        - computeMutationResults() signale explicitement « statistiques
 *          partielles » pour chaque fenêtre concernée ;
 *        - un trade réel ultérieur prolonge l'agrégat de façon incrémentale,
 *          sans double comptage.
 *
 * Isolation : répertoire temporaire dédié par test (POOL_STATE_FILE /
 * WALLETS_FILE) — data/pool_state.json et data/wallets.json ne sont JAMAIS
 * touchés. Mode paper forcé via l'env explicite des tests (.env ignoré).
 * _startBot stubbé (aucun feed réel, aucun réseau). Les trades sont pilotés
 * par la vraie API openPosition()/closePosition() → chaque ouverture/clôture
 * passe par saveState(), comme en production.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs   = require('node:fs');
const os   = require('node:os');
const path = require('node:path');

function makeTempEnv(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cryptomelio-forkagg-${tag}-`));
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

const { BotPool, normalizeLineage, computeMutationResults, windowTradeStats } = require('../bot.js');

function makePool(env) {
  const pool = new BotPool(env);
  pool._startBot = async () => true;   // pas de feed réel dans les tests
  return pool;
}

// Au-dessus du plafond de 500 → garantit l'éviction du détail.
const TRADES_PER_BOT = 520;

/* Pilote n trades réels (ouverture + clôture) sur un bot via l'API publique et
 * capture chaque record clôturé — la valeur EXACTE persistée dans closedTrades
 * et accumulée dans les agrégats. Motif déterministe : 2 gains (+2) / 1 perte
 * (-2) → dérive positive, le solde ne s'approche jamais de zéro (aucun trade
 * n'échoue par manque de marge). */
function driveTrades(bot, n) {
  const captured = [];
  for (let i = 1; i <= n; i++) {
    const off = i % 3 === 2 ? -2 : +2;
    const o = bot.account.openPosition('BTCUSDT', 'BUY', 100, { atr: 0 }, {});
    assert.ok(o.ok, `trade ${i} : ouverture échouée — ${o.reason}`);
    const c = bot.account.closePosition('BTCUSDT', 100 + off, 'test');
    assert.ok(c.ok, `trade ${i} : clôture échouée — ${c.reason}`);
    captured.push({ ...bot.account.metrics.closedTrades[bot.account.metrics.closedTrades.length - 1] });
  }
  return captured;
}

function aggFor(account, forkAt) {
  const list = account.metrics.forkAggregates || [];
  return list.find(a => Number(a.forkAt) === Number(forkAt)) || null;
}

test('A — plus de 500 trades (parent + enfant) : stats exactes avant/après redémarrage, détail plafonné à 500', async (t) => {
  const env = makeTempEnv('live');
  t.after(() => fs.rmSync(env.dir, { recursive: true, force: true }));
  const pool = makePool(env.env);

  // Parent (budget 500) + fork forcé sans mutation → enfant au budget floor(500*0.4)=200.
  const parent = pool.createBot('parent', 'parent', { budget: 500, pairs: ['BTCUSDT'], timeframe: '1h' }, { deductFromTreasury: false });
  assert.equal(parent.account.balance, 500);
  const fork = await pool.forkBot('parent', 0.4, { force: true, mutate: false });
  assert.ok(fork.ok, `fork échoué — ${fork.error}`);
  const childId = fork.id;
  const child = pool.bots.get(childId);
  assert.equal(child.account.balance, 200);

  // Début de fenêtre (lineage de l'enfant) + soldes initiaux pour le drawdown en %.
  const lin = normalizeLineage(child.config.lineage);
  const entry = lin.history[lin.history.length - 1];
  const since = Number(entry.at);
  assert.ok(since > 0, 'horodatage du fork attendu');

  // Les deux comptes ont un agrégat enregistré au fork (partial=false) — borné :
  // une entrée par fenêtre de participation.
  for (const bot of [parent, child]) {
    const agg = aggFor(bot.account, since);
    assert.ok(agg, 'agrégat enregistré au moment du fork');
    assert.equal(agg.partial, false);
    assert.equal(agg.trades, 0);
  }

  // Plus de 500 trades réels chacun (chaque clôture → saveState()).
  const capturedParent = driveTrades(parent, TRADES_PER_BOT);
  const capturedChild = driveTrades(child, TRADES_PER_BOT);
  assert.equal(capturedParent.length, TRADES_PER_BOT);
  assert.equal(capturedChild.length, TRADES_PER_BOT);

  // Historique détaillé plafonné à 500 malgré 520 clôtures.
  assert.equal(parent.account.metrics.closedTrades.length, 500);
  assert.equal(child.account.metrics.closedTrades.length, 500);

  // Vérité terrain : recomputation complète sur TOUS les trades capturés.
  const expectedChild = windowTradeStats(capturedChild, since, entry.startBalances.child);
  const expectedParent = windowTradeStats(capturedParent, since, entry.startBalances.parent);

  // AVANT redémarrage : stats exactes — l'agrégat (520 trades) prime sur le détail
  // tronqué à 500. Sans agrégats, le PnL net manquerait les 20 premiers trades.
  let r = computeMutationResults(child, parent);
  assert.equal(r.forkAt, since);
  assert.equal(r.ready, true);
  assert.equal(r.note, null);
  assert.deepEqual(r.child, expectedChild);
  assert.deepEqual(r.parent, expectedParent);

  // Intérieurs de l'agrégat : comptage exact + PnL brut identique à la somme
  // gauche→droite des nets capturés (même ordre d'addition → bit-identique).
  const aggP = aggFor(parent.account, since);
  const aggC = aggFor(child.account, since);
  assert.equal(aggP.trades, TRADES_PER_BOT);
  assert.equal(aggC.trades, TRADES_PER_BOT);
  assert.equal(aggP.netPnl, capturedParent.reduce((s, x) => s + Number(x.net), 0));
  assert.equal(aggC.netPnl, capturedChild.reduce((s, x) => s + Number(x.net), 0));

  // Instantané des agrégats avant redémarrage (aller-retour JSON = ce qui est persisté).
  const snapParent = JSON.parse(JSON.stringify(parent.account.metrics.forkAggregates));
  const snapChild = JSON.parse(JSON.stringify(child.account.metrics.forkAggregates));

  /* ── Redémarrage : nouveau BotPool sur le même fichier d'état ─────────── */
  const pool2 = makePool(env.env);
  pool2.loadState();
  const parent2 = pool2.bots.get('parent');
  const child2 = pool2.bots.get(childId);
  assert.ok(parent2 && child2, 'bots restaurés après redémarrage');

  // Pas de double comptage : l'amorçage est un no-op (entrées déjà présentes) →
  // agrégats inchangés au bit près.
  assert.deepEqual(JSON.parse(JSON.stringify(parent2.account.metrics.forkAggregates)), snapParent);
  assert.deepEqual(JSON.parse(JSON.stringify(child2.account.metrics.forkAggregates)), snapChild);
  assert.equal(parent2.account.metrics.closedTrades.length, 500);
  assert.equal(child2.account.metrics.closedTrades.length, 500);

  // Stats toujours exactes après redémarrage.
  r = computeMutationResults(child2, parent2);
  assert.equal(r.forkAt, since);
  assert.equal(r.ready, true);
  assert.equal(r.note, null);
  assert.deepEqual(r.child, expectedChild);
  assert.deepEqual(r.parent, expectedParent);

  /* ── Idempotence : saveState() répété + rechargement → rien ne change ──── */
  pool2.saveState();
  pool2.saveState();
  const pool3 = makePool(env.env);
  pool3.loadState();
  r = computeMutationResults(pool3.bots.get(childId), pool3.bots.get('parent'));
  assert.equal(r.note, null);
  assert.deepEqual(r.child, expectedChild);
  assert.deepEqual(r.parent, expectedParent);
  assert.deepEqual(JSON.parse(JSON.stringify(pool3.bots.get(childId).account.metrics.forkAggregates)), snapChild);
});

test('B — état pré-migration : amorçage partiel honnête + poursuite incrémentale sans double comptage', async (t) => {
  const env = makeTempEnv('migration');
  t.after(() => fs.rmSync(env.dir, { recursive: true, force: true }));
  const pool = makePool(env.env);

  // Parent + enfant réels via l'API (agrégats enregistrés au fork).
  const parent = pool.createBot('parent', 'parent', { budget: 500, pairs: ['BTCUSDT'], timeframe: '1h' }, { deductFromTreasury: false });
  assert.ok(parent);
  const fork = await pool.forkBot('parent', 0.4, { force: true, mutate: false });
  assert.ok(fork.ok, `fork échoué — ${fork.error}`);
  const childId = fork.id;
  const lin = normalizeLineage(pool.bots.get(childId).config.lineage);
  const entry = lin.history[lin.history.length - 1];
  const since = Number(entry.at);

  // Simule un ancien état : 500 trades synthétiques post-fork dans le détail de
  // chaque compte, et AUCUN agrégat persisté (clé supprimée) — comme si les bots
  // tournaient avant l'arrivée de cette fonctionnalité. Motif déterministe :
  // 334 gains (+1) / 166 pertes (-1) → net +168.
  const N = 500;
  const nets = [...Array(N)].map((_, i) => (i % 3 === 2 ? -1 : +1));
  const synthetic = nets.map((net, i) => ({ openedAt: since + i * 1000, t: since + (i + 1) * 1000, symbol: 'BTCUSDT', direction: 'BUY', net, reason: 'synth' }));
  const raw = JSON.parse(fs.readFileSync(env.env.POOL_STATE_FILE, 'utf8'));
  for (const id of Object.keys(raw.bots)) {
    const m = raw.bots[id].account.metrics;
    m.closedTrades = synthetic.map(x => ({ ...x }));
    delete m.forkAggregates;
  }
  fs.writeFileSync(env.env.POOL_STATE_FILE, JSON.stringify(raw));

  // Redémarrage : loadState() doit amorcer des agrégats partial=true à partir du
  // détail restant (pas de reconstruction des trades évincés avant la migration).
  const pool2 = makePool(env.env);
  pool2.loadState();
  const parent2 = pool2.bots.get('parent');
  const child2 = pool2.bots.get(childId);

  for (const bot of [parent2, child2]) {
    const agg = aggFor(bot.account, since);
    assert.ok(agg, 'agrégat amorcé à la migration');
    assert.equal(agg.partial, true);
    assert.equal(agg.trades, N);
    assert.equal(agg.netPnl, nets.reduce((s, n) => s + n, 0));   // +168
  }

  const expectedChild = windowTradeStats(synthetic, since, entry.startBalances.child);
  const expectedParent = windowTradeStats(synthetic, since, entry.startBalances.parent);

  let r = computeMutationResults(child2, parent2);
  assert.equal(r.ready, true);
  assert.deepEqual(r.child, expectedChild);
  assert.deepEqual(r.parent, expectedParent);
  // Signalement explicite : les deux fenêtres sont partielles (démarrées à la
  // migration, pas au fork).
  const PARTIAL_NOTE = 'statistiques partielles — agrégats démarrés à la migration, pas au fork';
  assert.ok(r.note.includes(`enfant : ${PARTIAL_NOTE}`), `note enfant manquante — ${r.note}`);
  assert.ok(r.note.includes(`parent : ${PARTIAL_NOTE}`), `note parent manquante — ${r.note}`);

  // La migration est persistée par le saveState final de loadState().
  const raw2 = JSON.parse(fs.readFileSync(env.env.POOL_STATE_FILE, 'utf8'));
  for (const id of Object.keys(raw2.bots)) {
    assert.equal(raw2.bots[id].account.metrics.forkAggregates.length, 1);
    assert.equal(raw2.bots[id].account.metrics.forkAggregates[0].partial, true);
  }

  // Un trade réel supplémentaire sur l'enfant : l'agrégat se prolonge de façon
  // incrémentale (501 trades), le détail reste plafonné à 500.
  const o = child2.account.openPosition('BTCUSDT', 'BUY', 100, { atr: 0 }, {});
  assert.ok(o.ok, `ouverture échouée — ${o.reason}`);
  const c = child2.account.closePosition('BTCUSDT', 102, 'test');
  assert.ok(c.ok, `clôture échouée — ${c.reason}`);
  const realRecord = { ...child2.account.metrics.closedTrades[child2.account.metrics.closedTrades.length - 1] };
  assert.equal(child2.account.metrics.closedTrades.length, N);   // le plus ancien synthétique est évincé

  r = computeMutationResults(child2, parent2);
  // Agrégat amorcé (500) + trade réel (1) == recomputation complète sur les 501 records.
  assert.deepEqual(r.child, windowTradeStats([...synthetic, realRecord], since, entry.startBalances.child));
  assert.deepEqual(r.parent, expectedParent);                    // aucun nouveau trade côté parent
  assert.equal(aggFor(child2.account, since).trades, N + 1);
  assert.ok(r.note.includes(`enfant : ${PARTIAL_NOTE}`), 'note partielle conservée après poursuite');
});
