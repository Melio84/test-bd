'use strict';
/* Tests ciblés — réglage individuel par défaut des bots en mode live.
 *
 * Incohérence corrigée : BotPool.createBot() activait TOUJOURS le fork
 * automatique individuel (forkPolicy.enabled = true) quand aucun choix
 * explicite n'était fourni, y compris en mode live — alors que la migration
 * au chargement et le défaut global live désactivent l'auto-fork par sécurité.
 * Désormais : création SANS réglage explicite → false en live, true en paper ;
 * un choix explicite (true OU false) est toujours conservé tel quel.
 *
 * Couvre :
 *  - création live sans réglage explicite → individuel false, contrôle global
 *    ON conservé, AUCUN auto-fork implicite malgré un parent qualifié ;
 *  - création paper sans réglage explicite → individuel true (comportement
 *    historique inchangé) ;
 *  - création live avec enabled:true / enabled:false → choix explicite
 *    conservé (et l'explicit true autorise bien l'auto-fork si global ON) ;
 *  - redémarrage live → le réglage créé reste booléen et inchangé.
 *
 * Isolation : chaque moteur de test utilise ses propres fichiers temporaires —
 * data/pool_state.json et data/wallets.json réels ne sont jamais touchés, et
 * .env est ignoré (l'env est passé via l'objet du constructeur BotPool).
 * Aucun appel réseau Kraken : _startBot est stubbé sur CHAQUE pool créé. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs   = require('node:fs');
const os   = require('node:os');
const path = require('node:path');

/* ── Isolation : répertoire + env temporaires dédiés à chaque groupe de tests ── */
function makeTempEnv(tag, mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cryptomelio-livedefault-${tag}-`));
  return {
    dir,
    env: {
      POOL_STATE_FILE: path.join(dir, 'pool_state.json'),
      WALLETS_FILE:    path.join(dir, 'wallets.json'),
      INITIAL_BALANCE: 500,
      EXECUTION_MODE:  mode || 'paper',
    },
  };
}

const { BotPool } = require('../bot.js');

/* Moteur isolé : fichiers temporaires + démarrage des bots simulé (aucun réseau). */
function makePool(env) {
  const pool = new BotPool(env);
  pool._startBot = async () => true;   // évite tout appel Kraken dans les tests
  return pool;
}

/* Parent "qualifié" : ≥30 trades, PF élevé, espérance > 0, drawdown faible. */
function qualifyParent(pool, id = 'parent', fp) {
  const cfg = { budget: 100, pairs: ['BTCUSDT'], timeframe: '1h' };
  if (fp !== undefined) cfg.forkPolicy = fp;   // undefined → SANS réglage explicite
  const bot = pool.createBot(id, 'trend', cfg, { deductFromTreasury: false });
  bot.status = 'active';

  const trades = [];
  for (let i = 0; i < 35; i++) trades.push({ net: 2 });    // gains totaux 70
  for (let i = 0; i < 5; i++)  trades.push({ net: -1 });   // pertes totales 5 → PF = 14 > 1.2
  bot.account.metrics.closedTrades = trades;
  bot.account.metrics.totalProfit = 65;                     // espérance positive
  bot.account.maxDrawdownPercent = 5;                       // ≤ seuil de fork (15 %)
  return bot;
}

function readState(env) {
  return JSON.parse(fs.readFileSync(env.POOL_STATE_FILE, 'utf8'));
}

/* ────────────────────────────────────────────────────────────── */
/*  Live : création sans réglage explicite → individuel false    */
/*                                                                  */
/* Le contrôle global (ON ici — choix explicite de l'opérateur)    */
/* est conservé tel quel, mais le bot créé par défaut ne forke     */
/* PAS : aucun auto-fork implicite en live.                        */
/* ────────────────────────────────────────────────────────────── */
test('live : création sans réglage explicite → individuel false, global ON conservé, aucun auto-fork', async (t) => {
  const tmp = makeTempEnv('no-explicit', 'live');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const pool = makePool(tmp.env);
  assert.equal(pool.executionMode, 'live');
  assert.equal(pool.autoForkEnabled, false);   // défaut live : global OFF

  // Choix explicite de l'opérateur : le contrôle global est ON.
  assert.equal(pool.setAutoForkEnabled(true), true);
  assert.equal(pool.autoForkEnabled, true);

  // Bot créé SANS forkPolicy du tout → réglage individuel désactivé (live).
  const bot = qualifyParent(pool, 'parent', undefined);
  assert.equal(bot.config.forkPolicy.enabled, false);
  assert.ok(bot.shouldFork());   // qualifié : seul le réglage individuel bloque l'auto-fork

  await pool.manageOnce();       // global ON + parent qualifié → mais individuel OFF
  assert.equal(pool.bots.size, 1);                    // AUCUN auto-fork implicite
  assert.equal(bot.status, 'active');                  // le bot continue de tourner

  // Le contrôle global n'a pas bougé (ON conservé) et le réglage créé est persisté
  // (createBot ne sauvegarde pas : on force l'écriture avant de lire le disque).
  assert.equal(pool.saveState(), true);
  const persisted = readState(tmp.env);
  assert.equal(persisted.autoForkEnabled, true);
  assert.equal(typeof persisted.bots.parent.config.forkPolicy.enabled, 'boolean');
  assert.equal(persisted.bots.parent.config.forkPolicy.enabled, false);

  // Le fork manuel reste disponible (comportement inchangé).
  const res = await pool.forkBot('parent');
  assert.equal(res.ok, true);
  assert.equal(pool.bots.size, 2);
});

/* ────────────────────────────────────────────────────────────── */
/*  Paper : création sans réglage explicite → individuel true     */
/*                                                                  */
/* Comportement historique conservé : le défaut paper reste        */
/* activé, y compris si le contrôle global est OFF.                */
/* ────────────────────────────────────────────────────────────── */
test('paper : création sans réglage explicite → individuel true (inchangé)', async (t) => {
  const tmp = makeTempEnv('paper-default');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const pool = makePool(tmp.env);   // EXECUTION_MODE 'paper'
  assert.equal(pool.executionMode, 'paper');
  assert.equal(pool.autoForkEnabled, true);   // défaut global paper : ON

  // Sans forkPolicy du tout → hérite de true.
  const b1 = pool.createBot('b1', 'trend', { budget: 50, pairs: ['BTCUSDT'], timeframe: '1h' }, { deductFromTreasury: false });
  assert.equal(b1.config.forkPolicy.enabled, true);

  // forkPolicy présent mais SANS clé « enabled » → même défaut.
  const b2 = pool.createBot('b2', 'trend', { budget: 50, pairs: ['BTCUSDT'], timeframe: '1h', forkPolicy: { ratio: 0.3 } }, { deductFromTreasury: false });
  assert.equal(b2.config.forkPolicy.enabled, true);
  assert.equal(b2.config.forkPolicy.ratio, 0.3);   // les autres clés sont conservées

  // Arrêt d'urgence global OFF → le bot suivant sans choix explicite reste individuellement ON.
  pool.setAutoForkEnabled(false);
  const b3 = pool.createBot('b3', 'trend', { budget: 50, pairs: ['BTCUSDT'], timeframe: '1h' }, { deductFromTreasury: false });
  assert.equal(b3.config.forkPolicy.enabled, true);

  // Et il forke bien quand le global est réactivé (seuils respectés).
  const parent = qualifyParent(pool, 'parent', undefined);   // individuel ON par défaut paper
  pool.setAutoForkEnabled(true);
  await pool.manageOnce();
  assert.equal(pool.bots.size, 5);   // b1..b3 + parent + enfant du fork
});

/* ────────────────────────────────────────────────────────────── */
/*  Live : choix explicite conservé (true OU false)               */
/*                                                                  */
/* Jamais écrasé par le défaut live — et l'explicit true autorise  */
/* réellement l'auto-fork quand le contrôle global est ON.         */
/* ────────────────────────────────────────────────────────────── */
test('live : choix explicite enabled:true / enabled:false conservés', async (t) => {
  const tmp = makeTempEnv('explicit', 'live');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const pool = makePool(tmp.env);
  assert.equal(pool.executionMode, 'live');
  assert.equal(pool.setAutoForkEnabled(true), true);   // global ON (choix explicite)

  // Choix explicite false → conservé tel quel.
  const bOff = qualifyParent(pool, 'b-off', { enabled: false });
  assert.equal(bOff.config.forkPolicy.enabled, false);

  // Choix explicite true → conservé tel quel (PAS écrasé par le défaut live).
  const bOn = pool.createBot('b-on', 'trend', { budget: 50, pairs: ['BTCUSDT'], timeframe: '1h', forkPolicy: { enabled: true } }, { deductFromTreasury: false });
  assert.equal(bOn.config.forkPolicy.enabled, true);

  // Les autres clés de forkPolicy sont préservées quand « enabled » est absent.
  const bRatio = pool.createBot('b-ratio', 'trend', { budget: 50, pairs: ['BTCUSDT'], timeframe: '1h', forkPolicy: { ratio: 0.25 } }, { deductFromTreasury: false });
  assert.equal(bRatio.config.forkPolicy.enabled, false);   // défaut live appliqué…
  assert.equal(bRatio.config.forkPolicy.ratio, 0.25);      // …sans toucher aux seuils

  await pool.manageOnce();
  assert.equal(pool.bots.size, 3);   // b-off (OFF) et b-ratio (défaut live OFF) ne forke pas ; b-on non qualifié

  // L'explicit true est réellement effectif : parent qualifié + global ON → auto-fork.
  const qualified = qualifyParent(pool, 'qualified', { enabled: true });
  assert.equal(qualified.config.forkPolicy.enabled, true);
  await pool.manageOnce();
  assert.equal(pool.bots.size, 5);   // b-off + b-on + b-ratio + qualified + enfant du fork

  // Persistance : les choix explicites sont écrits tels quels sur disque.
  const persisted = readState(tmp.env);
  assert.equal(persisted.autoForkEnabled, true);
  assert.equal(persisted.bots['b-off'].config.forkPolicy.enabled, false);
  assert.equal(persisted.bots['b-on'].config.forkPolicy.enabled, true);
});

/* ────────────────────────────────────────────────────────────── */
/*  Live : redémarrage → réglage créé booléen et inchangé         */
/*                                                                  */
/* Un réglage créé par createBot() (false par défaut live, ou      */
/* choix explicite) survit au rechargement tel quel — jamais       */
/* réécrit ni converti.                                             */
/* ────────────────────────────────────────────────────────────── */
test('live : redémarrage → le réglage créé reste booléen et inchangé', async (t) => {
  const tmp = makeTempEnv('restart', 'live');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  // Phase 1 : création en live — un bot sans choix explicite + un choix explicite.
  const poolA = makePool(tmp.env);
  assert.equal(poolA.setAutoForkEnabled(true), true);   // global ON persisté
  const implicit = qualifyParent(poolA, 'implicit', undefined);
  const explicitOn = poolA.createBot('explicit-on', 'trend', { budget: 50, pairs: ['BTCUSDT'], timeframe: '1h', forkPolicy: { enabled: true } }, { deductFromTreasury: false });
  assert.equal(implicit.config.forkPolicy.enabled, false);
  assert.equal(explicitOn.config.forkPolicy.enabled, true);
  assert.equal(poolA.saveState(), true);

  // Le disque porte des booléens explicites.
  const raw = readState(tmp.env);
  assert.equal(typeof raw.bots.implicit.config.forkPolicy.enabled, 'boolean');
  assert.equal(raw.bots.implicit.config.forkPolicy.enabled, false);
  assert.equal(typeof raw.bots['explicit-on'].config.forkPolicy.enabled, 'boolean');
  assert.equal(raw.bots['explicit-on'].config.forkPolicy.enabled, true);

  // Phase 2 : « redémarrage » sur le même fichier (mode live).
  const poolB = makePool(tmp.env);
  assert.equal(poolB.executionMode, 'live');
  assert.equal(poolB.autoForkEnabled, true);   // global conservé tel quel

  const reImplicit = poolB.bots.get('implicit');
  const reExplicit = poolB.bots.get('explicit-on');
  assert.ok(reImplicit && reExplicit);
  assert.equal(typeof reImplicit.config.forkPolicy.enabled, 'boolean');
  assert.equal(reImplicit.config.forkPolicy.enabled, false);   // inchangé : toujours désactivé
  assert.equal(typeof reExplicit.config.forkPolicy.enabled, 'boolean');
  assert.equal(reExplicit.config.forkPolicy.enabled, true);    // inchangé : toujours activé

  // Phase 3 : second redémarrage → idempotent (plus rien à migrer).
  const poolC = makePool(tmp.env);
  assert.equal(poolC.autoForkEnabled, true);
  assert.equal(poolC.bots.get('implicit').config.forkPolicy.enabled, false);
  assert.equal(poolC.bots.get('explicit-on').config.forkPolicy.enabled, true);

  // Et le réglage créé bloque toujours l'auto-fork après redémarrage.
  reImplicit.status = 'active';
  await poolB.manageOnce();
  assert.equal(poolB.bots.size, 2);   // aucun fork pour « implicit » (individuel OFF)
});
