'use strict';
/* Tests ciblés — contrôle des forks automatiques : global (arrêt d'urgence)
 * ET individuel par bot (dashboard).
 *
 * Couvre : état par défaut, activation/désactivation globale et individuelle,
 * persistance après redémarrage, maintien du fork manuel, respect des seuils
 * existants (copie identique parent → enfant), course condition (désactivation
 * pendant une vérification en cours), rollback d'un fork échoué, plafond de
 * descendants, migration d'ancien état (défaut historique vs choix explicite
 * persisté) ET robuste face aux valeurs malformées de forkPolicy.enabled
 * (null, chaîne, nombre → défaut sûr du mode + journalisation), défaut du
 * contrôle global en mode live (désactivé par sécurité,
 * choix explicite sauvegardé intouchable), défaut des nouveaux bots
 * (individuellement activés même si le contrôle global est OFF) et
 * authentification admin.
 *
 * Isolation : chaque moteur de test utilise ses propres fichiers temporaires —
 * data/pool_state.json et data/wallets.json réels ne sont jamais touchés.
 * Aucun appel réseau Kraken (démarrage des bots simulé). Modes paper ET live. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs   = require('node:fs');
const os   = require('node:os');
const path = require('node:path');

/* ── Isolation : répertoire + env temporaires dédiés à chaque groupe de tests ── */
function makeTempEnv(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cryptomelio-autofork-${tag}-`));
  return {
    dir,
    env: {
      POOL_STATE_FILE: path.join(dir, 'pool_state.json'),
      WALLETS_FILE:    path.join(dir, 'wallets.json'),
      INITIAL_BALANCE: 500,
      EXECUTION_MODE:  'paper',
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
function qualifyParent(pool, id = 'parent', fp = { enabled: true }) {
  const bot = pool.createBot(id, 'trend', {
    budget: 100, pairs: ['BTCUSDT'], timeframe: '1h',
    forkPolicy: fp,   // explicite : la normalisation défaut à false (opt-in)
  }, { deductFromTreasury: false });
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
/*  Moteur : état par défaut                                      */
/* ────────────────────────────────────────────────────────────── */
test('état par défaut : le fork automatique est activé', (t) => {
  const tmp = makeTempEnv('default');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const pool = makePool(tmp.env);
  assert.equal(pool.autoForkEnabled, true);
  assert.equal(pool.getState().autoForkEnabled, true);   // exposé au dashboard
});

/* ────────────────────────────────────────────────────────────── */
/*  Moteur : respect des seuils existants (aucun assouplissement) */
/* ────────────────────────────────────────────────────────────── */
test('seuils respectés : un bot qualifié se duplique quand le contrôle est actif', async (t) => {
  const tmp = makeTempEnv('fork-ok');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const pool = makePool(tmp.env);
  qualifyParent(pool);
  assert.equal(pool.autoForkEnabled, true);   // par défaut

  await pool.manageOnce();

  assert.equal(pool.bots.size, 2);
  const childId = [...pool.bots.keys()].find(k => k !== 'parent');
  assert.ok(childId.startsWith('parent_fork_'));
  // ratio 0.4 → floor(100 * 0.4) = 40 transférés au child, 60 restants
  assert.equal(pool.bots.get('parent').account.balance, 60);
});

test('seuils respectés : un bot non qualifié ne se duplique pas', async (t) => {
  const tmp = makeTempEnv('fork-no');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const pool = makePool(tmp.env);
  const bot = qualifyParent(pool);
  // < 30 trades (minTradesBeforeFork) → critère non satisfait
  bot.account.metrics.closedTrades = bot.account.metrics.closedTrades.slice(0, 5);
  bot.account.metrics.totalProfit = 1;

  await pool.manageOnce();

  assert.equal(pool.bots.size, 1);            // aucun fork
  assert.equal(bot.status, 'active');         // le bot continue de tourner
});

/* ────────────────────────────────────────────────────────────── */
/*  Moteur : la désactivation bloque uniquement les nouveaux auto-forks */
/* ────────────────────────────────────────────────────────────── */
test('désactivation : aucun nouveau fork automatique, bots existants et fork manuel intacts', async (t) => {
  const tmp = makeTempEnv('disable');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const pool = makePool(tmp.env);
  const parent = qualifyParent(pool);

  assert.equal(pool.setAutoForkEnabled(false), true);   // persisté sur disque
  assert.equal(pool.autoForkEnabled, false);

  await pool.manageOnce();                              // vérification automatique bloquée
  assert.equal(pool.bots.size, 1);
  assert.equal(parent.status, 'active');                // le bot existant continue de fonctionner

  const res = await pool.forkBot('parent');             // fork manuel : toujours disponible
  assert.equal(res.ok, true);
  assert.equal(pool.bots.size, 2);
});

/* ────────────────────────────────────────────────────────────── */
/*  Moteur : course condition — contrôle désactivé pendant la vérification */
/* ────────────────────────────────────────────────────────────── */
test('course en cours : un auto-fork déjà engagé est refusé sans mutation', (t) => {
  const tmp = makeTempEnv('race');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const pool = makePool(tmp.env);
  const parent = qualifyParent(pool);
  pool.setAutoForkEnabled(false);   // ex. bascule du dashboard pendant la vérification

  const res = pool.forkBot('parent', 0.4, { auto: true });
  assert.equal(res.ok, false);
  assert.match(res.error, /contrôle global des forks automatiques désactivé/);
  assert.equal(parent.account.balance, 100);   // aucune mutation du solde parent
  assert.equal(pool.bots.size, 1);             // aucun enfant créé
});

/* ────────────────────────────────────────────────────────────── */
/*  Moteur : échec du démarrage de l'enfant → rollback complet    */
/* ────────────────────────────────────────────────────────────── */
test("échec d'un fork automatique : solde parent restauré, aucun enfant", async (t) => {
  const tmp = makeTempEnv('rollback');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const pool = makePool(tmp.env);
  qualifyParent(pool);
  pool._startBot = async () => { throw new Error('feed indisponible (test)'); };

  const res = await pool.forkBot('parent', 0.4, { auto: true });
  assert.equal(res.ok, false);
  assert.match(res.error, /aucun feed démarré/);
  assert.equal(pool.bots.get('parent').account.balance, 100);   // rollback du solde
  assert.equal(pool.bots.size, 1);                              // enfant supprimé
});

/* ────────────────────────────────────────────────────────────── */
/*  Moteur : plafond de descendants — croissance bornée          */
/* ────────────────────────────────────────────────────────────── */
test("plafond de descendants : le contrôle global n'affaiblit pas la limite", async (t) => {
  const tmp = makeTempEnv('cap');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const pool = makePool(tmp.env);
  qualifyParent(pool, 'parent', { enabled: true, maxChildren: 1 });

  await pool.manageOnce();   // 1er fork : autorisé (0/1)
  assert.equal(pool.bots.size, 2);

  await pool.manageOnce();   // 2e tentative via la boucle automatique : bloquée par le plafond
  assert.equal(pool.bots.size, 2);

  const res = await pool.forkBot('parent', 0.4, { auto: true });   // appel direct : refus explicite
  assert.equal(res.ok, false);
  assert.match(res.error, /descendance maximale atteinte \(1\/1\)/);
});

/* ────────────────────────────────────────────────────────────── */
/*  Moteur : persistance après redémarrage                        */
/* ────────────────────────────────────────────────────────────── */
test('persistance : le réglage survit au redémarrage (false puis true)', (t) => {
  const tmp = makeTempEnv('persist');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const poolA = makePool(tmp.env);
  assert.equal(poolA.autoForkEnabled, true);   // état par défaut

  poolA.setAutoForkEnabled(false);
  assert.equal(readState(tmp.env).autoForkEnabled, false);   // écrit sur disque

  const poolB = new BotPool(tmp.env);          // "redémarrage" sur le même fichier
  assert.equal(poolB.autoForkEnabled, false);

  poolB.setAutoForkEnabled(true);
  const poolC = new BotPool(tmp.env);
  assert.equal(poolC.autoForkEnabled, true);   // aller-retour complet
});

/* ────────────────────────────────────────────────────────────── */
/*  Moteur : échec de persistance → rollback de l'état mémoire    */
/*                                                                  */
/* Simulation déterministe d'un échec d'écriture (sans patcher fs) : */
/* le chemin pool_state.json devient un répertoire EXISTANT et      */
/* NON VIDE. writeJsonAtomic() écrit son tmp dans le répertoire     */
/* parent (OK), puis renameSync(tmp → répertoire non vide) échoue   */
/* sur POSIX (ENOTEMPTY) comme sous Windows (EPERM).                */
/* ────────────────────────────────────────────────────────────── */
test('échec de persistance : état mémoire restauré à la valeur précédente, false retourné', (t) => {
  const tmp = makeTempEnv('persist-fail');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const pool = makePool(tmp.env);
  assert.equal(pool.autoForkEnabled, true);   // valeur précédente connue

  // Rend l'écriture impossible : la cible est un répertoire non vide.
  fs.mkdirSync(tmp.env.POOL_STATE_FILE);
  fs.writeFileSync(path.join(tmp.env.POOL_STATE_FILE, 'blocker'), 'x');

  const ok = pool.setAutoForkEnabled(false);
  assert.equal(ok, false);                    // échec signalé au caller (route API)
  assert.equal(pool.autoForkEnabled, true);   // rollback : mémoire == valeur précédente

  // Pas de fichier temporaire orphelin laissé par l'écriture atomique.
  const leftovers = fs.readdirSync(tmp.dir).filter(f => f.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

/* ────────────────────────────────────────────────────────────── */
/*  Moteur : migration d'un état antérieur à la fonctionnalité    */
/*                                                                  */
/* Deux formes d'ancien état → deux comportements distincts :       */
/*  A) forkPolicy absent (ni clé « enabled ») → défaut historique   */
/*     implicite, non ambigu → le bot est activé par la migration.  */
/*  B) forkPolicy.enabled === false persisté dans le JSON brut →    */
/*     choix volontaire → conservé, JAMAIS réactivé silencieusement */
/*     (le contrôle global reste activé par défaut).                */
/* ────────────────────────────────────────────────────────────── */
test('migration (A) : état sans forkPolicy → défaut historique aligné sur le contrôle activé', (t) => {
  const tmp = makeTempEnv('migrate-absent');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  // État "ancien" : bot persisté sans le champ autoForkEnabled ni de forkPolicy.
  const poolA = makePool(tmp.env);
  qualifyParent(poolA);
  assert.equal(poolA.saveState(), true);

  const raw = readState(tmp.env);
  delete raw.autoForkEnabled;
  for (const b of Object.values(raw.bots)) {
    if (!b.config || typeof b.config !== 'object') continue;
    delete b.config.forkPolicy;   // forme A : aucun choix explicite persisté
  }
  fs.writeFileSync(tmp.env.POOL_STATE_FILE, JSON.stringify(raw));

  const poolB = new BotPool(tmp.env);   // "redémarrage" sur l'ancien état (mode paper)
  assert.equal(poolB.autoForkEnabled, true);                              // contrôle activé par défaut
  assert.equal(poolB.bots.get('parent').config.forkPolicy.enabled, true); // défaut historique → aligné
});

test('migration (B) : forkPolicy.enabled=false persisté → conservé, jamais réactivé', (t) => {
  const tmp = makeTempEnv('migrate-explicit');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  // État "ancien" : bot persisté sans le champ autoForkEnabled mais avec une
  // désactivation explicite (forkPolicy.enabled === false dans le JSON brut).
  const poolA = makePool(tmp.env);
  qualifyParent(poolA);
  assert.equal(poolA.saveState(), true);

  const raw = readState(tmp.env);
  delete raw.autoForkEnabled;
  for (const b of Object.values(raw.bots)) {
    if (!b.config || typeof b.config !== 'object') continue;
    b.config.forkPolicy = { ...(b.config.forkPolicy || {}), enabled: false };   // choix volontaire
  }
  fs.writeFileSync(tmp.env.POOL_STATE_FILE, JSON.stringify(raw));

  const poolB = new BotPool(tmp.env);   // "redémarrage" sur l'ancien état (mode paper)
  assert.equal(poolB.autoForkEnabled, true);                               // contrôle global activé par défaut
  assert.equal(poolB.bots.get('parent').config.forkPolicy.enabled, false); // choix explicite conservé

  // La migration a persisté son résultat : le disque conserve la désactivation.
  const persisted = readState(tmp.env);
  assert.equal(persisted.autoForkEnabled, true);
  assert.equal(persisted.bots.parent.config.forkPolicy.enabled, false);
});

/* ────────────────────────────────────────────────────────────── */
/*  Moteur : migration des réglages INDIVIDUELS — contrôle global présent */
/*                                                                  */
/* Le champ autoForkEnabled existe déjà dans l'état persisté : la   */
/* migration du contrôle GLOBAL ne s'applique plus (sa valeur est    */
/* JAMAIS modifiée), mais la migration INDIVIDUELLE reste active en  */
/* mode paper pour les bots dont le réglage explicite est absent.    */
/* ────────────────────────────────────────────────────────────── */
test('migration individuelle : global présent (true) + réglage individuel absent → bot activé et persisté après redémarrage', (t) => {
  const tmp = makeTempEnv('mig-ind-on');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  // État "intermédiaire" : le champ global existe déjà mais les bots n'ont pas de réglage explicite.
  const poolA = makePool(tmp.env);
  qualifyParent(poolA);
  assert.equal(poolA.saveState(), true);

  const raw = readState(tmp.env);
  for (const b of Object.values(raw.bots)) {
    if (!b.config || typeof b.config !== 'object') continue;
    delete b.config.forkPolicy;   // réglage individuel absent, global présent
  }
  assert.equal(raw.autoForkEnabled, true);
  fs.writeFileSync(tmp.env.POOL_STATE_FILE, JSON.stringify(raw));

  const poolB = new BotPool(tmp.env);   // "redémarrage" (mode paper)
  assert.equal(poolB.autoForkEnabled, true);                                  // global présent → inchangé
  assert.equal(poolB.bots.get('parent').config.forkPolicy.enabled, true);     // absent → activé individuellement

  // Persisté : le disque porte désormais le réglage explicite.
  const persisted = readState(tmp.env);
  assert.equal(persisted.autoForkEnabled, true);
  assert.equal(persisted.bots.parent.config.forkPolicy.enabled, true);

  // Idempotence : un second chargement ne modifie rien (plus de réglage absent à migrer).
  const poolC = new BotPool(tmp.env);
  assert.equal(poolC.autoForkEnabled, true);
  assert.equal(poolC.bots.get('parent').config.forkPolicy.enabled, true);
});

test('migration individuelle : global présent (false) + réglage individuel absent → bot activé individuellement, global toujours OFF, aucun auto-fork', async (t) => {
  const tmp = makeTempEnv('mig-ind-off');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  // État "intermédiaire" : arrêt d'urgence persisté (global false), bots sans réglage explicite.
  const poolA = makePool(tmp.env);
  qualifyParent(poolA);
  assert.equal(poolA.saveState(), true);

  const raw = readState(tmp.env);
  raw.autoForkEnabled = false;   // arrêt d'urgence persisté
  for (const b of Object.values(raw.bots)) {
    if (!b.config || typeof b.config !== 'object') continue;
    delete b.config.forkPolicy;   // réglage individuel absent
  }
  fs.writeFileSync(tmp.env.POOL_STATE_FILE, JSON.stringify(raw));

  const poolB = new BotPool(tmp.env);   // "redémarrage" (mode paper)
  poolB._startBot = async () => true;   // démarrage simulé : aucun appel réseau dans les tests
  assert.equal(poolB.autoForkEnabled, false);                                 // global false → JAMAIS modifié par la migration
  assert.equal(poolB.bots.get('parent').config.forkPolicy.enabled, true);     // absent → activé individuellement

  await poolB.manageOnce();   // global OFF → aucun auto-fork malgré le réglage individuel ON
  assert.equal(poolB.bots.size, 1);

  const persisted = readState(tmp.env);
  assert.equal(persisted.autoForkEnabled, false);                             // global toujours désactivé sur disque
  assert.equal(persisted.bots.parent.config.forkPolicy.enabled, true);        // réglage individuel persisté

  // Levée de l'arrêt d'urgence → le bot (individuellement ON) forke normalement.
  assert.equal(poolB.setAutoForkEnabled(true), true);
  await poolB.manageOnce();
  assert.equal(poolB.bots.size, 2);
});

test('migration individuelle : global présent + réglage individuel explicite false → désactivation conservée après migration et redémarrage', (t) => {
  const tmp = makeTempEnv('mig-ind-explicit-false');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  // État "intermédiaire" : global présent + désactivation explicite persistée dans le JSON brut.
  const poolA = makePool(tmp.env);
  qualifyParent(poolA);
  assert.equal(poolA.saveState(), true);

  const raw = readState(tmp.env);
  for (const b of Object.values(raw.bots)) {
    if (!b.config || typeof b.config !== 'object') continue;
    b.config.forkPolicy = { ...(b.config.forkPolicy || {}), enabled: false };   // choix explicite persisté
  }
  assert.equal(raw.autoForkEnabled, true);   // global présent (true) — reste tel quel
  fs.writeFileSync(tmp.env.POOL_STATE_FILE, JSON.stringify(raw));

  const poolB = new BotPool(tmp.env);   // "redémarrage" : migration individuelle active mais choix explicite conservé
  assert.equal(poolB.autoForkEnabled, true);
  assert.equal(poolB.bots.get('parent').config.forkPolicy.enabled, false);

  const persisted = readState(tmp.env);
  assert.equal(persisted.autoForkEnabled, true);
  assert.equal(persisted.bots.parent.config.forkPolicy.enabled, false);   // jamais réactivé silencieusement

  const poolC = new BotPool(tmp.env);   // second chargement → toujours désactivé
  assert.equal(poolC.autoForkEnabled, true);
  assert.equal(poolC.bots.get('parent').config.forkPolicy.enabled, false);
});

test('migration individuelle : réglage individuel explicite true → inchangé par la migration', (t) => {
  const tmp = makeTempEnv('mig-ind-explicit-true');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  // Deux bots : un choix explicite true et un réglage individuel absent (global présent).
  const poolA = makePool(tmp.env);
  qualifyParent(poolA);   // forkPolicy.enabled explicite true
  poolA.createBot('second', 'trend', { budget: 50, pairs: ['BTCUSDT'], timeframe: '1h' }, { deductFromTreasury: false });
  assert.equal(poolA.saveState(), true);

  const raw = readState(tmp.env);
  delete raw.bots.second.config.forkPolicy;   // second bot : réglage individuel absent (forme "ancienne")
  assert.equal(raw.autoForkEnabled, true);    // global présent
  fs.writeFileSync(tmp.env.POOL_STATE_FILE, JSON.stringify(raw));

  const poolB = new BotPool(tmp.env);   // "redémarrage" (mode paper)
  assert.equal(poolB.autoForkEnabled, true);
  assert.equal(poolB.bots.get('parent').config.forkPolicy.enabled, true);    // explicite → inchangé
  assert.equal(poolB.bots.get('second').config.forkPolicy.enabled, true);    // absent → activé par la migration

  const persisted = readState(tmp.env);
  assert.equal(persisted.bots.parent.config.forkPolicy.enabled, true);
  assert.equal(persisted.bots.second.config.forkPolicy.enabled, true);

  const poolC = new BotPool(tmp.env);   // second chargement → toujours inchangé
  assert.equal(poolC.bots.get('parent').config.forkPolicy.enabled, true);
  assert.equal(poolC.bots.get('second').config.forkPolicy.enabled, true);
});

/* ────────────────────────────────────────────────────────────── */
/*  Moteur : migration robuste face aux valeurs malformées       */
/*                                                                  */
/* Seule une valeur JSON booléenne (true OU false) est un choix    */
/* explicite. Clé « enabled » absente → défaut individuel du mode  */
/* (activé en paper, NON activé en live). Clé présente mais non    */
/* booléenne (null, chaîne, nombre…) → donnée invalide : défaut    */
/* sûr du mode + journalisation (type seul — jamais le contenu de  */
/* la valeur, donc aucun secret exposé). La correction est         */
/* persistée : le chargement suivant est idempotent.               */
/* ────────────────────────────────────────────────────────────── */

/* Construit un état sauvegardé dont forkPolicy.enabled porte la
 * valeur BRUTE fournie (undefined → clé absente, autres clés de
 * forkPolicy conservées). Fichiers temporaires isolés uniquement. */
function seedRawEnabled(tmp, value) {
  const poolA = makePool(tmp.env);
  qualifyParent(poolA);
  assert.equal(poolA.saveState(), true);

  const raw = readState(tmp.env);
  for (const b of Object.values(raw.bots)) {
    if (!b.config || typeof b.config !== 'object') continue;
    if (value === undefined) delete b.config.forkPolicy.enabled;   // clé absente
    else b.config.forkPolicy = { ...(b.config.forkPolicy || {}), enabled: value };
  }
  fs.writeFileSync(tmp.env.POOL_STATE_FILE, JSON.stringify(raw));
}

/* Matrice : valeur brute → résultat attendu par mode. Les booléens sont
 * des choix explicites (conservés) ; tout le reste est corrigé au défaut
 * sûr du mode — jamais activé implicitement en live. */
const MIGRATION_CASES = [
  { label: 'absent',          value: undefined, paper: true,  live: false, invalid: false },
  { label: 'true explicite',  value: true,      paper: true,  live: true,  invalid: false },
  { label: 'false explicite', value: false,     paper: false, live: false, invalid: false },
  { label: 'null',            value: null,      paper: true,  live: false, invalid: true, typeLabel: 'null' },
  { label: 'chaîne "false"',  value: 'false',   paper: true,  live: false, invalid: true, typeLabel: 'string' },
  { label: 'nombre 1',        value: 1,         paper: true,  live: false, invalid: true, typeLabel: 'number' },
];

/* Capture les logs émis pendant la construction (loadState) d'un pool. */
function loadPoolWithLogs(env) {
  const logs = [];
  const origLog = BotPool.prototype.log;
  BotPool.prototype.log = function (level, msg) { logs.push({ level, message: String(msg) }); return origLog.call(this, level, msg); };
  try {
    return { pool: new BotPool(env), logs };
  } finally {
    BotPool.prototype.log = origLog;
  }
}

test('migration robuste (paper) : booléen conservé, absent → activé, malformé → défaut sûr + persisté + idempotent', (t) => {
  for (const c of MIGRATION_CASES) {
    t.test(`enabled=${c.label}`, () => {
      const tmp = makeTempEnv('robust-paper');
      t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

      seedRawEnabled(tmp, c.value);
      const { pool: poolB, logs } = loadPoolWithLogs(tmp.env);   // « redémarrage » (mode paper)

      assert.equal(poolB.bots.get('parent').config.forkPolicy.enabled, c.paper);

      if (c.invalid) {
        // Correction journalisée : type de la valeur seul — jamais son contenu.
        const warns = logs.filter(l => l.level === 'warn' && /forkPolicy\.enabled invalide/.test(l.message));
        assert.equal(warns.length, 1);
        assert.ok(warns[0].message.includes(c.typeLabel), `le log doit mentionner le type « ${c.typeLabel} »`);
      } else {
        assert.equal(logs.filter(l => /forkPolicy\.enabled invalide/.test(l.message)).length, 0);
      }

      // Correction persistée : le disque porte désormais un booléen explicite.
      const persisted = readState(tmp.env);
      assert.equal(typeof persisted.bots.parent.config.forkPolicy.enabled, 'boolean');
      assert.equal(persisted.bots.parent.config.forkPolicy.enabled, c.paper);

      // Second redémarrage : idempotent (plus de valeur à corriger).
      const poolC = new BotPool(tmp.env);
      assert.equal(poolC.bots.get('parent').config.forkPolicy.enabled, c.paper);
    });
  }
});

test('migration robuste (live) : booléen conservé, absent/malformé → désactivé + persisté + idempotent', (t) => {
  for (const c of MIGRATION_CASES) {
    t.test(`enabled=${c.label}`, () => {
      const tmp = makeTempEnv('robust-live');
      t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
      tmp.env.EXECUTION_MODE = 'live';

      seedRawEnabled(tmp, c.value);
      const { pool: poolB, logs } = loadPoolWithLogs(tmp.env);   // « redémarrage » (mode live)

      assert.equal(poolB.bots.get('parent').config.forkPolicy.enabled, c.live);

      if (c.invalid) {
        const warns = logs.filter(l => l.level === 'warn' && /forkPolicy\.enabled invalide/.test(l.message));
        assert.equal(warns.length, 1);
        assert.ok(warns[0].message.includes(c.typeLabel), `le log doit mentionner le type « ${c.typeLabel} »`);
      } else {
        assert.equal(logs.filter(l => /forkPolicy\.enabled invalide/.test(l.message)).length, 0);
      }

      const persisted = readState(tmp.env);
      assert.equal(typeof persisted.bots.parent.config.forkPolicy.enabled, 'boolean');
      assert.equal(persisted.bots.parent.config.forkPolicy.enabled, c.live);

      // Second redémarrage : idempotent.
      const poolC = new BotPool(tmp.env);
      assert.equal(poolC.bots.get('parent').config.forkPolicy.enabled, c.live);
    });
  }
});

test('migration robuste (live) : réglage absent + global explicite ON → aucun auto-fork implicite', async (t) => {
  const tmp = makeTempEnv('robust-live-nofork');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  tmp.env.EXECUTION_MODE = 'live';

  seedRawEnabled(tmp, undefined);   // clé « enabled » absente dans le JSON brut
  const raw = readState(tmp.env);
  raw.autoForkEnabled = true;       // choix explicite de l'opérateur (global ON)
  fs.writeFileSync(tmp.env.POOL_STATE_FILE, JSON.stringify(raw));

  const poolB = makePool(tmp.env);   // « redémarrage » en live (_startBot simulé : aucun réseau)
  assert.equal(poolB.autoForkEnabled, true);                                  // global conservé tel quel
  assert.equal(poolB.bots.get('parent').config.forkPolicy.enabled, false);    // absent → NON activé (live)

  const parent = poolB.bots.get('parent');
  assert.equal(parent.status, 'active');
  assert.ok(parent.shouldFork());   // qualifié : seul le réglage individuel bloque l'auto-fork

  await poolB.manageOnce();         // global ON + parent qualifié mais individuel OFF → aucun fork
  assert.equal(poolB.bots.size, 1);

  const persisted = readState(tmp.env);
  assert.equal(persisted.autoForkEnabled, true);                              // global inchangé sur disque
  assert.equal(persisted.bots.parent.config.forkPolicy.enabled, false);       // correction persistée
});

/* ────────────────────────────────────────────────────────────── */
/*  Moteur : réglage individuel par défaut des nouveaux bots      */
/*                                                                  */
/* Un bot créé SANS choix explicite de forkPolicy.enabled est       */
/* TOUJOURS activé individuellement — même si le contrôle global   */
/* (arrêt d'urgence) est OFF au moment de la création. Il ne forke  */
/* simplement pas tant que le global reste OFF ; son réglage        */
/* individuel n'est jamais modifié par celui-ci. Un choix explicite */
/* (true OU false) est toujours conservé.                           */
/* ────────────────────────────────────────────────────────────── */
test('défaut : un nouveau bot sans choix explicite est individuellement activé, même si le global est OFF', (t) => {
  const tmp = makeTempEnv('inherit');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const pool = makePool(tmp.env);
  assert.equal(pool.autoForkEnabled, true);   // défaut global : activé

  // Sans forkPolicy du tout → hérite de true.
  const b1 = pool.createBot('b1', 'trend', { budget: 50, pairs: ['BTCUSDT'], timeframe: '1h' }, { deductFromTreasury: false });
  assert.equal(b1.config.forkPolicy.enabled, true);

  // Choix explicite false → conservé tel quel.
  const b2 = pool.createBot('b2', 'trend', { budget: 50, pairs: ['BTCUSDT'], timeframe: '1h', forkPolicy: { enabled: false } }, { deductFromTreasury: false });
  assert.equal(b2.config.forkPolicy.enabled, false);

  // Choix explicite true → conservé tel quel.
  const b3 = pool.createBot('b3', 'trend', { budget: 50, pairs: ['BTCUSDT'], timeframe: '1h', forkPolicy: { enabled: true } }, { deductFromTreasury: false });
  assert.equal(b3.config.forkPolicy.enabled, true);

  // Arrêt d'urgence global OFF → le bot suivant sans choix explicite reste
  // individuellement ACTIVÉ (il ne forke juste pas tant que le global est OFF).
  pool.setAutoForkEnabled(false);
  const b4 = pool.createBot('b4', 'trend', { budget: 50, pairs: ['BTCUSDT'], timeframe: '1h' }, { deductFromTreasury: false });
  assert.equal(b4.config.forkPolicy.enabled, true);

  // ...et les choix explicites antérieurs ne sont jamais réécrits.
  assert.equal(pool.bots.get('b2').config.forkPolicy.enabled, false);
  assert.equal(pool.bots.get('b3').config.forkPolicy.enabled, true);
});

/* ────────────────────────────────────────────────────────────── */
/*  Moteur : création pendant l'arrêt d'urgence global            */
/*                                                                  */
/* Un bot créé SANS choix explicite alors que le contrôle global   */
/* est OFF a son réglage individuel activé par défaut. Il ne forke  */
/* pas tant que le global reste OFF ; après réactivation, il forke  */
/* normalement (seuils respectés).                                  */
/* ────────────────────────────────────────────────────────────── */
test('création pendant l\'arrêt d\'urgence : réglage individuel activé par défaut, fork bloqué tant que le global est OFF', async (t) => {
  const tmp = makeTempEnv('created-while-off');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const pool = makePool(tmp.env);
  assert.equal(pool.setAutoForkEnabled(false), true);   // arrêt d'urgence global

  // forkPolicy vide (pas de choix explicite) → défaut individuel appliqué par createBot.
  const parent = qualifyParent(pool, 'parent', {});
  assert.equal(parent.config.forkPolicy.enabled, true);   // réglage individuel activé malgré le global OFF

  await pool.manageOnce();   // global OFF → aucun auto-fork, même si le bot est qualifié et individuellement actif
  assert.equal(pool.bots.size, 1);
  assert.equal(parent.status, 'active');

  // Réactivation du global (arrêt d'urgence levé) : le réglage individuel n'a pas bougé
  // et le bot forke à la prochaine vérification.
  assert.equal(pool.setAutoForkEnabled(true), true);
  assert.equal(parent.config.forkPolicy.enabled, true);   // inchangé par la bascule globale
  await pool.manageOnce();
  assert.equal(pool.bots.size, 2);
});

/* ────────────────────────────────────────────────────────────── */
/*  Moteur : bascule individuelle (méthode pool)                  */
/*                                                                  */
/* Activation/désactivation d'UN bot, persistée. Une désactivation  */
/* survit au redémarrage, à la migration d'un ancien état et aux   */
/* bascules du contrôle global — jamais réactivée silencieusement. */
/* ────────────────────────────────────────────────────────────── */
test('bascule individuelle : persistée, survit au redémarrage / migration / bascule globale', (t) => {
  const tmp = makeTempEnv('individual');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  // 1. Désactivation individuelle → appliquée en mémoire ET persistée sur disque.
  const poolA = makePool(tmp.env);
  qualifyParent(poolA);   // réglage individuel activé (choix explicite)
  assert.deepEqual(poolA.setAutoForkEnabledForBot('parent', false), { ok: true, id: 'parent', enabled: false });
  assert.equal(readState(tmp.env).bots.parent.config.forkPolicy.enabled, false);

  // 2. "Redémarrage" sur un ancien état (sans le champ autoForkEnabled) : la
  //    désactivation explicite persiste — jamais réactivée par la migration.
  const raw = readState(tmp.env);
  delete raw.autoForkEnabled;   // forme d'ancien fichier
  fs.writeFileSync(tmp.env.POOL_STATE_FILE, JSON.stringify(raw));

  const poolB = new BotPool(tmp.env);
  assert.equal(poolB.bots.get('parent').config.forkPolicy.enabled, false);   // migration : choix conservé
  assert.equal(poolB.autoForkEnabled, true);                                 // global activé par défaut

  // 3. Bascule du contrôle global (OFF puis ON) → le réglage individuel reste désactivé.
  poolB.setAutoForkEnabled(false);
  poolB.setAutoForkEnabled(true);
  assert.equal(poolB.bots.get('parent').config.forkPolicy.enabled, false);

  // 4. Réactivation individuelle explicite → persistée et conservée au redémarrage.
  assert.deepEqual(poolB.setAutoForkEnabledForBot('parent', true), { ok: true, id: 'parent', enabled: true });
  const poolC = new BotPool(tmp.env);
  assert.equal(poolC.bots.get('parent').config.forkPolicy.enabled, true);

  // 5. Erreurs : bot inconnu → {ok:false} ; valeur non booléenne → exception.
  assert.deepEqual(poolC.setAutoForkEnabledForBot('inexistant', false), { ok: false, error: 'bot introuvable ou dead' });
  assert.throws(() => poolC.setAutoForkEnabledForBot('parent', 'oui'), /booléen requis/);
});

/* ────────────────────────────────────────────────────────────── */
/*  Moteur : combinaison global × individuel                       */
/*                                                                  */
/* Les deux contrôles sont cumulatifs : l'auto-fork ne se produit   */
/* que si le contrôle global ET le réglage individuel sont actifs.  */
/* ────────────────────────────────────────────────────────────── */
test('combinaison : réglage individuel OFF bloque l\'auto-fork même si le contrôle global est actif', async (t) => {
  const tmp = makeTempEnv('combo');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const pool = makePool(tmp.env);
  assert.equal(pool.autoForkEnabled, true);   // global ON par défaut
  const parent = qualifyParent(pool);         // réglage individuel ON (choix explicite)

  // Individuel OFF + global ON → aucun auto-fork pour ce bot.
  assert.deepEqual(pool.setAutoForkEnabledForBot('parent', false), { ok: true, id: 'parent', enabled: false });
  await pool.manageOnce();
  assert.equal(pool.bots.size, 1);

  // Individuel réactivé + global ON → le bot forke à nouveau.
  assert.deepEqual(pool.setAutoForkEnabledForBot('parent', true), { ok: true, id: 'parent', enabled: true });
  await pool.manageOnce();
  assert.equal(pool.bots.size, 2);

  // Le fork manuel reste disponible (ratio 0.5 : alloc = restant = 30 ≥ minBotBalance).
  const res = await pool.forkBot('parent', 0.5);
  assert.equal(res.ok, true);
  assert.equal(pool.bots.size, 3);
});

/* ────────────────────────────────────────────────────────────── */
/*  Moteur : refus avant le minimum de trades du parent           */
/*                                                                  */
/* Le critère minTradesBeforeFork s'applique à TOUS les forks —    */
/* automatique ET manuel : le fork manuel ne contourne PAS l'éligi-*/
/* bilité du parent.                                               */
/* ────────────────────────────────────────────────────────────── */
test('refus avant minTradesBeforeFork : en automatique ET en manuel', async (t) => {
  const tmp = makeTempEnv('mintrades');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const pool = makePool(tmp.env);
  // Parent "jeune" : seulement 5 trades fermés (< minTradesBeforeFork = 30).
  const parent = qualifyParent(pool);
  parent.account.metrics.closedTrades = parent.account.metrics.closedTrades.slice(0, 5);
  parent.account.metrics.totalProfit = 1;

  // Auto : refusé sur le critère de trades.
  const autoRes = pool.forkBot('parent', 0.4, { auto: true });
  assert.equal(autoRes.ok, false);
  assert.match(autoRes.error, /trades insuffisants \(5 < 30\)/);

  // Manuel : le fork manuel ne contourne PAS les critères d'éligibilité du parent.
  const manualRes = await pool.forkBot('parent');
  assert.equal(manualRes.ok, false);
  assert.match(manualRes.error, /trades insuffisants \(5 < 30\)/);

  assert.equal(pool.bots.size, 1);              // aucun enfant créé
  assert.equal(parent.account.balance, 100);    // solde parent intact
});

/* ────────────────────────────────────────────────────────────── */
/*  Moteur : les seuils du parent sont copiés à l'identique       */
/*                                                                  */
/* Tout fork (auto ou manuel) conserve OBLIGATOIREMENT les règles  */
/* et seuils configurés par le parent — aucun n'est réduit.        */
/* ────────────────────────────────────────────────────────────── */
test('seuils du parent copiés à l\'identique sur l\'enfant (aucun assouplissement)', async (t) => {
  const tmp = makeTempEnv('copy-thresholds');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

  const pool = makePool(tmp.env);
  // Seuils personnalisés (plus stricts que les défauts) + capital minimum personnalisé.
  const fp = { enabled: true, minTradesBeforeFork: 40, minProfitFactor: 1.5, maxDrawdownPercentForFork: 8, maxChildren: 2 };
  const parent = qualifyParent(pool, 'parent', fp);   // 40 trades → qualifié pour ces seuils
  parent.config.minBotBalance = 35;

  await pool.manageOnce();   // auto-fork autorisé (40 ≥ 40, PF 14 > 1.5, dd 5 % ≤ 8 %, 0/2 enfants)
  assert.equal(pool.bots.size, 2);

  const child = [...pool.bots.values()].find(b => b.id !== 'parent');
  const cfp = child.config.forkPolicy;
  // Chaque seuil est copié à l'identique — aucun n'est réduit.
  assert.equal(cfp.minTradesBeforeFork, 40);
  assert.equal(cfp.minProfitFactor, 1.5);
  assert.equal(cfp.maxDrawdownPercentForFork, 8);
  assert.equal(cfp.maxChildren, 2);
  assert.equal(child.config.minBotBalance, 35);
  // Le réglage individuel est aussi copié (parent activé → enfant activé).
  assert.equal(cfp.enabled, true);
});

/* ────────────────────────────────────────────────────────────── */
/*  Serveur : authentification admin sur les routes auto-fork     */
/*                                                                  */
/* Les variables d'environnement sont posées AVANT le require de    */
/* server.js (dotenv ne remplace pas les valeurs existantes).       */
/* POOL_STATE_FILE / WALLETS_FILE pointent vers des fichiers        */
/* temporaires : le moteur réel du serveur n'a jamais accès à data/. */
/* ────────────────────────────────────────────────────────────── */
const srv = makeTempEnv('srv');
process.env.ADMIN_API_KEY   = 'test-admin-key-local-only';
process.env.POOL_STATE_FILE = srv.env.POOL_STATE_FILE;
process.env.WALLETS_FILE    = srv.env.WALLETS_FILE;

const { app, botEngine } = require('../server.js');

test('routes auto-fork : protégées par l\'authentification admin et persistées', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const adminHeaders = { 'x-api-key': process.env.ADMIN_API_KEY, 'content-type': 'application/json' };

  try {
    // Sans clé → 401 (même pour la lecture)
    let res = await fetch(`${base}/api/botpool/auto-fork`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }),
    });
    assert.equal(res.status, 401);

    // Clé valide → état par défaut (activé)
    res = await fetch(`${base}/api/botpool/auto-fork`, { headers: adminHeaders });
    assert.equal(res.status, 200);
    let body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.autoForkEnabled, true);

    // L'état est aussi exposé publiquement via /api/state (affichage dashboard sans clé)
    const st = await (await fetch(`${base}/api/state`)).json();
    assert.equal(st.autoForkEnabled, true);

    // Corps invalide → 400
    res = await fetch(`${base}/api/botpool/auto-fork`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ enabled: 'oui' }) });
    assert.equal(res.status, 400);

    // Désactivation via API → appliquée + persistée sur disque
    try {
      res = await fetch(`${base}/api/botpool/auto-fork`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ enabled: false }) });
      assert.equal(res.status, 200);
      body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.autoForkEnabled, false);
      assert.equal(botEngine.pool.autoForkEnabled, false);

      const persisted = JSON.parse(fs.readFileSync(srv.env.POOL_STATE_FILE, 'utf8'));
      assert.equal(persisted.autoForkEnabled, false);
    } finally {
      botEngine.pool.setAutoForkEnabled(true);   // restaure l'état par défaut
    }
  } finally {
    server.close();
    fs.rmSync(srv.dir, { recursive: true, force: true });
  }
});

/* ────────────────────────────────────────────────────────────── */
/*  Serveur : échec de persistance → le dashboard reçoit l'erreur  */
/*                                                                  */
/* Même simulation qu'en niveau moteur : le fichier d'état du       */
/* moteur réel devient un répertoire non vide → saveState() échoue. */
/* Vérifie que la route répond par une erreur explicite (503) au   */
/* lieu d'un succès, que l'état mémoire est restauré et que les    */
/* lectures dashboard (GET admin + /api/state public) affichent la */
/* valeur précédente — jamais un état « persisté » trompeur.       */
/* ────────────────────────────────────────────────────────────── */
test('routes auto-fork : échec de persistance → erreur explicite, état mémoire restauré', async (t) => {
  const failDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cryptomelio-autofork-srvfail-'));
  // Cible d'écriture impossible : répertoire existant et non vide.
  const badStateFile = path.join(failDir, 'pool_state.json');
  fs.mkdirSync(badStateFile);
  fs.writeFileSync(path.join(badStateFile, 'blocker'), 'x');

  const originalStateFile = botEngine.pool.stateFile;
  let server = null;
  try {
    // État de départ connu : persister la valeur courante sur le fichier réel.
    assert.equal(botEngine.pool.saveState(), true);
    const previous = botEngine.pool.autoForkEnabled;

    // Simule l'échec d'écriture : le moteur pointe vers un chemin non écrivable.
    botEngine.pool.stateFile = badStateFile;

    server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const adminHeaders = { 'x-api-key': process.env.ADMIN_API_KEY, 'content-type': 'application/json' };

    // Bascule via API → erreur explicite (503), PAS un succès trompeur.
    const res = await fetch(`${base}/api/botpool/auto-fork`, {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ enabled: !previous }),
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.ok, undefined);   // jamais un « ok » de succès
    assert.match(String(body.error), /sauvegarde.*auto-fork/i);

    // État mémoire restauré à la valeur précédente (rollback côté moteur).
    assert.equal(botEngine.pool.autoForkEnabled, previous);

    // Le dashboard lit l'état VRAI : GET admin et /api/state public renvoient la
    // valeur précédente — cohérent avec le disque, jamais un état persisté trompeur.
    const get = await fetch(`${base}/api/botpool/auto-fork`, { headers: adminHeaders });
    assert.equal(get.status, 200);
    const gb = await get.json();
    assert.equal(gb.autoForkEnabled, previous);

    const st = await (await fetch(`${base}/api/state`)).json();
    assert.equal(st.autoForkEnabled, previous);

    // Le fichier réel sur disque n'a pas bougé.
    const persisted = JSON.parse(fs.readFileSync(originalStateFile, 'utf8'));
    assert.equal(persisted.autoForkEnabled, previous);

    // Pas de tmp orphelin dans le répertoire d'échec.
    assert.deepEqual(fs.readdirSync(failDir).filter(f => f.endsWith('.tmp')), []);
  } finally {
    if (server) server.close();
    botEngine.pool.stateFile = originalStateFile;   // restaure le chemin réel
    fs.rmSync(failDir, { recursive: true, force: true });
  }
});

/* ────────────────────────────────────────────────────────────── */
/*  Serveur : contrôle individuel par bot (routes admin)          */
/*                                                                  */
/* GET/POST /api/botpool/auto-fork/:botId — protégées par l'admin, */
/* corps booléen requis, 404 si bot inconnu. La bascule est        */
/* persistée dans pool_state.json (fichier temporaire isolé).      */
/* ────────────────────────────────────────────────────────────── */
test('routes auto-fork individuelles : admin requis, validation, persistance', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const adminHeaders = { 'x-api-key': process.env.ADMIN_API_KEY, 'content-type': 'application/json' };

  // Bot de test créé directement dans le moteur du serveur (création en mémoire,
  // aucun démarrage réseau — createBot ne lance pas les feeds).
  botEngine.pool.createBot('srvbot', 'trend', { budget: 50, pairs: ['BTCUSDT'], timeframe: '1h' }, { deductFromTreasury: false });

  try {
    // Sans clé → 401 (lecture ET écriture).
    let res = await fetch(`${base}/api/botpool/auto-fork/srvbot`);
    assert.equal(res.status, 401);
    res = await fetch(`${base}/api/botpool/auto-fork/srvbot`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }) });
    assert.equal(res.status, 401);

    // Clé valide → lecture : réglage individuel activé par défaut (nouveau bot).
    res = await fetch(`${base}/api/botpool/auto-fork/srvbot`, { headers: adminHeaders });
    assert.equal(res.status, 200);
    let body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.botId, 'srvbot');
    assert.equal(body.autoForkEnabled, true);

    // Corps non booléen → 400.
    res = await fetch(`${base}/api/botpool/auto-fork/srvbot`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ enabled: 'oui' }) });
    assert.equal(res.status, 400);

    // Bot inconnu → 404 (GET et POST).
    res = await fetch(`${base}/api/botpool/auto-fork/inexistant`, { headers: adminHeaders });
    assert.equal(res.status, 404);
    res = await fetch(`${base}/api/botpool/auto-fork/inexistant`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ enabled: false }) });
    assert.equal(res.status, 404);

    // Désactivation individuelle via API → appliquée + persistée sur disque.
    res = await fetch(`${base}/api/botpool/auto-fork/srvbot`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ enabled: false }) });
    assert.equal(res.status, 200);
    body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.autoForkEnabled, false);
    assert.match(String(body.message), /indépendant du contrôle global/);

    const persisted = JSON.parse(fs.readFileSync(srv.env.POOL_STATE_FILE, 'utf8'));
    assert.equal(persisted.bots.srvbot.config.forkPolicy.enabled, false);

    // Le contrôle global n'a pas bougé (arrêt d'urgence ≠ réglage individuel).
    const gres = await fetch(`${base}/api/botpool/auto-fork`, { headers: adminHeaders });
    assert.equal((await gres.json()).autoForkEnabled, true);

    // Réactivation via API → persistée.
    res = await fetch(`${base}/api/botpool/auto-fork/srvbot`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ enabled: true }) });
    assert.equal(res.status, 200);
    const persisted2 = JSON.parse(fs.readFileSync(srv.env.POOL_STATE_FILE, 'utf8'));
    assert.equal(persisted2.bots.srvbot.config.forkPolicy.enabled, true);
  } finally {
    botEngine.pool.removeBot('srvbot');   // nettoie le moteur du serveur (persisté)
    server.close();
  }
});

/* ────────────────────────────────────────────────────────────── */
/*  Mode live : défaut du contrôle global (sécurité argent réel)  */
/* ────────────────────────────────────────────────────────────── */
/* Le mode est passé via l'objet env de chaque pool — JAMAIS via
 * process.env.EXECUTION_MODE, qui affecterait le moteur du serveur
 * chargé en fin de fichier. */

test('live : premier démarrage sans état → auto-fork global désactivé', async (t) => {
  const tmp = makeTempEnv('live-first');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  tmp.env.EXECUTION_MODE = 'live';

  const pool = makePool(tmp.env);   // aucun fichier d'état préexistant

  assert.equal(pool.executionMode, 'live');
  assert.equal(pool.autoForkEnabled, false);            // défaut live : désactivé (sécurité)
  assert.equal(pool.getState().autoForkEnabled, false); // exposé au dashboard

  // Le défaut est persistable tel quel — aucune bascule implicite.
  pool.saveState();
  assert.equal(readState(tmp.env).autoForkEnabled, false);

  // Et il bloque réellement : parent qualifié + réglage individuel ON → aucun auto-fork.
  qualifyParent(pool);
  await pool.manageOnce();
  assert.equal(pool.bots.size, 1);
});

test('live : ancien état sans autoForkEnabled → reste désactivé après chargement ET persistance', async (t) => {
  const tmp = makeTempEnv('live-old');
  t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
  tmp.env.EXECUTION_MODE = 'live';

  // État « ancien » : construit en live puis champ global ET réglage individuel
  // supprimés du JSON brut — aucun choix explicite n'a été sauvegardé.
  const poolA = makePool(tmp.env);
  qualifyParent(poolA);
  poolA.saveState();
  let raw = readState(tmp.env);
  delete raw.autoForkEnabled;
  for (const b of Object.values(raw.bots)) {
    if (!b.config || typeof b.config !== 'object') continue;
    if (b.config.forkPolicy && typeof b.config.forkPolicy === 'object') delete b.config.forkPolicy.enabled;
  }
  fs.writeFileSync(tmp.env.POOL_STATE_FILE, JSON.stringify(raw));

  // Redémarrage en live : le défaut doit être DÉSACTIVÉ (pas le true historique).
  const poolB = makePool(tmp.env);
  assert.equal(poolB.executionMode, 'live');
  assert.equal(poolB.autoForkEnabled, false);                       // global non sauvegardé → désactivé
  assert.equal(poolB.getState().autoForkEnabled, false);

  // Réglage individuel absent → migré au défaut sûr live (désactivé).
  assert.equal(poolB.bots.get('parent').config.forkPolicy.enabled, false);

  // Persistance : le chargement réécrit l'état avec les champs explicites booléens.
  const persisted = readState(tmp.env);
  assert.equal(persisted.autoForkEnabled, false);
  assert.equal(typeof persisted.bots.parent.config.forkPolicy.enabled, 'boolean');
  assert.equal(persisted.bots.parent.config.forkPolicy.enabled, false);

  // Second chargement : les valeurs migrées sont conservées (idempotent).
  const poolC = makePool(tmp.env);
  assert.equal(poolC.autoForkEnabled, false);
  assert.equal(poolC.bots.get('parent').config.forkPolicy.enabled, false);

  // Et le contrôle bloque réellement l'auto-fork malgré un parent qualifié.
  await poolB.manageOnce();
  assert.equal(poolB.bots.size, 1);
});

test('live : forkPolicy.enabled explicite sauvegardé (true ou false) → conservé par la migration', async (t) => {
  for (const explicit of [true, false]) {
    const tmp = makeTempEnv(`live-explicit-ind-${explicit}`);
    t.after(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));
    tmp.env.EXECUTION_MODE = 'live';

    // État « ancien » : champ global absent mais choix individuel explicite persisté.
    const poolA = makePool(tmp.env);
    qualifyParent(poolA);
    poolA.saveState();
    const raw = readState(tmp.env);
    delete raw.autoForkEnabled;
    for (const b of Object.values(raw.bots)) {
      if (!b.config || typeof b.config !== 'object') continue;
      b.config.forkPolicy = { ...(b.config.forkPolicy || {}), enabled: explicit };
    }
    fs.writeFileSync(tmp.env.POOL_STATE_FILE, JSON.stringify(raw));

    const poolB = makePool(tmp.env);   // « redémarrage » en live
    assert.equal(poolB.autoForkEnabled, false);                                  // global absent → défaut sûr live
    assert.equal(poolB.bots.get('parent').config.forkPolicy.enabled, explicit);  // choix explicite conservé

    const persisted = readState(tmp.env);
    assert.equal(typeof persisted.bots.parent.config.forkPolicy.enabled, 'boolean');
    assert.equal(persisted.bots.parent.config.forkPolicy.enabled, explicit);
  }
});

test('live : choix explicite sauvegardé respecté — true ET false', async (t) => {
  // Cas A : « true » persisté → conservé tel quel, et l'auto-fork passe bien.
  const tmpA = makeTempEnv('live-explicit-true');
  t.after(() => fs.rmSync(tmpA.dir, { recursive: true, force: true }));
  tmpA.env.EXECUTION_MODE = 'live';

  const poolA = makePool(tmpA.env);
  qualifyParent(poolA);
  poolA.saveState();
  let rawA = readState(tmpA.env);
  rawA.autoForkEnabled = true;   // choix explicite de l'opérateur
  fs.writeFileSync(tmpA.env.POOL_STATE_FILE, JSON.stringify(rawA));

  const poolB = makePool(tmpA.env);
  assert.equal(poolB.autoForkEnabled, true);            // jamais remplacé par le défaut live
  await poolB.manageOnce();
  assert.equal(poolB.bots.size, 2);                     // l'auto-fork est bien effectif
  assert.equal(readState(tmpA.env).autoForkEnabled, true);

  // Cas B : « false » persisté → conservé tel quel, auto-fork bloqué.
  const tmpB = makeTempEnv('live-explicit-false');
  t.after(() => fs.rmSync(tmpB.dir, { recursive: true, force: true }));
  tmpB.env.EXECUTION_MODE = 'live';

  const poolC = makePool(tmpB.env);
  qualifyParent(poolC);
  poolC.saveState();
  let rawB = readState(tmpB.env);
  rawB.autoForkEnabled = false;   // choix explicite persisté (même valeur que le défaut live)
  fs.writeFileSync(tmpB.env.POOL_STATE_FILE, JSON.stringify(rawB));

  const poolD = makePool(tmpB.env);
  assert.equal(poolD.autoForkEnabled, false);
  await poolD.manageOnce();
  assert.equal(poolD.bots.size, 1);                     // bloqué malgré un parent qualifié
  assert.equal(readState(tmpB.env).autoForkEnabled, false);
});

test('paper : comportement inchangé — défaut activé (premier démarrage et ancien état)', async (t) => {
  // Premier démarrage sans état → activé (comportement historique conservé).
  const tmpA = makeTempEnv('paper-first');   // EXECUTION_MODE déjà 'paper'
  t.after(() => fs.rmSync(tmpA.dir, { recursive: true, force: true }));

  const poolA = makePool(tmpA.env);
  assert.equal(poolA.autoForkEnabled, true);
  poolA.saveState();
  assert.equal(readState(tmpA.env).autoForkEnabled, true);

  // Ancien état sans le champ → migration paper : activé + réécrit explicitement.
  const tmpB = makeTempEnv('paper-old');
  t.after(() => fs.rmSync(tmpB.dir, { recursive: true, force: true }));

  const poolB0 = makePool(tmpB.env);
  qualifyParent(poolB0);
  poolB0.saveState();
  let rawB = readState(tmpB.env);
  delete rawB.autoForkEnabled;
  fs.writeFileSync(tmpB.env.POOL_STATE_FILE, JSON.stringify(rawB));

  const poolB = makePool(tmpB.env);
  assert.equal(poolB.autoForkEnabled, true);
  assert.equal(readState(tmpB.env).autoForkEnabled, true);
});
