'use strict';

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const { IndicatorEngine } = require('./indicatorEngine');
const { decideTrade, setMode, getAiStatus } = require('./aiDecisionMaker');
const { DEFAULT_WEIGHTS } = require('./strategies');
const { createKrakenExecutor } = require('./krakenExecutor');

let baseFetch;
try {
  baseFetch = (typeof globalThis.fetch === 'function')
    ? globalThis.fetch.bind(globalThis)
    : (require('node-fetch').default || require('node-fetch'));
} catch (_) {
  baseFetch = null;
}

function fetchWithTimeout(url, init = {}, ms = 10000) {
  if (!baseFetch) return Promise.reject(new Error('fetch indisponible (Node >=18 requis ou node-fetch)'));
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const t = setTimeout(() => {
      controller.abort();
      reject(new Error(`timeout après ${ms}ms`));
    }, ms);
    Promise.resolve(baseFetch(url, { ...init, signal: controller.signal }))
      .then((r) => { clearTimeout(t); resolve(r); })
      .catch((e) => { clearTimeout(t); reject(e); });
  });
}

const DATA_DIR = path.join(__dirname, 'data');
const POOL_STATE_FILE = path.join(DATA_DIR, 'pool_state.json');
const WALLETS_FILE = path.join(DATA_DIR, 'wallets.json');

// FIX : écriture atomique des fichiers d'état JSON. Le contenu est d'abord écrit dans un
// fichier temporaire du MÊME répertoire (même volume), synchronisé sur le disque, puis
// renommé par-dessus la cible. renameSync() est atomique sur le même volume — y compris
// sous Windows (MoveFileExW + MOVEFILE_REPLACE_EXISTING) : une interruption pendant
// l'écriture laisse soit l'ancienne version complète, soit la nouvelle, jamais un fichier
// tronqué/corrompu. En cas d'échec, le tmp est nettoyé et l'erreur est propagée ici
// (l'appelant décide de la journalisation — jamais avalée silencieusement).
function writeJsonAtomic(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });

  const tmp = `${file}.${process.pid}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeSync(fd, JSON.stringify(data, null, 2));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
    try { fs.unlinkSync(tmp); } catch (_) {} // tmp absent si openSync a échoué
    throw e;
  }
}

// FIX : WS Kraken v2 (unique hôte public)
const WS_BASES = ['wss://ws.kraken.com/v2'];

function krakenWsSymbol(sym){ const s = String(sym).toUpperCase(); return s.slice(0, -3) + '/' + s.slice(-3); }

const r2 = n => Number((n ?? 0).toFixed(2));
const r6 = n => Number((n ?? 0).toFixed(6));

// FIX : précision adaptative pour les PRIX (r2 cassait SL/TP sur paires < $1, ex. DOGE)
const rPx = v => { if (!Number.isFinite(v)) return null; const a = Math.abs(v); return Number(Number(v).toFixed(a >= 100 ? 3 : a >= 1 ? 4 : a >= 0.1 ? 5 : 6)); };

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

function toBool(v, d = false) {
  if (v == null) return d;
  if (typeof v === 'boolean') return v;
  return !['0', 'false', 'no', 'off'].includes(String(v).trim().toLowerCase());
}

function sanitizeId(id) {
  return String(id || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'bot';
}

async function fetchKlines(symbol, limit = 300, interval = '1h') {
  const allowed = ['1m', '5m', '15m', '30m', '1h', '4h', '1d'];
  if (!allowed.includes(interval)) interval = '1h';
  const intervalMin = { '1m':1, '5m':5, '15m':15, '30m':30, '1h':60, '4h':240, '1d':1440 }[interval];
  const url = `https://api.kraken.com/0/public/OHLC?pair=${encodeURIComponent(symbol)}&interval=${intervalMin}`;
  let lastErr;
  for (let i = 1; i <= 3; i++) {
    try {
      const res = await fetchWithTimeout(url, {}, 10000);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json.error && json.error.length) throw new Error('Kraken: ' + json.error.join(', '));
      const r = json.result;
      const key = Object.keys(r).find(k => k !== 'last');
      const rows = r[key];
      if (!Array.isArray(rows) || !rows.length) throw new Error('Kraken: aucune bougie');
      // Ligne Kraken : [ts(s), open, high, low, close, vwap, volume, trades]
      return rows.slice(-limit).map(k => ({ open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[6], timestamp: Math.floor(+k[0] * 1000) }));
    } catch (e) {
      lastErr = e;
      await new Promise(r => setTimeout(r, 1000 * i));
    }
  }
  throw lastErr;
}

class WalletManager {
  constructor(file = WALLETS_FILE) {
    this.file = file;
    this.wallets = {};
    this.load();
  }

  load() {
    try {
      if (!fs.existsSync(this.file)) return;
      const s = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (s && typeof s === 'object') this.wallets = s;
    } catch (e) {
      console.warn('[WalletManager] chargement:', e.message);
    }
  }

  // FIX : écriture atomique (tmp + rename) — une interruption pendant l'écriture ne
  // corrompt plus wallets.json. L'échec reste journalisé au format existant ET est
  // signalé au caller (booléen) pour ne pas masquer la sauvegarde ratée.
  save() {
    try {
      writeJsonAtomic(this.file, this.wallets);
      return true;
    } catch (e) {
      console.error('[WalletManager] sauvegarde:', e.message);
      return false;
    }
  }

  setAll(entries = {}) {
    this.wallets = entries;
    return this.save();
  }

  get(id) {
    return this.wallets[id] || null;
  }
}

function normalizeStrategyConfig(raw = {}, env = {}) {
  const executionMode = String(env.EXECUTION_MODE ?? 'paper').toLowerCase();
  const defaultAllowShort = toBool(env.ALLOW_SHORT, executionMode !== 'live');

  const tfRaw = String(raw.timeframe || env.TIMEFRAME || '1h').toLowerCase();
  const allowedTF = ['1m', '5m', '15m', '30m', '1h', '4h', '1d'];
  const timeframe = allowedTF.includes(tfRaw) ? tfRaw : '1h';

  const pairs = Array.isArray(raw.pairs) && raw.pairs.length
    ? raw.pairs.map(s => String(s).trim().toUpperCase()).filter(Boolean)
    : String(env.PAIRS || 'BTCUSD').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);

  return {
    id: raw.id,
    name: String(raw.name || env.STRATEGY_NAME || 'strategy'),
    timeframe,
    pairs,
    budget: num(raw.budget, 0),

    allowLong: toBool(raw.allowLong, true),
    allowShort: toBool(raw.allowShort, defaultAllowShort),

    weights: { ...DEFAULT_WEIGHTS, ...(raw.weights || {}) },
    entryThreshold: num(raw.entryThreshold, 0.40),

    trendMinADX: num(raw.trendMinADX, 18),
    maxADXForMeanReversion: num(raw.maxADXForMeanReversion, 25),
    breakoutMinADX: num(raw.breakoutMinADX, 20),
    requireVolumeSpike: toBool(raw.requireVolumeSpike, false),
    minVolumeRatio: num(raw.minVolumeRatio, 1.2),

    riskPerTrade: num(raw.riskPerTrade, num(env.RISK_PER_TRADE, 0.005)),
    stopLossATRMult: num(raw.stopLossATRMult, 2),
    minStopPercent: num(raw.minStopPercent, 1.5),
    riskReward: num(raw.riskReward, 2),
    trailingATRMult: num(raw.trailingATRMult, 3),

    maxLeverage: Math.max(1, num(raw.maxLeverage, 1)),
    maxPositions: Math.max(1, Math.floor(num(raw.maxPositions, 1))),
    minTradeAmount: num(raw.minTradeAmount, 10),
    feeRate: num(raw.feeRate, 0.001),
    slippageRate: num(raw.slippageRate, 0.0005),
    cooldownMs: num(raw.cooldownMs, 21600000),

    maxDrawdown: Math.max(0.01, num(raw.maxDrawdown, num(env.MAX_DRAWDOWN, 0.15))),
    // FIX : MIN_BOT_BALANCE (.env) était ignoré par le moteur réel (fallback silencieux à 30)
    minBotBalance: num(raw.minBotBalance, num(env.MIN_BOT_BALANCE, 30)),
    onDeathTransfer: String(raw.onDeathTransfer ?? env.ON_DEATH_TRANSFER ?? 'treasury').toLowerCase(),

    forkPolicy: {
      enabled: toBool(raw.forkPolicy?.enabled ?? env.AUTO_FORK, false),
      ratio: Math.min(0.95, Math.max(0.05, num(raw.forkPolicy?.ratio ?? env.FORK_RATIO, 0.4))),
      minTradesBeforeFork: num(raw.forkPolicy?.minTradesBeforeFork, 30),
      minProfitFactor: num(raw.forkPolicy?.minProfitFactor, 1.2),
      maxDrawdownPercentForFork: num(raw.forkPolicy?.maxDrawdownPercentForFork, 15),
      // Plafond de descendance par parent (sécurité anti-explosion du pool en auto-fork)
      maxChildren: Math.max(0, Math.floor(num(raw.forkPolicy?.maxChildren ?? env.MAX_CHILDREN, 5))),
    },

    deathPolicy: {
      enabled: toBool(raw.deathPolicy?.enabled ?? env.AUTO_DIE, true),
      minTradesBeforeDie: num(raw.deathPolicy?.minTradesBeforeDie, 30),
      minProfitFactorToKeep: num(raw.deathPolicy?.minProfitFactorToKeep, 0.9),
      maxDrawdownPercentForDie: num(raw.deathPolicy?.maxDrawdownPercentForDie, 25),
    },

    evolution: {
      enabled: toBool(raw.evolution?.enabled ?? env.EVOLUTION_ENABLED, true),
      mutationRate: Math.min(1, Math.max(0, num(raw.evolution?.mutationRate ?? env.EVOLUTION_MUTATION_RATE, 0.35))),
      mutationStrength: Math.min(1, Math.max(0.01, num(raw.evolution?.mutationStrength ?? env.EVOLUTION_MUTATION_STRENGTH, 0.15))),
    },

    ...(raw.lineage ? { lineage: { ...raw.lineage } } : {}),   // FIX : lineage survit à la re-normalisation (createBot)
  };
}

/* ── Optimisation génétique : mutation des gènes de stratégie ────────────────
   Les "gènes" = paramètres tactiques (poids, seuils, ATR). Les plafonds de risque
   (maxDrawdown, minBotBalance, maxLeverage) et le budget ne sont JAMAIS mutés —
   ils ne figurent pas dans GENE_BOUNDS.

   Règle stricte au fork : EXACTEMENT UN paramètre est muté par enfant, choisi parmi
   les gènes autorisés ci-dessus. L'amplitude ne dépasse JAMAIS 5 % de la plage
   autorisée du paramètre et la valeur reste dans ses bornes. Si l'arrondi ou une
   borne produit une variation nulle, on réessaie avec un AUTRE gène (on ne modifie
   jamais un second paramètre en plus). Les champs evolution.mutationRate /
   mutationStrength sont conservés pour compatibilité mais ne pilotent plus la
   probabilité ni l'amplitude (remplacés par cette règle stricte).

   Validation des valeurs parentes (configurations chargées depuis les anciens
   fichiers d'état) : un gène fourni qui est non numérique ou hors de ses bornes
   n'est JAMAIS clampé ni remplacé silencieusement au moment du fork — il est exclu
   des gènes mutables. Gène absent (undefined/null) → défauts inchangés (poids 0.25,
   scalaire au milieu de la plage). Si aucun gène valide ne reste, le fork est refusé
   avec une erreur explicite : aucun solde, état ni lignée n'est modifié.

   L'amplitude est vérifiée sur la différence RÉELLEMENT ENREGISTRÉE entre avant et
   après mutation, APRÈS arrondi : |to − from| ≤ 5 % de la plage du gène. Le delta
   avant arrondi seul ne suffit pas — l'arrondi peut ajouter jusqu'à un demi-pas.
   */
const GENE_BOUNDS = {
  weights: { trend: [0, 1], momentum: [0, 1], mean_reversion: [0, 1], breakout: [0, 1] },
  entryThreshold: [0.35, 0.6],
  trendMinADX: [12, 30],
  maxADXForMeanReversion: [18, 40],
  breakoutMinADX: [12, 35],
  stopLossATRMult: [1.2, 4],
  trailingATRMult: [2, 6],
  riskReward: [1.2, 4],
  minStopPercent: [0.75, 5],
  riskPerTrade: [0.002, 0.02],
};

const clampGene = (v, b) => Math.min(b[1], Math.max(b[0], v));

// Chemins des gènes mutables — ordre stable (utilisé par le fallback déterministe).
const MUTABLE_GENE_KEYS = [
  ...Object.keys(GENE_BOUNDS.weights).map(k => `weights.${k}`),
  ...Object.keys(GENE_BOUNDS).filter(k => k !== 'weights'),
];

// Amplitude max : 5 % de la plage autorisée du paramètre (spec stricte, non configurable).
const MAX_MUTATION_RANGE_FRACTION = 0.05;

function geneBoundsFor(key) {
  return key.startsWith('weights.') ? GENE_BOUNDS.weights[key.slice(8)] : GENE_BOUNDS[key];
}

// Résout la valeur d'un gène de la config parente SANS aucune conversion silencieuse :
//   - absent (undefined/null) → défaut actuel inchangé (poids → 0.25, scalaire → milieu de plage),
//   - fourni mais non numérique ou hors bornes → null : le gène est EXCLU des mutations
//     possibles au fork (jamais clampé ni remplacé par une autre valeur).
function resolveGeneValue(parentConfig, key) {
  const [lo, hi] = geneBoundsFor(key);
  const raw = key.startsWith('weights.') ? parentConfig?.weights?.[key.slice(8)] : parentConfig?.[key];
  if (raw === undefined || raw === null) return key.startsWith('weights.') ? 0.25 : (lo + hi) / 2;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;   // non numérique → exclu
  if (raw < lo || raw > hi) return null;                               // hors bornes → exclu (pas de clamp)
  return raw;
}

function roundGeneValue(key, v) {
  // Granularité inchangée : poids → 3 décimales, scalaires → 4.
  return Number(v.toFixed(key.startsWith('weights.') ? 3 : 4));
}

// Tolérance flottante pour la comparaison de l'amplitude (le plafond de 5 % est strict).
const MUTATION_EPS = 1e-9;

function mutateConfig(parentConfig, opts = {}) {
  const rng = typeof opts.rng === 'function' ? opts.rng : Math.random;
  const genes = { weights: { ...(parentConfig?.weights || {}) } };

  // Gènes candidats : valeurs valides (numérique fini dans les bornes) ou absentes (défauts).
  // Les valeurs non numériques / hors bornes des anciens fichiers d'état sont exclues —
  // elles ne seront ni clampées ni remplacées au moment du fork.
  const candidates = [];
  for (const key of MUTABLE_GENE_KEYS) {
    const from = resolveGeneValue(parentConfig, key);
    if (from !== null) candidates.push({ key, from });
  }

  if (!candidates.length) {
    const err = new Error('mutateConfig : aucun gène valide à muter — toutes les valeurs fournies sont non numériques ou hors bornes');
    err.status = 400;   // API → réponse 400 explicite (fork refusé, aucun état modifié)
    throw err;
  }

  // Box-Muller → gaussienne centrée (mutation douce autour du gène parent). Garde anti-boucle
  // infinie si un rng injecté renvoie systématiquement 0 (inchangé pour LCG / Math.random).
  const gauss = () => {
    let u = 0, w = 0;
    for (let i = 0; i < 64 && !u; i++) u = rng();
    if (!u) u = 0.5;
    for (let i = 0; i < 64 && !w; i++) w = rng();
    if (!w) w = 0.5;
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * w);
  };

  // Plafond vérifié sur la différence RÉELLEMENT ENREGISTRÉE (après arrondi), pas seulement
  // sur le delta avant arrondi : |to − from| ≤ 5 % de la plage du gène.
  const withinLimit = (key, from, to) => {
    const [lo, hi] = geneBoundsFor(key);
    return Math.abs(to - from) <= MAX_MUTATION_RANGE_FRACTION * (hi - lo) + MUTATION_EPS;
  };

  // Un gène → { key, from, to } : delta gaussien (σ ≈ 2 % de la plage) plafonné à ±5 %, puis
  // vérification sur la valeur enregistrée. null → réessaie un autre gène.
  const applyGene = cand => {
    const [lo, hi] = geneBoundsFor(cand.key);
    const range = hi - lo;
    let delta = Math.max(-MAX_MUTATION_RANGE_FRACTION * range, Math.min(MAX_MUTATION_RANGE_FRACTION * range, gauss() * 0.02 * range));
    if (!Number.isFinite(delta) || delta === 0) delta = MAX_MUTATION_RANGE_FRACTION * range;   // rng dégénéré → amplitude max
    const to = roundGeneValue(cand.key, clampGene(cand.from + delta, [lo, hi]));
    if (to === cand.from) return null;                       // arrondi/borne → variation nulle
    if (!withinLimit(cand.key, cand.from, to)) return null;  // écart post-arrondi > plafond : rejeté
    return { key: cand.key, from: cand.from, to };
  };

  let change = null;
  const tried = new Set();
  for (let attempt = 0; attempt < 24 && !change; attempt++) {
    // Gène non encore tenté si possible — jamais un second paramètre modifié en parallèle.
    const remaining = candidates.filter(c => !tried.has(c.key));
    const pool = remaining.length ? remaining : candidates;
    const cand = pool[Math.floor(rng() * pool.length)];
    tried.add(cand.key);
    change = applyGene(cand) || null;
  }

  // Fallback déterministe (quasi impossible) — déplace un gène valide vers le centre de sa
  // plage, en vérifiant TOUJOURS l'écart post-arrondi. Garantit qu'il y a TOUJOURS exactement
  // une mutation par fork quand au moins un gène valide existe.
  if (!change) {
    for (const cand of candidates) {
      const [lo, hi] = geneBoundsFor(cand.key);
      const dir = cand.from < (lo + hi) / 2 ? 1 : -1;   // vers le centre ; au centre exact → -1 (dans les bornes)
      for (const frac of [MAX_MUTATION_RANGE_FRACTION, MAX_MUTATION_RANGE_FRACTION / 2]) {
        const to = roundGeneValue(cand.key, clampGene(cand.from + dir * frac * (hi - lo), [lo, hi]));
        if (to !== cand.from && withinLimit(cand.key, cand.from, to)) { change = { key: cand.key, from: cand.from, to }; break; }
      }
      if (change) break;
    }
  }

  // Invariant : exactement un gène muté.
  if (!change) {
    const err = new Error('mutateConfig : impossible de produire une mutation non nulle');
    err.status = 400;   // API → réponse 400 explicite (fork refusé, aucun état modifié)
    throw err;
  }
  if (change.key.startsWith('weights.')) genes.weights[change.key.slice(8)] = change.to;
  else genes[change.key] = change.to;

  return { genes, changes: [change] };
}

/* ── Lineage : schéma unifié (compat legacy) ─────────────────────────────────
   Schéma courant : { parent, generation, at, param, from, to, delta, startBalances?, history[] }
   — history[] = événements de mutation accumulés sur TOUTE la lignée (append à chaque fork ;
     les générations précédentes ne sont jamais écrasées). Le dernier élément décrit la
     création du bot lui-même.
   Schéma legacy : { parent, generation, mutated, changes[], at } sans history — converti en
   mémoire par normalizeLineage(). Les fichiers existants ne sont pas réécrits pour migrer ;
   la migration s'applique à la lecture et au prochain fork/sauvegarde naturelle. */
function normalizeLineage(lineage) {
  if (!lineage || typeof lineage !== 'object') return null;

  let history = Array.isArray(lineage.history) ? lineage.history.filter(e => e && typeof e === 'object') : [];
  if (!history.length) {
    const c = (Array.isArray(lineage.changes) && lineage.changes[0]) || {};
    if (lineage.parent != null || c.key) {
      history.push({
        parent: lineage.parent ?? null,
        generation: num(lineage.generation, 0),
        at: Number(lineage.at) || Date.now(),
        param: c.key ?? null,
        from: c.from ?? null,
        to: c.to ?? null,
        delta: (c.from != null && c.to != null) ? +(c.to - c.from).toFixed(6) : null,
      });
    }
  }
  if (!history.length) return null;

  const last = history[history.length - 1];
  const sb = lineage.startBalances ?? last.startBalances;
  return {
    parent: lineage.parent ?? last.parent ?? null,
    generation: num(lineage.generation, 0),
    at: Number(lineage.at) || last.at || Date.now(),
    param: lineage.param ?? last.param ?? null,
    from: lineage.from ?? last.from ?? null,
    to: lineage.to ?? last.to ?? null,
    delta: lineage.delta != null ? lineage.delta : (last.delta ?? null),
    startBalances: sb && typeof sb === 'object' ? { ...sb } : null,
    history,
  };
}

class BotAccount extends EventEmitter {
  constructor({ id, walletId, balance = 0, maxDrawdown = 0.15, hooks = {}, executor = null }) {
    super();
    this.id = id;
    this.walletId = walletId;
    this.initialBalance = num(balance, 0);
    this.balance = num(balance, 0);
    this.highWaterMark = Math.max(this.balance, 1e-9);
    this.positions = {};
    this.lastTradeAt = {};

    this.metrics = {
      wins: 0,
      losses: 0,
      totalProfit: 0,
      feesPaid: 0,
      closedTrades: [],
      avgWin: 0,
      avgLoss: 0,
      // Agrégats incrémentaux par fenêtre de fork (voir registerForkAggregate() /
      // applyForkAggregateTrade()) : statistiques post-fork conservées au-delà du plafond
      // des 500 derniers trades clôturés. Borné : une entrée par événement de fork.
      forkAggregates: [],
    };

    this.haltedByRisk = false;
    this.maxDrawdownPercent = 0;
    this._hooks = hooks;
    this._executor = executor || null;   // NOUVELLE LIGNE
  }

  log(level, msg) {
    const line = `[bot:${this.id}] ${msg}`;
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);

    this.emit('log', { level, message: line, t: Date.now() });
  }

  save() {
    // FIX : this.hooks n'existe pas (seul this._hooks est défini dans le constructeur)
    if (this._hooks.save) this._hooks.save();
  }

  equity(lastPrices = {}) {
    let eq = this.balance;

    for (const pos of Object.values(this.positions)) {
      const p = lastPrices[pos.symbol] ?? pos.entryPrice;
      const upnl = pos.direction === 'BUY' ? (p - pos.entryPrice) : (pos.entryPrice - p);
      eq += pos.margin + upnl * pos.qty;
    }

    return eq;
  }

  checkSafety(equity) {
    const eq = Math.max(0, num(equity, 0));
    this.highWaterMark = Math.max(this.highWaterMark, eq);

    const dd = 1 - eq / Math.max(this.highWaterMark, 1e-9);
    this.maxDrawdownPercent = Math.max(this.maxDrawdownPercent, Math.max(0, dd) * 100);

    if (!this.haltedByRisk && (dd >= this.maxDrawdown || eq <= 0)) {
      this.haltedByRisk = true;
      this.log('error', `🚨 Drawdown ${(dd * 100).toFixed(1)}% ≥ ${(this.maxDrawdown * 100).toFixed(1)}% → nouveaux trades bloqués`);
      this.emit('risk-halt', { botId: this.id, equity: r2(eq), drawdownPercent: r2(dd * 100) });
      this.save();
    }

    return !this.haltedByRisk;
  }

  resetSafety(equity) {
    const eq = Math.max(0, num(equity, 0));
    this.haltedByRisk = false;
    this.highWaterMark = Math.max(this.initialBalance, eq, 1e-9);
    this.log('warn', 'Sécurité réinitialée manuellement');
    this.save();
  }

  // entryCandleTs : timestamp (ms) de la bougie dont la clôture a déclenché l'ouverture.
  // managePosition() doit ignorer le haut/bas de cette bougie pour SL/TP/trailing
  // (ses mouvements intrabougie ont pu se produire avant l'ouverture).
  openPosition(symbol, direction, price, ind, cfg, source = 'signal', entryCandleTs = null) {
    if (this.positions[symbol]) return { ok: false, reason: `position déjà ouverte sur ${symbol}` };

    // FIX : garde haltée-risque AUSSI dans openPosition (avant, seul maybeEnter() la
    // testait → /api/trade manuel ouvrait des positions alors que le bot était halté).
    // Un reset manuel passe par resetSafety() qui lève d'abord le halt.
    if (this.haltedByRisk) return { ok: false, reason: 'bot halté par le contrôle de risque (réinitialisable via Sécurité)' };

    const now = Date.now();
    if (now - (this.lastTradeAt[symbol] || 0) < (cfg.cooldownMs ?? 0)) {
      return { ok: false, reason: 'cooldown actif' };
    }

    if (Object.keys(this.positions).length >= (cfg.maxPositions ?? 1)) {
      return { ok: false, reason: 'max positions atteint' };
    }

    const entry = direction === 'BUY' ? price * (1 + (cfg.slippageRate ?? 0)) : price * (1 - (cfg.slippageRate ?? 0));
    const stopDistance = Math.max(
      (ind.atr || 0) * (cfg.stopLossATRMult ?? 2),
      entry * ((cfg.minStopPercent ?? 1.5) / 100)
    );

    if (!(stopDistance > 0)) return { ok: false, reason: 'stop distance invalide' };

    const riskAmount = this.balance * (cfg.riskPerTrade ?? 0.005);
    let qty = stopDistance > 0 ? riskAmount / stopDistance : 0;
    const maxQty = entry > 0 ? (this.balance * (cfg.maxLeverage ?? 1)) / entry : 0;
    qty = Math.min(qty, maxQty);

    const notional = qty * entry;
    if (!(notional >= (cfg.minTradeAmount ?? 10))) {
      return { ok: false, reason: `notional ${r2(notional)} < minimum ${cfg.minTradeAmount}` };
    }

    const margin = notional / Math.max(1, cfg.maxLeverage ?? 1);
    const feeOpen = notional * (cfg.feeRate ?? 0.001);
    if (margin + feeOpen > this.balance + 1e-9) {
      return { ok: false, reason: 'marge/frais insuffisants' };
    }

    const takeDistance = Math.max(
      stopDistance * (cfg.riskReward ?? 2),
      entry * ((cfg.minStopPercent ?? 1.5) / 100)
    );

    this.balance -= margin + feeOpen;
    this.metrics.feesPaid += feeOpen;

    const pos = {
      symbol,
      direction,
      qty: r6(qty),
      entryPrice: rPx(entry),
      margin: r2(margin),
      feeOpen: r2(feeOpen),
      stopLoss: direction === 'BUY' ? rPx(entry - stopDistance) : rPx(entry + stopDistance),
      takeProfit: direction === 'BUY' ? rPx(entry + takeDistance) : rPx(entry - takeDistance),
      stopDistance: rPx(stopDistance),
      breakeven: false,
      highest: Number.isFinite(price) ? price : entry,
      lowest: Number.isFinite(price) ? price : entry,
      openedAt: now,
      // Bougie d'entrée (clôture = prix de signal) : son haut/bas ne doit pas être
  // utilisé pour SL/TP/trailing — voir règles R0–R3 de managePosition().
      entryCandleTs: Number.isFinite(entryCandleTs) ? Math.trunc(Number(entryCandleTs)) : null,
      source,
      feeRate: cfg.feeRate ?? 0.001,
      slippageRate: cfg.slippageRate ?? 0.0005,
    };

    this.positions[symbol] = pos;
    this.lastTradeAt[symbol] = now;

    this.log('trade', `📈 ${symbol} ${direction} qty=${pos.qty} @ ${pos.entryPrice} | SL ${pos.stopLoss} · TP ${pos.takeProfit} [${source}]`);
    this.emit('trade', { type: 'open', botId: this.id, ...pos });
    this.save();

    // ── Exécution réelle (testnet/live) — hook async, NON bloquant, jamais bloquant pour le papier ──
    this._maybeRealOrder('open', {
      symbol, direction, qty: pos.qty, price: pos.entryPrice, feeRate: pos.feeRate, slippageRate: pos.slippageRate,
    });

    return { ok: true, pos };
  }

  closePosition(symbol, price, reason = 'close') {
    const pos = this.positions[symbol];
    if (!pos) return { ok: false, reason: `pas de position sur ${symbol}` };

    const exit = pos.direction === 'BUY'
      ? price * (1 - (pos.slippageRate ?? this._lastCfg?.slippageRate ?? 0.0005))
      : price * (1 + (pos.slippageRate ?? this._lastCfg?.slippageRate ?? 0.0005));
    const gross = (pos.direction === 'BUY' ? exit - pos.entryPrice : pos.entryPrice - exit) * pos.qty;
    const feeClose = pos.qty * exit * (pos.feeRate ?? this._lastCfg?.feeRate ?? 0.001);
    const net = gross - pos.feeOpen - feeClose;

    this.balance += pos.margin + gross - feeClose;
    if (this.balance < 0) {
      // FIX : le clamp de solde négatif était silencieux — il masquait une perte supérieure
      // à la marge (devrait être impossible avec le sizing actuel). On le loggue désormais.
      this.log('warn', `⚠️ solde négatif (${r2(this.balance)}) clampé à 0 après clôture ${symbol}`);
      this.balance = 0;
    }

    delete this.positions[symbol];

    this.metrics.feesPaid += feeClose;
    this.metrics.totalProfit += net;
    // FIX : la date d'ouverture de la position est enregistrée dans le trade clôturé —
    // indispensable à la comparaison parent/enfant post-fork (un trade ouvert AVANT
    // le fork et fermé après ne doit pas être attribué à la période post-fork).
    const trade = { t: Date.now(), openedAt: pos.openedAt, symbol, direction: pos.direction, net: r2(net), reason };
    this.metrics.closedTrades.push(trade);

    if (this.metrics.closedTrades.length > 500) {
      this.metrics.closedTrades.splice(0, this.metrics.closedTrades.length - 500);
    }

    // Agrégats post-fork : le trade est compté dans chaque fenêtre dont il est admissible
    // (ouvert ET clôturé après le fork), même s'il vient d'être évincé du détail des 500.
    applyForkAggregateTrade(this, trade);

    if (net >= 0) {
      this.metrics.wins++;
      const n = this.metrics.wins;
      this.metrics.avgWin = (this.metrics.avgWin * (n - 1) + Math.max(net, 0)) / n;
    } else {
      this.metrics.losses++;
      const n = this.metrics.losses;
      this.metrics.avgLoss = (this.metrics.avgLoss * (n - 1) + Math.abs(net)) / n;
    }

    this.log('trade', `${net >= 0 ? '✅' : '🛑'} ${symbol} fermé (${reason}) @ ${r2(exit)} | PnL net ${net >= 0 ? '+' : ''}${r2(net)}`);
    this.emit('trade', { type: 'close', botId: this.id, symbol, direction: pos.direction, net: r2(net), reason, exit: r2(exit) });

    // FIX : toute fermeture (manuelle, stop-loss, take-profit, pause, faillite) doit
    // persister l'état. Avant ce correctif, closePosition() ne sauvait jamais et le
    // chemin SL/TP de managePosition() retournait AVANT la sauvegarde finale : une
    // fermeture automatique n'était donc pas écrite au disque (perdue au redémarrage).
    this.save();

    // ── Exécution réelle (testnet/live) — hook async, NON bloquant ──
    this._maybeRealOrder('close', { symbol, direction: pos.direction, qty: pos.qty, price: exit, reason });

    return { ok: true, net: r2(net) };
  }

  /* Hook d'exécution réelle : feu d'ordre Kraken (async, non bloquant) seulement si l'exécuter
     est actif (testnet/live + clés). En cas d'échec : log error, jamais de crash du papier. */
  _maybeRealOrder(action, opts) {
    if (!this._executor) return;
    // FIX : le spot Kraken ne sait pas vendre à découvert — ouvrir une position SELL en
    // réel échouerait côté API pendant que le papier continuerait (divergence silencieuse).
    // On refuse l'ordre réel et on le loggue ; le flux papier continue inchangé.
    if (action === 'open' && opts.direction === 'SELL' && this._executor.mode !== 'paper') {
      this.log('error', `[exec] ouverture SELL ${opts.symbol} refusée : positions courtes non supportées en spot (EXECUTION_MODE=${this._executor.mode}) — set ALLOW_SHORT=false`);
      return;
    }
    const fn = action === 'open' ? this._executor.placeOrder : this._executor.closeOrder;
    fn(opts).catch(e => this.log('error', `[exec] ${action} ${opts.symbol}: ${e.message}`));
  }

  /* ── Gestion des positions papier sur bougies clôturées ───────────────────────
     La détection stop-loss / take-profit s'appuie sur le HAUT/BAS de la bougie
     clôturée (données finales), et non plus seulement sur son cours de clôture.

     Règles documentées (testées dans test/paper-positions.test.js) :

     R0 — Bougie d'entrée : si `candle.timestamp` correspond à pos.entryCandleTs,
         c'est la bougie dont la clôture a déclenché l'ouverture. Ses mouvements
         intrabougie ont pu se produire AVANT l'ouverture de la position → son
         haut/bas (et sa clôture) ne sont jamais utilisés pour SL/TP/trailing.
         La gestion reprend sur la bougie clôturée suivante.

     R1 — Stop d'abord (règle conservatrice) : le stop est testé AVANT l'objectif.
         Si une même bougie touche à la fois le stop et l'objectif, on considère que
         le stop a été atteint en premier : l'ordre intrabougie étant inconnu, on
         retient le scénario défavorable pour le PnL. La position est fermée au
         niveau du stop (closePosition() applique ensuite slippage/frais comme
         d'habitude).

     R2 — Take-profit : si le stop n'a pas été touché, l'objectif est testé sur
         l'extrême favorable de la bougie (BUY : high ≥ TP ; SELL : low ≤ TP) et la
         position est fermée au niveau de l'objectif.

     R3 — Trailing / breakeven : mis à jour UNIQUEMENT si la position a survécu à la
         bougie entière (R1/R2 non déclenchés). L'extrême favorable de cette bougie
         sert d'ancre, mais le stop ne peut jamais se dégrader (BUY → max(),
         SELL → min()). Ce bot ne reçoit que des bougies clôturées : un niveau de
         trailing calculé à la clôture n'a donc pas pu être traversé intrabougie
         avant d'exister — aucun déplacement irréaliste. En particulier, une bougie
         qui ferme la position ne met JAMAIS à jour le trailing (retour anticipé).

     Repli : sans haut/bas exploitables (candle absent ou incomplet), on retombe sur
         les seules comparaisons de clôture (comportement historique), avec fermeture
         au niveau du stop/objectif pour rester cohérent avec R1/R2. */
  managePosition(symbol, price, ind, cfg = {}, candle = null) {
    const pos = this.positions[symbol];
    if (!pos) return false;

    this._lastCfg = cfg;

    const high = num(candle?.high, NaN);
    const low = num(candle?.low, NaN);
    const ts = num(candle?.timestamp, NaN);
    const hasRange = Number.isFinite(high) && Number.isFinite(low) && high >= low;

    // R0 — Bougie d'entrée : ses mouvements intrabougie peuvent précéder l'ouverture.
    if (pos.entryCandleTs != null && Number.isFinite(ts) && ts === pos.entryCandleTs) {
      return false;
    }

    const isBuy = pos.direction === 'BUY';

    // R1 — Stop-loss, testé en premier (règle conservatrice : stop avant objectif).
    const stopHit = hasRange
      ? (isBuy ? low <= pos.stopLoss : high >= pos.stopLoss)
      : (isBuy ? price <= pos.stopLoss : price >= pos.stopLoss);

    if (stopHit) {
      // Fermeture au niveau du stop : closePosition() applique slippage/frais.
      return this.closePosition(symbol, pos.stopLoss, 'stop-loss').ok;
    }

    // R2 — Take-profit.
    const tpHit = hasRange
      ? (isBuy ? high >= pos.takeProfit : low <= pos.takeProfit)
      : (isBuy ? price >= pos.takeProfit : price <= pos.takeProfit);

    if (tpHit) {
      return this.closePosition(symbol, pos.takeProfit, 'take-profit').ok;
    }

    // R3 — Trailing / breakeven : uniquement si la position a survécu à la bougie.
    const extreme = hasRange ? (isBuy ? high : low) : price;

    if (isBuy) {
      pos.highest = Math.max(pos.highest || extreme, extreme);

      if (ind.atr > 0) {
        pos.stopLoss = Math.max(pos.stopLoss, rPx(pos.highest - (cfg.trailingATRMult ?? 3) * ind.atr));
      }

      if (!pos.breakeven && pos.highest >= pos.entryPrice + pos.stopDistance) {
        pos.breakeven = true;
        pos.stopLoss = Math.max(pos.stopLoss, rPx(pos.entryPrice));
      }
    } else {
      pos.lowest = Math.min(pos.lowest || extreme, extreme);

      if (ind.atr > 0) {
        pos.stopLoss = Math.min(pos.stopLoss, rPx(pos.lowest + (cfg.trailingATRMult ?? 3) * ind.atr));
      }

      if (!pos.breakeven && pos.lowest <= pos.entryPrice - pos.stopDistance) {
        pos.breakeven = true;
        pos.stopLoss = Math.min(pos.stopLoss, rPx(pos.entryPrice));
      }
    }

    this.save();
    return false;
  }

  snapshot() {
    return {
      initialBalance: r2(this.initialBalance),
      balance: r2(this.balance),
      highWaterMark: r2(this.highWaterMark),
      maxDrawdownPercent: r2(this.maxDrawdownPercent),
      haltedByRisk: this.haltedByRisk,
      positions: { ...this.positions },
      lastTradeAt: { ...this.lastTradeAt },
      metrics: {
        ...this.metrics,
        closedTrades: [...(this.metrics.closedTrades || []).slice(-500)],
      },
    };
  }

  restore(s = {}) {
    if (Number.isFinite(s.initialBalance)) this.initialBalance = s.initialBalance;
    if (Number.isFinite(s.balance)) this.balance = s.balance;
    if (Number.isFinite(s.highWaterMark)) this.highWaterMark = Math.max(this.highWaterMark, s.highWaterMark);
    if (Number.isFinite(s.maxDrawdownPercent)) this.maxDrawdownPercent = Number.isFinite(s.maxDrawdownPercent) ? s.maxDrawdownPercent : this.maxDrawdownPercent;
    this.haltedByRisk = !!s.haltedByRisk;

    if (s.positions) {
      for (const [k, v] of Object.entries(s.positions)) this.positions[k] = { ...v };
    }

    if (s.lastTradeAt) this.lastTradeAt = { ...s.lastTradeAt };

    if (s.metrics) {
      Object.assign(this.metrics, s.metrics);
      if (!Array.isArray(this.metrics.closedTrades)) this.metrics.closedTrades = [];
    }

    this.highWaterMark = Math.max(this.initialBalance, this.balance, this.highWaterMark, 1e-9);
  }
}

function computeBotStats(bot) {
  const account = bot && bot.account ? bot.account : null;
  const metrics = (account && account.metrics) || {};
  const closedTrades = Array.isArray(metrics.closedTrades) ? metrics.closedTrades : [];

  const trades = closedTrades.length;

  // Profit factor = somme(gross profit) / somme(gross loss)
  let grossProfit = 0;
  let grossLoss = 0;
  for (const t of closedTrades) {
    const net = Number((t && t.net) || 0);
    if (net >= 0) grossProfit += net;
    else grossLoss += Math.abs(net);
  }
  // FIX : le PF est un RATIO gains/pertes, jamais une somme en dollars. Aucun trade → 0 ;
  // pertes uniquement → 0 ; aucun trade perdant (avec trades) → Infinity. Avant, un bot
  // gagnant avec un gain total < seuil (ex. 30 trades gagnants à +0,50 $) voyait son PF
  // valoir 0,50 « dollars » → tué par shouldDie() (PF < 0,9) et refusé au fork (PF ≤ 1,2)
  // alors qu'il était rentable. Les politiques testent déjà Number.isFinite(profitFactor)
  // → un PF infini passe ces garde sans les bloquer. Côté JSON, Infinity sérialise en null.
  const profitFactor = trades === 0 ? 0 : (grossLoss > 0 ? grossProfit / grossLoss : Infinity);

  // Expectancy = gain moyen par trade (total net / nb trades)
  const expectancy = trades > 0 ? (Number(metrics.totalProfit) || 0) / trades : 0;

  // Drawdown max déjà calculé côté account (checkSafety)
  const maxDrawdownPercent = (account && typeof account.maxDrawdownPercent === 'number')
    ? account.maxDrawdownPercent
    : ((bot && bot.maxDrawdownPercent) || 0);

  // Indicateur d'affichage « prêt » — aligné sur le seuil configuré de fork (défaut 30).
  // Les politiques shouldFork/shouldDie ne s'appuient PAS sur ce flag : chacune n'utilise
  // que son propre seuil configuré, sinon un seuil non standard couplait les deux politiques.
  const ready = trades >= num(bot?.config?.forkPolicy?.minTradesBeforeFork, 30);

  return { ready, trades, profitFactor, expectancy, maxDrawdownPercent };
}

/* ── Suivi des résultats de mutation (fenêtre d'évaluation) ──────────────────
   Une fois les EVAL_WINDOW_TRADES premiers trades clôturés de l'enfant depuis le fork,
   compare les résultats RÉALISÉS de l'enfant et du parent sur la même période
   (t >= at du fork). Résultat OBSERVÉ — jamais utilisé pour ajuster automatiquement
   les seuils de fork/suppression (shouldFork/shouldDie n'y touchent pas). */
const EVAL_WINDOW_TRADES = 30;

// Noyau commun : accumulation BRUTE (non arrondie) des statistiques de fenêtre sur une
// liste de trades clôturés. `since` = timestamp du fork.
//
// Admissibilité stricte : un trade n'est compté QUE s'il a été OUVERT après le fork
// (t.openedAt >= since) ET clôturé ensuite (t.t >= since). Un trade ouvert avant le
// fork et fermé après reflète l'ancienne configuration — il est exclu, sans plus.
// Les trades historiques SANS date d'ouverture (schéma antérieur à openedAt),
// clôturés après le fork, ne peuvent pas être datés : ils sont exclus des
// statistiques et comptés dans `unattributedTrades` pour signalement explicite —
// jamais attribués arbitrairement à la période post-fork.
function _accumulateWindow(trades, since) {
  let net = 0, wins = 0, grossProfit = 0, grossLoss = 0;
  let cum = 0, peak = 0, ddMax = 0, n = 0, unattributedTrades = 0;
  for (const t of Array.isArray(trades) ? trades : []) {
    if (!t || !(Number(t.t) >= since)) continue;   // clôturé après le fork
    const openedAt = Number(t.openedAt);
    if (!(openedAt > 0)) { unattributedTrades++; continue; }   // sans date d'ouverture → non comparable
    if (openedAt < since) continue;                // ouvert avant le fork → période pré-fork, hors comparaison
    const v = Number(t.net) || 0;
    n++;
    net += v;
    if (v >= 0) { wins++; grossProfit += v; } else { grossLoss += Math.abs(v); }
    cum += v;
    if (cum > peak) peak = cum;
    const dd = peak - cum;   // pic → creux du PnL cumulé depuis le fork
    if (dd > ddMax) ddMax = dd;
  }
  return { trades: n, netPnl: net, wins, losses: n - wins, grossProfit, grossLoss, peak, ddMax, unattributedTrades };
}

// Mise en forme des statistiques de fenêtre (mêmes conventions d'arrondi que l'affichage).
function _formatWindowStats(a, startBalance = null) {
  const n = Number(a.trades) || 0;
  const net = Number(a.netPnl) || 0;
  const wins = Number(a.wins) || 0;
  const grossProfit = Number(a.grossProfit) || 0;
  const grossLoss = Number(a.grossLoss) || 0;
  const ddMax = Number(a.ddMax) || 0;
  return {
    trades: n,
    netPnl: r2(net),                                        // PnL net après frais
    expectancy: n ? r2(net / n) : null,                      // gain moyen par trade
    profitFactor: grossLoss > 0 ? +(grossProfit / grossLoss).toFixed(4) : (grossProfit > 0 ? grossProfit : 0),
    winRate: n ? +((wins / n) * 100).toFixed(2) : null,      // % de trades gagnants
    maxDrawdown: r2(ddMax),                                  // $ pic→creux du PnL RÉALISÉ des trades clôturés (ni valeur du compte, ni pertes latentes)
    maxDrawdownPercent: (Number(startBalance) > 0) ? +((ddMax / Number(startBalance)) * 100).toFixed(2) : null,
    unattributedTrades: Number(a.unattributedTrades) || 0,   // clôturés après le fork mais sans date d'ouverture → non comparables
  };
}

// Statistiques sur la fenêtre post-fork des trades clôturés. `net` est déjà le PnL
// APRÈS frais (open + close), donc netPnl = somme(net) = PnL net après frais.
function windowTradeStats(trades, since, startBalance = null) {
  return _formatWindowStats(_accumulateWindow(trades, since), startBalance);
}

/* ── Agrégats incrémentaux par fenêtre de fork ───────────────────────────────
   L'historique détaillé est plafonné aux 500 derniers trades clôturés : au-delà, une
   recomputation complète (windowTradeStats) devient incomplète. Chaque bot conserve donc
   des agrégats BRUTS (non arrondis — l'arrondi n'a lieu qu'à la mise en forme via
   _formatWindowStats) mis à jour trade par trade dans closePosition() : borné (une
   entrée par événement de fork), persistant (dans metrics → snapshot/restore existants)
   et sans double comptage (mise à jour incrémentale sur l'état rechargé, jamais
   recomputée depuis le détail). */

// Enregistre la fenêtre d'évaluation ouverte au timestamp `forkAt` (upsert idempotent :
// un état rechargé ou sauvegardé plusieurs fois ne duplique pas l'entrée).
function registerForkAggregate(account, forkAt) {
  const m = account && account.metrics;
  if (!m || !(Number(forkAt) > 0)) return null;
  if (!Array.isArray(m.forkAggregates)) m.forkAggregates = [];
  let a = findForkAggregate(account, forkAt);
  if (!a) {
    a = { forkAt: Number(forkAt), partial: false, trades: 0, netPnl: 0, wins: 0, losses: 0, grossProfit: 0, grossLoss: 0, peak: 0, ddMax: 0, unattributed: 0 };
    m.forkAggregates.push(a);
  }
  return a;
}

function findForkAggregate(account, forkAt) {
  const list = (account && Array.isArray(account.metrics?.forkAggregates)) ? account.metrics.forkAggregates : [];
  for (const a of list) if (a && Number(a.forkAt) === Number(forkAt)) return a;
  return null;
}

// Retire l'entrée d'une fenêtre (rollback de fork échoué — évite les orphelins qui
// grandiraient sans jamais être utilisés).
function removeForkAggregate(account, forkAt) {
  const m = account && account.metrics;
  if (!m || !Array.isArray(m.forkAggregates)) return;
  for (let i = m.forkAggregates.length - 1; i >= 0; i--) {
    if (m.forkAggregates[i] && Number(m.forkAggregates[i].forkAt) === Number(forkAt)) {
      m.forkAggregates.splice(i, 1);
      return;
    }
  }
}

// Amorçage d'une fenêtre pour un état ANTERIEUR à la fonctionnalité (aucun agrégat
// persisté) : les trades déjà présents dans le détail des 500 sont comptés, mais ceux
// évincés du détail ne peuvent PAS être reconstruits → `partial: true` signale que les
// statistiques historiques sont partielles et commencent à la migration (jamais de fausse
// précision). Idempotent : une entrée existante n'est jamais ré-amorcée.
function seedForkAggregate(account, forkAt) {
  if (!account || !(Number(forkAt) > 0)) return null;
  const m = account.metrics;
  if (!Array.isArray(m.forkAggregates)) m.forkAggregates = [];
  const existing = findForkAggregate(account, forkAt);
  if (existing) return existing;
  const a = _accumulateWindow(m.closedTrades || [], Number(forkAt));
  const entry = {
    forkAt: Number(forkAt), partial: true,
    trades: a.trades, netPnl: a.netPnl, wins: a.wins, losses: a.losses,
    grossProfit: a.grossProfit, grossLoss: a.grossLoss, peak: a.peak, ddMax: a.ddMax,
    unattributed: a.unattributedTrades,
  };
  m.forkAggregates.push(entry);
  return entry;
}

// Comptage incrémental d'un trade clôturé dans chaque fenêtre dont il est admissible :
// ouvert APRÈS le fork (openedAt >= forkAt) ET clôturé après (t >= forkAt). Mêmes
// formules que _accumulateWindow → bit-identique à une recomputation complète sur la même
// séquence de trades. `netPnl` sert aussi de PnL cumulé courant pour le drawdown.
function applyForkAggregateTrade(account, trade) {
  const m = account && account.metrics;
  if (!m || !Array.isArray(m.forkAggregates)) return;
  const t = Number(trade?.t);
  const openedAt = Number(trade?.openedAt);
  for (const a of m.forkAggregates) {
    if (!a || !(Number.isFinite(t) && t >= Number(a.forkAt))) continue;   // clôturé après le fork ?
    if (!(openedAt > 0)) { a.unattributed++; continue; }                  // sans date d'ouverture → non comparable
    if (openedAt < Number(a.forkAt)) continue;                            // ouvert avant le fork → hors fenêtre
    const v = Number(trade.net) || 0;
    a.trades++;
    a.netPnl += v;   // PnL cumulé depuis le début de la fenêtre (= `cum` du noyau)
    if (v >= 0) { a.wins++; a.grossProfit += v; } else { a.losses++; a.grossLoss += Math.abs(v); }
    if (a.netPnl > a.peak) a.peak = a.netPnl;
    const dd = a.peak - a.netPnl;   // pic → creux du PnL cumulé depuis le fork
    if (dd > a.ddMax) a.ddMax = dd;
  }
}

// Statistiques de fenêtre à partir d'un agrégat persisté — mêmes clés et conventions
// d'arrondi que windowTradeStats() (via _formatWindowStats).
function statsFromAggregate(agg, startBalance = null) {
  if (!agg || typeof agg !== 'object') return null;
  return _formatWindowStats({
    trades: Number(agg.trades) || 0,
    netPnl: Number(agg.netPnl) || 0,
    wins: Number(agg.wins) || 0,
    losses: Number(agg.losses) || 0,
    grossProfit: Number(agg.grossProfit) || 0,
    grossLoss: Number(agg.grossLoss) || 0,
    peak: Number(agg.peak) || 0,
    ddMax: Number(agg.ddMax) || 0,
    unattributedTrades: Number(agg.unattributed) || 0,
  }, startBalance);
}

// Résultats de la mutation qui a créé `child` vs parent sur la même fenêtre post-fork.
function computeMutationResults(child, parent = null) {
  const lin = normalizeLineage(child?.config?.lineage);
  if (!lin || !lin.history.length) return null;   // bot racine (jamais forké) → rien à suivre
  const entry = lin.history[lin.history.length - 1];   // événement de création de cet enfant
  const since = Number(entry.at) || 0;

  // Statistiques de fenêtre : l'agrégat incrémental persisté est utilisé s'il est complet
  // (≥ autant de trades que le détail des 500 — cas >500 clôturés), sinon recomputation du
  // détail. Un agrégat amorcé à la migration (`partial`) n'est signalé que lorsqu'il est
  // réellement utilisé : les statistiques historiques sont alors partielles (trades évincés
  // du détail avant la migration non reconstruits).
  const _windowStatsFor = (account, startBalance) => {
    const s = windowTradeStats(account?.metrics?.closedTrades, since, startBalance);
    const agg = findForkAggregate(account, since);
    if (agg && (Number(agg.trades) || 0) >= s.trades) {
      return { stats: statsFromAggregate(agg, startBalance), partial: !!agg.partial };
    }
    return { stats: s, partial: false };
  };

  const childRes = _windowStatsFor(child?.account, entry.startBalances?.child);
  const childStats = childRes.stats;
  let parentStats = null;
  const notes = [];
  if (childStats.unattributedTrades > 0) {
    notes.push(`enfant : ${childStats.unattributedTrades} trade(s) historique(s) sans date d'ouverture — non comparables`);
  }
  if (childRes.partial && childStats.trades + childStats.unattributedTrades > 0) {
    notes.push('enfant : statistiques partielles — agrégats démarrés à la migration, pas au fork');
  }
  if (!parent) {
    notes.push('parent introuvable (supprimé ou mort) — comparaison impossible');
  } else {
    const parentRes = _windowStatsFor(parent.account, entry.startBalances?.parent);
    parentStats = parentRes.stats;
    if (parentStats.unattributedTrades > 0) {
      notes.push(`parent : ${parentStats.unattributedTrades} trade(s) historique(s) sans date d'ouverture — non comparables`);
    }
    if (parentRes.partial && parentStats.trades + parentStats.unattributedTrades > 0) {
      notes.push('parent : statistiques partielles — agrégats démarrés à la migration, pas au fork');
    }
    if (parentStats.trades < EVAL_WINDOW_TRADES) {
      notes.push(`trades parent insuffisants pour comparer (${parentStats.trades}/${EVAL_WINDOW_TRADES})`);
    }
  }

  return {
    param: entry.param ?? null, from: entry.from ?? null, to: entry.to ?? null, delta: entry.delta ?? null,
    forkAt: since, generation: num(entry.generation, 0), parent: entry.parent ?? lin.parent,
    windowTrades: EVAL_WINDOW_TRADES,
    ready: childStats.trades >= EVAL_WINDOW_TRADES,
    child: childStats,
    parent: parentStats,
    note: notes.length ? notes.join(' · ') : null,
  };
}

/* Durées d'intervalles (minutes) — partagées entre l'abonnement WS et la clôture temporelle. */
const INTERVAL_MIN = { '1m':1, '5m':5, '15m':15, '30m':30, '1h':60, '4h':240, '1d':1440 };
function intervalMs(interval){ return (INTERVAL_MIN[String(interval)] || 60) * 60000; }

/* FIX : marge de tolérance (ms) au-delà de laquelle la dernière bougie est considérée clôturée
   même si Kraken ne pousse aucune mise à jour (marché silencieux / WS muet). Sans cela, la
   bougie courante n'était JAMAIS clôturée (détection uniquement via le changement d'
   interval_begin) et le bot n'agissait jamais sur la toute dernière donnée. */
const CANDLE_CLOSE_GRACE_MS = 10000;

class PairEngine {
  constructor(symbol, bot) {
    this.symbol = String(symbol).toUpperCase();
    this.bot = bot;
    this.interval = bot.config.timeframe || '1h';

    this.engine = new IndicatorEngine({});
    this.chartCandles = [];
    this.lastPrice = null;
    this.lastDecision = null;
    this.eqHistory = [];   // FIX : initialisé (getState() faisait eqHistory.slice() sur undefined)
    this.eurRate = 1;      // FIX : idem — convertisseur USD→EUR

    this.ws = null;
    this.disabled = false;
    this.started = false;
    this.reconnectDelay = 1000;
    this._pingT = null;
    this._lastBegin = null;   // interval_begin de la dernière bougie reçue (détecte la clôture)
    this._lastCandle = null;  // dernière bougie reçue
    this._closedUpTo = null;  // interval_begin de la dernière bougie clôturée (anti double-clôture)
    this._staleT = null;      // timer de clôture temporelle (voir _checkStaleCandle)
  }

  pushChart(c) {
    this.chartCandles.push({
      time: Math.floor((c.timestamp || Date.now()) / 1000),
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
    });
    if (this.chartCandles.length > 240) this.chartCandles.shift();
  }

  seed(candle) {
    this.engine.push(candle);
    this.lastPrice = candle.close;
    this.pushChart(candle);
  }

  async start() {
    if (this.disabled || this.started) return;

    // FIX : le seed REST unique tuait le feed définitivement en cas d'échec réseau au
    // démarrage (throw → connectWs() jamais appelé, bot bloqué sans aucune retry).
    // Maintenant : quelques retries, puis connexion WS QUOI QU'IL ARRIVE — les bougies
    // arriveront en direct et l'indicateur deviendra « ready » dès assez de bougies.
    let klines = null;
    for (let attempt = 1; attempt <= 5 && !klines; attempt++) {
      try { klines = await fetchKlines(this.symbol, 300, this.interval); }
      catch (e) {
        if (attempt < 5) await new Promise(r => setTimeout(r, 1000 * attempt));
        else this.bot.pool.log('error', `[${this.bot.id}] seed ${this.symbol} échoué après 5 tentatives : ${e.message} — reprise via WS`);
      }
    }
    if (Array.isArray(klines)) for (const c of klines) this.seed(c);

    this.started = true;
    this.connectWs();
    this._startStaleTimer();
  }

  async resync() {
    const klines = await fetchKlines(this.symbol, 300, this.interval);
    this.engine = new IndicatorEngine({});
    this.chartCandles = [];
    for (const c of klines) this.seed(c);
  }

  async onClosedCandle(candle) {
    if (this.disabled || this.bot.status === 'dead') return;

    const price = Number(candle.close);
    this.seed(candle);

    const ind = this.engine.get();
    if (!ind.ready) return;

    const pos = this.bot.account.positions[this.symbol];

    if (pos) {
      // Bougie clôturée transmise : la détection SL/TP utilise son haut/bas,
      // pas seulement sa clôture.
      this.bot.account.managePosition(this.symbol, price, ind, this.bot.config, candle);
    } else {
      await this.maybeEnter(price, ind, candle);
    }
  }

  async maybeEnter(price, ind, candle = null) {
    if (!this.bot.canOpenNew()) return;

    const eq = this.bot.equity();
    this.bot.account.checkSafety(eq);
    if (this.bot.account.haltedByRisk) return;

    const stats = computeBotStats(this);

    const ctx = {
      symbol: this.symbol,
      lastClose: price,
      indicators: ind,
      balance: this.bot.account.balance,
      riskPerTrade: this.bot.config.riskPerTrade,
      performance: {
        trades: stats.trades,
        profitFactor: stats.profitFactor,
        maxDrawdownPercent: stats.maxDrawdownPercent,
      },
    };

    const decision = await decideTrade(ctx, this.bot.strategyOpts());

    this.lastDecision = {
      action: decision.action,
      source: decision.source,
      score: decision.signal?.score ?? 0,
      strength: decision.signal?.strength ?? 0,
      at: Date.now(),
    };

    if (decision.action === 'HOLD') return;

    // entryCandleTs : la bougie dont la clôture déclenche l'entrée — son haut/bas
    // ne doit pas servir à SL/TP/trailing (règle R0 de managePosition()).
    const res = this.bot.account.openPosition(
      this.symbol,
      decision.action,
      price,
        ind,
      this.bot.config,
      decision.source,
      Number.isFinite(candle?.timestamp) ? Math.trunc(Number(candle.timestamp)) : null
    );

    if (!res.ok) {
      this.bot.pool.log('warn', `[${this.bot.id}] ${this.symbol}: entrée refusée – ${res.reason}`);
    }
  }

  connectWs() {
    if (this.disabled || !this.started) return;
    if (this.ws && this.ws.readyState <= 1) return;

    // FIX : repli multi-hôtes WS (comme server.js) — on part de l'hôte qui a fonctionné,
    // et si un hôte échoue avant ouverture, on passe au suivant sans backoff.
    const n = WS_BASES.length;
    const start = Number.isInteger(this._wsBaseIdx) ? this._wsBaseIdx % n : 0;
    const order = Array.from({ length: n }, (_, k) => (start + k) % n);

    const attempt = (k) => {
      if (this.disabled || !this.started) return;
      if (k >= n){   // tous les hôtes ont échoué → backoff puis nouvelle passe complète
        this.bot.pool.log('warn', `[${this.bot.id}] 🔌 WS ${this.symbol} : aucun hôte joignable – retry dans ${this.reconnectDelay / 1000}s`);
        setTimeout(() => this.connectWs(), this.reconnectDelay);
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, 30000);
        return;
      }

      const url = WS_BASES[order[k]];
      let opened = false, handled = false;
      let ws;
      try { ws = new WebSocket(url); } catch (_) { attempt(k + 1); return; }
      this.ws = ws;

      const failNext = () => { if (!handled){ handled = true; attempt(k + 1); } };   // 'error' ET 'close' peuvent tirer → une seule fois

      ws.on('open', () => {
        if (this.ws !== ws) return;
        opened = true;
        // FIX : réinitialiser le backoff à chaque connexion réussie (sinon il restait bloqué jusqu'à 30 s)
        this.reconnectDelay = 1000;
        this._wsBaseIdx = order[k];   // mémorise l'hôte qui a marché
        const wasDown = !this.bot.pool.connected;
        this.bot.pool.connected = true;
        // FIX : resync après REconnexion — l'abonnement est en snapshot:false (pas d'
        // historique rejoué), donc sans resync l'indicateur restait calculé sur des bougies
        // périmées (trou de la coupure) et pouvait déclencher des signaux faux.
        if (this._everConnected) {
          this.resync().catch(e => this.bot.pool.log('warn', `[${this.bot.id}] resync post-reconnexion ${this.symbol} : ${e.message}`));
        }
        this._everConnected = true;
        const intervalMin = INTERVAL_MIN[this.interval] || 60;
        ws.send(JSON.stringify({ method: 'subscribe', params: { channel: 'ohlc', symbol: [krakenWsSymbol(this.symbol)], interval: intervalMin, snapshot: false } }));
      });
      ws.on('message', raw => {
        let msg;
        try { msg = JSON.parse(raw.toString()); }
        catch (_) { return; }

        // Kraken v2 : uniquement canal ohlc (data[]). "heartbeat" et autres → ignorés.
        if (!msg || msg.channel !== 'ohlc' || !Array.isArray(msg.data)) return;
        for (const c of msg.data){
          if (c.symbol !== krakenWsSymbol(this.symbol)) continue;
          this._onOhlcUpdate(c);
        }
      });
      ws.on('error', err => {
        if (this.ws !== ws) return;
        if (!opened){ failNext(); return; }   // échec avant ouverture → hôte suivant sans backoff
        this.bot.pool.log('warn', `[${this.bot.id}] WS ${this.symbol}: ${err.message}`);
      });
      ws.on('close', () => {
        if (this.ws !== ws) return;           // supplanté par un autre hôte → son timer est déjà géré
        clearInterval(this._pingT);
        if (!opened){ failNext(); return; }   // sécurité : 'error' n'a peut-être pas tiré
        if (this.disabled || this.bot.status === 'dead') return;

        this.bot.pool.log('warn', `[${this.bot.id}] 🔌 WS ${this.symbol} perdu – reconnexion dans ${this.reconnectDelay / 1000}s`);
        setTimeout(() => this.connectWs(), this.reconnectDelay);
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, 30000);
      });

      clearInterval(this._pingT);
      this._pingT = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.ping();
      }, 25000);
    };

    attempt(0);
  }

  _onOhlcUpdate(c) {
    // Kraken n'envoie pas de flag "closed" : la clôture se détecte au changement d'interval_begin
    // (marché actif) ou par écoulement du temps (marché silencieux — voir _checkStaleCandle()).
    if (this._lastBegin !== null && this._lastBegin !== c.interval_begin){
      const prev = this._lastCandle;
      this._closedUpTo = this._lastBegin;   // anti double-clôture (timer + changement de bougie)
      this.onClosedCandle({
        open: prev.open, high: prev.high, low: prev.low, close: prev.close,
        volume: prev.volume,
        timestamp: Math.floor(new Date(prev.interval_begin).getTime()),
      }).catch(e => this.bot.pool.log('error', `[${this.bot.id}] ${this.symbol}: tick – ${e.message}`));
    }
    this._lastBegin = c.interval_begin;
    this._lastCandle = c;
    this.lastPrice = c.close;
  }

  /* FIX : clôture temporelle de la dernière bougie. Kraken ne pousse une nouvelle bougie que
     s'il y a un trade ; sur une paire calme (ou WS muet), la bougie courante restait ouverte
     indéfiniment. Un timer léger (10 s, unref) vérifie si interval_begin + durée + marge est
     dépassé → on clôture UNE seule fois (_closedUpTo empêche tout doublon avec la détection
     par interval_begin). */
  _startStaleTimer() {
    if (this._staleT) return;
    this._staleT = setInterval(() => this._checkStaleCandle(), 10000);
    if (typeof this._staleT.unref === 'function') this._staleT.unref();
  }

  _stopStaleTimer() {
    if (this._staleT) { clearInterval(this._staleT); this._staleT = null; }
  }

  _checkStaleCandle() {
    if (this.disabled || !this.started || this.bot.status === 'dead') return;
    const c = this._lastCandle;
    if (!c || !this._lastBegin || this._closedUpTo === c.interval_begin) return;
    const beginMs = new Date(c.interval_begin).getTime();
    if (!Number.isFinite(beginMs)) return;
    if (Date.now() < beginMs + intervalMs(this.interval) + CANDLE_CLOSE_GRACE_MS) return;
    this.onClosedCandle({
      open: c.open, high: c.high, low: c.low, close: c.close,
      volume: c.volume,
      timestamp: beginMs,
    }).catch(e => this.bot.pool.log('error', `[${this.bot.id}] ${this.symbol}: tick – ${e.message}`));
    this._closedUpTo = c.interval_begin;
  }

  setDisabled(disabled) {
    this.disabled = disabled;

    if (disabled) {
      clearInterval(this._pingT);
      this._stopStaleTimer();
      try { this.ws?.close(); } catch (_) {}
      this.ws = null;
    } else {
      // FIX : "if (!this.bot.status === 'dead')" → "!status" === 'dead' était toujours faux
      if (this.bot.status !== 'dead') { this.connectWs(); this._startStaleTimer(); }
    }
  }

  getState() {
    const ind = this.engine.get();
    const pos = this.bot.account.positions[this.symbol];
    const p = Number.isFinite(this.lastPrice) ? this.lastPrice : null;
    const upnl = pos && p ? (pos.direction === 'BUY' ? (p - pos.entryPrice) : (pos.entryPrice - p)) * pos.qty : 0;

    return {
      symbol: this.symbol,
      price: p == null ? null : rPx(p),
      timeframe: this.interval,
      ready: ind.ready,
      rsi: r2(ind.rsi),
      adx: r2(ind.adx),
      macdHist: Number((ind.macdHist || 0).toFixed(4)),
      atr: Number((ind.atr || 0).toFixed(4)),
      volRatio: ind.volRatio,
      position: pos ? { ...pos, upnl: r2(upnl) } : null,
      lastDecision: this.lastDecision,
      wsConnected: !!(this.ws && this.ws.readyState === 1),
      candles: this.chartCandles.slice(-240),
      equityHistory: this.eqHistory.slice(),
      eurRate: this.eurRate || 1,
    };
  }
}

class StrategyBot {
  constructor(id, strategyName, pool, opts = {}) {
    this.id = sanitizeId(id);
    this.strategyName = String(strategyName || 'strategy');
    this.pool = pool;

    this.config = normalizeStrategyConfig(opts.rawConfig || {}, pool.env);
    this.walletId = `wallet_${this.id}`;

    const balance = opts.account && Number.isFinite(opts.account.balance)
      ? num(opts.account.balance, 0)
      : num(this.config.budget, 0);

    this.status = opts.status || 'paused';
    this._keepPaused = toBool(opts.keepPaused, false);

    this.account = new BotAccount({
      id: this.id,
      walletId: this.walletId,
      balance,
      maxDrawdown: this.config.maxDrawdown,
      hooks: { save: () => pool.saveState() },
      executor: pool.executor,   // NOUVELLE LIGNE
    });

    if (opts.account) this.account.restore(opts.account);

    this.pairEngines = {};
    this.performanceHistory = [];
    this._lastEquity = null;
    this._perfTimer = null;
    this._wired = false;

    this.wireEvents();
  }

  wireEvents() {
    if (this._wired) return;
    this._wired = true;

    for (const ev of ['trade', 'log', 'risk-halt']) {
      this.account.on(ev, payload => {
        const p = ev === 'trade' ? { botId: this.id, ...payload } : payload;
        if (ev !== 'log') p.botId = this.id;
        this.pool.emit(ev, p);
      });
    }
  }

  canOpenNew() {
    return this.status === 'active';
  }

  strategyOpts() {
    const c = this.config;
    return {
      id: this.id,
      name: c.name,
      timeframe: c.timeframe,
      weights: c.weights,
      entryThreshold: c.entryThreshold,
      allowLong: c.allowLong,
      allowShort: c.allowShort,
      trendMinADX: c.trendMinADX,
      maxADXForMeanReversion: c.maxADXForMeanReversion,
      breakoutMinADX: c.breakoutMinADX,
      requireVolumeSpike: c.requireVolumeSpike,
      minVolumeRatio: c.minVolumeRatio,
    };
  }

  _lastPrices() {
    const prices = {};
    for (const [sym, pe] of Object.entries(this.pairEngines)) {
      const p = Number.isFinite(pe?.lastPrice) ? pe.lastPrice : this.account.positions[sym]?.entryPrice;
      if (Number.isFinite(p)) prices[sym] = p;
    }
    return prices;
  }

  equity() {
    return this.account.equity(this._lastPrices());
  }

  async start(opts = {}) {
    const pairs = this.config.pairs || [];
    const activate = opts.activate !== false && !this._keepPaused;

    for (const rawSymbol of pairs) {
      const sym = String(rawSymbol).trim().toUpperCase();
      if (!sym || this.pairEngines[sym]) continue;

      try {
        const pe = new PairEngine(sym, this);
        await pe.start();
        this.pairEngines[sym] = pe;
      } catch (e) {
        this.pool.log('error', `[${this.id}] ${sym}: démarrage feed échoué – ${e.message}`);
      }
    }

    if (Object.keys(this.pairEngines).length > 0) {
      this.status = activate ? 'active' : (this._keepPaused ? 'paused' : 'active');
    } else {
      this.status = 'paused';
      this.pool.log('warn', `[${this.id}] aucun feed actif – bot en pause`);
    }

    this.startPerformanceLoop();
    this.pool.saveState();
    return this.status === 'active';
  }

  stop(closeAll = false) {
    if (this.status === 'dead') return;

    this.status = 'paused';

    if (closeAll) {
      const prices = this._lastPrices();
      for (const sym of Object.keys(this.account.positions)) {
        const price = prices[sym] ?? this.account.positions[sym]?.entryPrice;
        if (Number.isFinite(price)) this.account.closePosition(sym, price, 'pause-utilisateur');
      }
    }

    this.pool.log('warn', `[${this.id}] bot mis en pause (closeAll=${!!closeAll})`);
    this.pool.saveState();
  }

  async resume() {
    if (this.status === 'dead') throw new Error(`bot ${this.id} est dead`);

    if (Object.keys(this.pairEngines).length === 0) {
      await this.start({ activate: true });
      return;
    }

    this.status = 'active';
    this.account.resetSafety(this.equity());

    for (const pe of Object.values(this.pairEngines)) {
      pe.setDisabled(false);
      await pe.resync();
    }

    this.startPerformanceLoop();
    this.pool.log('info', `[${this.id}] bot relancé`);
    this.pool.saveState();
  }

  /* FIX : die() n'est PAS asynchrone (corps 100 % synchrone) — le try/catch de removeBot
     l'entoure pour de vrai ; avant, un échec devenait une promesse rejetée non gérée
     (unhandled rejection) et removeBot transférait le capital alors que les positions
     n'avaient pas été liquidées. Les appelants (await child.die(...)) restent compatibles. */
  die(reason = 'suppression', closeAll = true) {
    if (this.status === 'dead') return;

    this.status = 'dead';

    if (closeAll) {
      const prices = this._lastPrices();
      for (const sym of Object.keys(this.account.positions)) {
        const price = prices[sym] ?? this.account.positions[sym]?.entryPrice;
        if (Number.isFinite(price)) this.account.closePosition(sym, price, `faillite-${reason}`);
      }
    }

    this._disconnectEngines();
    this.pool.log('warn', `[${this.id}] bot marqué dead (${reason})`);
    this.pool.saveState();
  }

  _disconnectEngines() {
    for (const pe of Object.values(this.pairEngines)) pe.setDisabled(true);
    clearInterval(this._perfTimer);
  }

  shutdownForProcess() {
    if (this.status === 'dead') return;
    this._disconnectEngines();
  }

  evaluatePerformanceNow() {
    const eq = this.equity();

    if (!Number.isFinite(this._lastEquity) || this._lastEquity <= 0) {
      this._lastEquity = eq;
      return 0;
    }

    const ret = (eq - this._lastEquity) / this._lastEquity;
    this._lastEquity = eq;

    this.performanceHistory.push(ret);
    if (this.performanceHistory.length > 200) this.performanceHistory.splice(0, this.performanceHistory.length - 200);

    return ret;
  }

  startPerformanceLoop() {
    clearInterval(this._perfTimer);
    if (this.status === 'dead') return;

    this.evaluatePerformanceNow();

    this._perfTimer = setInterval(() => {
      if (this.status !== 'dead') this.evaluatePerformanceNow();
    }, 30000);

    if (typeof this._perfTimer.unref === 'function') this._perfTimer.unref();
  }

  shouldFork() {
    const stats = computeBotStats(this);
    const fp = this.config.forkPolicy || {};

    const ratio = num(fp.ratio, 0.4);
    // FIX : minBotBalance vit au niveau config, pas dans forkPolicy — fp.minBotBalance était
    // toujours undefined → fallback silencieux à 30 (incohérent avec forkBot qui lisait bien config)
    const minBot = num(this.config.minBotBalance, 30);

    // FIX : le gate « stats.ready » (30 trades hardcodés) est supprimé — seul le seuil
    // configuré minTradesBeforeFork fait foi. Avant, l'auto-fork exigeait max(30, seuil)
    // alors que le fork manuel n'exigeait que le seuil → incohérence manuel/auto.
    if (stats.trades < num(fp.minTradesBeforeFork, 30)) return false;

    // Plafond de descendance par parent : nombre TOTAL de descendants sur la durée de vie
    // du bot — vivants ET supprimés, tous niveaux confondus (petits-enfants inclus). Un enfant
    // retiré ne libère PAS sa place. Comptage via liens de parenté persistés + convention d'ids
    // `<parent>_fork_<ts>` (voir BotPool.countDescendants).
    const maxChildren = num(fp.maxChildren, 5);
    if (this.pool && this.pool.countDescendants) {
      const descendants = this.pool.countDescendants(this.id);
      if (descendants >= maxChildren) return false;
    }

    const pfMin = num(fp.minProfitFactor, 1.2);
    if (Number.isFinite(stats.profitFactor) && stats.profitFactor <= pfMin) return false;

    if (!(stats.expectancy > 0)) return false;

    const maxDDForFork = num(fp.maxDrawdownPercentForFork, 15);
    if ((stats.maxDrawdownPercent || 0) > maxDDForFork) return false;

    const alloc = Math.floor(this.account.balance * ratio);
    return alloc >= minBot && this.account.balance - alloc >= minBot;
  }

  shouldDie() {
    const stats = computeBotStats(this);
    const dp = this.config.deathPolicy || {};

    // Exception faillite : un bot insolvable est retiré quel que soit son historique —
    // la faillite n'est pas un jugement de performance (choix documenté dans l'audit).
    if (this.account.equity() <= 1e-6) return true;

    // FIX : le gate « stats.ready » (30 trades hardcodés, issu du contexte fork) est supprimé —
    // seul deathPolicy.minTradesBeforeDie fait foi pour la mort automatique.
    if (stats.trades < num(dp.minTradesBeforeDie, 30)) return false;

    const pfMinKeep = num(dp.minProfitFactorToKeep, 0.9);
    if (Number.isFinite(stats.profitFactor) && stats.profitFactor < pfMinKeep) return true;

    if (stats.expectancy < -1) return true;

    const maxDDForDie = num(dp.maxDrawdownPercentForDie, 25);
    // FIX : le "return" ci-dessous était dupliqué juste après (ligne injoignable supprimée)
    return (stats.maxDrawdownPercent || 0) > maxDDForDie;
  }

  getBotData() {
    const stats = computeBotStats(this);
    const { closedTrades, ...metrics } = this.account.metrics || {};

    // Suivi de la mutation qui a créé ce bot (résultats observés post-fork, jamais
    // utilisés pour ajuster les seuils de fork/suppression).
    const lin = normalizeLineage(this.config.lineage);
    const mutation = (lin && this.pool) ? computeMutationResults(this, this.pool.bots.get(lin.parent) || null) : null;

    return {
      id: this.id,
      strategyName: this.strategyName,
      walletId: this.walletId,
      status: this.status,
      isRunning: this.status === 'active',
      haltedByRisk: this.account.haltedByRisk,
      balance: r2(this.account.balance),
      equity: r2(this.equity()),
      max_drawdown_percent: r2(this.account.maxDrawdownPercent),
      config: this.config,
      metrics: {
        ...metrics,
        wins: num(metrics.wins, 0),
        losses: num(metrics.losses, 0),
        totalProfit: r2(metrics.totalProfit),
        feesPaid: r2(metrics.feesPaid),
        avgWin: r2(metrics.avgWin),
        avgLoss: r2(metrics.avgLoss),
      },
      stats,
      mutation,
      performanceHistory: this.performanceHistory.slice(-10).map(x => Number(x.toFixed(5))),
      pairs: Object.values(this.pairEngines).map(pe => pe.getState()),
    };
  }
}

class BotPool extends EventEmitter {
  constructor(env = {}) {
    super();
    this.env = env;
    // Fichiers surchargeables via env (POOL_STATE_FILE / WALLETS_FILE) — isolation des tests
    this.wallets = new WalletManager(String(env.WALLETS_FILE || WALLETS_FILE));
    this.stateFile = String(env.POOL_STATE_FILE || POOL_STATE_FILE);

    this.bots = new Map();
    this.deadBots = {};

    this.treasuryBalance = num(env.INITIAL_BALANCE, 100);
    this.executionMode = String(env.EXECUTION_MODE ?? 'paper').toLowerCase();

    // Contrôle global des forks automatiques : défaut dépend du mode — activé en paper
    // (comportement historique), DÉSACTIVÉ par défaut en live (sécurité : on n'active jamais
    // silencieusement l'auto-fork sur un pool à argent réel). Ne bloque QUE les nouveaux
    // forks automatiques — bots existants et fork manuel intouchés. Un choix explicite
    // persisté (true OU false) est restauré tel quel par loadState(), jamais remplacé.
    // Module d'exécution réelle (Kraken) — null en paper ou si pas de clés API.
    this.executor = createKrakenExecutor(env);
    this.autoForkEnabled = this.executionMode !== 'live';

    // FIX : champ lu par PairEngine.connectWs() mais jamais déclaré (undefined)
    this.connected = false;   // état WS agrégé

    this._managementTimer = null;

    this.loadState();
  }

  log(level, msg) {
    const line = `${new Date().toISOString()} [${String(level).toUpperCase().padEnd(5)}] ${msg}`;
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);

    this.emit('log', { level, message: line, t: Date.now() });
  }

  // FIX : l'échec de sauvegarde n'est plus masqué silencieusement — il est journalisé
  // via this.log('error') (même format « [BotPool] saveState: », mais désormais aussi
  // dans le flux d'événements log visible dans l'UI) et retourné au caller. L'écriture
  // de pool_state.json est atomique (tmp + rename, voir writeJsonAtomic).
  saveState() {
    try {
      const bots = {};
      for (const [id, bot] of this.bots.entries()) {
        bots[id] = {
          id,
          strategyName: bot.strategyName,
          status: bot.status,
          config: bot.config,
          walletId: bot.walletId,
          account: bot.account.snapshot(),
          performanceHistory: bot.performanceHistory.slice(-50),
          updatedAt: Date.now(),
        };
      }

      const state = {
        savedAt: new Date().toISOString(),
        executionMode: this.executionMode,
        autoForkEnabled: this.autoForkEnabled,   // contrôle global des forks automatiques (persisté)
        treasuryBalance: r2(this.treasuryBalance),
        initialBalance: num(this.env.INITIAL_BALANCE, 100),
        deadBots: this.deadBots,
        bots,
      };

      writeJsonAtomic(this.stateFile, state);

      const walletEntries = {};
      for (const [id, bot] of this.bots.entries()) {
        walletEntries[bot.walletId] = {
          balance: r2(bot.account.balance),
          status: bot.status,
          botId: id,
          meta: { strategy: bot.strategyName, pairs: bot.config.pairs, timeframe: bot.config.timeframe },
        };
      }

      for (const [id, d] of Object.entries(this.deadBots)) {
        if (!d) continue;
        walletEntries[d.walletId || `wallet_${id}`] = {
          balance: r2(d.balance),
          status: 'dead',
          botId: id,
          meta: d.meta || {},
        };
      }

      // FIX : une écriture wallets.json échouée (détail déjà journalisé par WalletManager)
      // doit aussi faire échouer la sauvegarde globale — sinon l'état persisté est partiel.
      if (!this.wallets.setAll(walletEntries)) {
        throw new Error('écriture de wallets.json en échec');
      }

      return true;
    } catch (e) {
      this.log('error', `[BotPool] saveState: ${e.message}`);
      return false;
    }
  }

  loadState() {
    try {
      if (!fs.existsSync(this.stateFile)) return;

      const s = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (Number.isFinite(s.treasuryBalance)) this.treasuryBalance = num(s.treasuryBalance, this.treasuryBalance);
      if (s.deadBots && typeof s.deadBots === 'object') this.deadBots = s.deadBots;

      // Contrôle global des forks automatiques : lu depuis l'état persisté (défaut dépend du mode).
      if (typeof s.autoForkEnabled === 'boolean') this.autoForkEnabled = s.autoForkEnabled;

      // ── Migration du contrôle GLOBAL — séparée de la migration des réglages individuels. ──
      // État antérieur à la fonctionnalité → pas de champ autoForkEnabled : le défaut dépend
      // du mode — paper : activé (comportement historique) ; live : DÉSACTIVÉ par sécurité
      // (on n'active jamais silencieusement l'auto-fork sur un pool à argent réel). Si le
      // champ est PRÉSENT, sa valeur — true OU false — est JAMAIS modifiée par la migration :
      // un global false persisté reste false et continue de bloquer tous les auto-forks.
      const needsGlobalAutoForkMigration = !('autoForkEnabled' in s);

      // ── Migration des réglages INDIVIDUELS — séparée du contrôle global, tous modes. ──
      // S'applique QUE le champ global soit présent ou absent. Classification sur l'état BRUT :
      //   • booléen persisté (true OU false) → choix explicite : conservé tel quel, jamais réécrit ;
      //   • clé « enabled » absente          → défaut individuel existant selon le mode — activé en
      //     paper (comportement historique), NON activé en live (jamais d'auto-fork implicite) ;
      //   • clé présente mais valeur non booléenne (null, chaîne, nombre…) → donnée invalide, PAS un
      //     choix explicite : défaut sûr du mode (activé paper / désactivé live) + journalisation.
      // Le contrôle global n'est JAMAIS touché ici : un global false reste false et bloque tous les
      // auto-forks, même si des bots dont le réglage individuel était absent sont initialisés à true.

      // La config en mémoire est déjà normalisée : normalizeStrategyConfig matérialise
      // forkPolicy.enabled en booléen (toBool), donc « false explicite persisté », « champ absent »
      // et « valeur malformée » sont indiscernables sur le bot construit. Seule la lecture du JSON
      // brut permet de trancher → capture AVANT construction des bots.
      const autoForkSettingAbsent = new Set();    // ids sans clé « enabled » dans le JSON brut
      const autoForkSettingInvalid = new Map();   // id → libellé du type de la valeur non booléenne

      const bots = s.bots || {};
      for (const [id, entry] of Object.entries(bots)) {
        if (!entry) continue;

        const rawCfg = (entry.config && typeof entry.config === 'object') ? entry.config : null;
        const rawFp = (rawCfg && rawCfg.forkPolicy && typeof rawCfg.forkPolicy === 'object') ? rawCfg.forkPolicy : null;
        if (rawFp && Object.prototype.hasOwnProperty.call(rawFp, 'enabled')) {
          // Seule une valeur JSON booléenne (true OU false) est un choix explicite. Toute autre
          // forme (null, chaîne, nombre…) est de la donnée invalide → défaut sûr du mode + log.
          if (typeof rawFp.enabled !== 'boolean') {
            autoForkSettingInvalid.set(id, rawFp.enabled === null ? 'null' : typeof rawFp.enabled);
          }
        } else {
          autoForkSettingAbsent.add(id);   // pas de choix explicite → défaut individuel du mode
        }

        // FIX : un bot « dead » persisté dans la map est un état intermédiaire (crash pendant
        // removeBot ou le rollback d'un fork). Son capital doit être restitué selon sa politique
        // onDeathTransfer persistée — sinon il serait perdu silencieusement au rechargement.
        if (entry.status === 'dead') {
          const bal = Number(entry.account && entry.account.balance);
          if (Number.isFinite(bal) && bal > 0) {
            const transfer = String((entry.config && entry.config.onDeathTransfer) || 'treasury').toLowerCase();
            if (transfer === 'treasury') {
              this.treasuryBalance += bal;
            } else if (!this.deadBots[id]) {
              this.deadBots[id] = {
                id,
                walletId: entry.walletId || `wallet_${id}`,
                balance: r2(bal),
                status: 'dead',
                reason: 'reprise après état intermédiaire (crash)',
                at: Date.now(),
                // Lien de parenté persisté : ce descendant supprimé compte dans le plafond
                // maxChildren du parent (durée de vie) — voir countDescendants(). Le bot n'est
                // pas encore dans this.bots ici → convention d'ids + hint lineage de l'entrée.
                parent: this._directParentOf(id, (entry.config && typeof entry.config === 'object') ? entry.config.lineage : null),
                meta: { strategy: entry.strategyName || 'strategy', recoveredFromCrashState: true },
              };
            }
          }
          continue;
        }

        try {
          const bot = new StrategyBot(id, entry.strategyName || 'strategy', this, {
            rawConfig: entry.config,
            account: entry.account,
            status: entry.status || 'paused',
            keepPaused: entry.status === 'paused',
          });
          this.bots.set(id, bot);
        } catch (e) {
          this.log('error', `[BotPool] échec chargement bot ${id}: ${e.message}`);
        }
      }

      // ── Application des deux migrations (séparées, idempotentes). ──
      if (needsGlobalAutoForkMigration) {
        if (this.executionMode === 'live') {
          this.autoForkEnabled = false;   // défaut live : jamais d'auto-fork silencieux sur argent réel
          this.log('info', `[pool] migration auto-fork : champ global absent → contrôle désactivé par défaut (mode live)`);
        } else {
          this.log('info', `[pool] migration auto-fork : champ global absent → contrôle activé par défaut (mode paper)`);
        }
      }

      let individualMigrated = 0;   // réglage absent → défaut individuel appliqué
      if (this.bots.size > 0) {
        const safeDefault = this.executionMode !== 'live';   // paper : activé ; live : désactivé
        for (const b of this.bots.values()) {
          if (!b.config.forkPolicy) b.config.forkPolicy = {};

          if (autoForkSettingInvalid.has(b.id)) {
            // Donnée malformée dans la sauvegarde : PAS un choix explicite → défaut sûr du mode.
            // Journalisation claire SANS exposer le contenu de la valeur (type seul, pas de secret).
            b.config.forkPolicy.enabled = safeDefault;
            this.log('warn', `[pool] migration auto-fork : bot ${b.id} — forkPolicy.enabled invalide dans l'état sauvegardé (valeur non booléenne : ${autoForkSettingInvalid.get(b.id)}) → défaut sûr appliqué (${safeDefault ? 'activé' : 'désactivé'}, mode ${this.executionMode})`);
            continue;
          }

          // Choix explicite persisté dans le JSON brut (true OU false) : conservé tel quel, jamais réécrit.
          if (!autoForkSettingAbsent.has(b.id)) continue;
          b.config.forkPolicy.enabled = safeDefault;   // paper : activé ; live : non activé
          individualMigrated++;
        }
        if (individualMigrated > 0) {
          this.log('info', `[pool] migration auto-fork : ${individualMigrated} bot(s) sans réglage explicite → ${safeDefault ? 'fork automatique activé individuellement' : 'auto-fork non activé par défaut'} (mode ${this.executionMode}) — contrôle global inchangé (${this.autoForkEnabled ? 'ON' : 'OFF'})`);
        }
      }

      // Migration des agrégats de fenêtre : un état antérieur à la fonctionnalité ne porte
      // pas de forkAggregates → amorçage idempotent depuis le détail persisté (500 derniers
      // trades). Les trades évincés du détail AVANT la migration ne sont PAS reconstruits :
      // l'entrée est marquée `partial` et les statistiques historiques sont signalées comme
      // partielles (commençant à la migration) — jamais de fausse précision. Déterministe
      // depuis closedTrades : un crash avant sauvegarde ré-amorce exactement le même état.
      for (const b of this.bots.values()) {
        const lin = normalizeLineage(b.config.lineage);
        if (lin && lin.history.length) {
          seedForkAggregate(b.account, Number(lin.history[lin.history.length - 1].at));   // sa propre fenêtre de création
        }
        for (const d of this.bots.values()) {
          if (d.id === b.id) continue;
          const dLin = normalizeLineage(d.config.lineage || null);
          if (!dLin || !dLin.history.length) continue;
          if (this._directParentOf(d.id, d.config.lineage || null) !== b.id) continue;   // enfants directs uniquement
          seedForkAggregate(b.account, Number(dLin.history[dLin.history.length - 1].at));   // fenêtre ouverte par son enfant
        }
      }

      if ((this.bots.size > 0) || needsGlobalAutoForkMigration) this.saveState();
    } catch (e) {
      console.warn('[BotPool] loadState:', e.message);
    }
  }

  // Contrôle global des forks automatiques (dashboard). Persistance via saveState().
  // FIX : si la persistance échoue, l'état mémoire est RESTAURÉ à la valeur précédente —
  // mémoire et disque ne doivent jamais diverger (sinon un redémarrage « annulerait »
  // silencieusement une bascule que le dashboard croyait persistée). Retourne false pour
  // que l'appelant (route API) réponde par une erreur explicite au lieu d'un succès trompeur.
  setAutoForkEnabled(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('autoForkEnabled : booléen requis');
    const previous = this.autoForkEnabled;
    this.autoForkEnabled = enabled;
    const ok = this.saveState();
    if (!ok) {
      // Rollback : le disque n'a pas bougé → rétablir la valeur précédente en mémoire.
      this.autoForkEnabled = previous;
      this.log('error', `[pool] contrôle auto-fork : persistance en échec — état restauré (${previous ? 'ACTIVÉ' : 'DÉSACTIVÉ'})`);
    } else {
      // Journalisé seulement après succès : une bascule ratée ne laisse pas de log « ACTIVÉ/DÉSACTIVÉ » trompeur.
      this.log('info', `[pool] contrôle global des forks automatiques : ${enabled ? 'ACTIVÉ' : 'DÉSACTIVÉ'} — bots existants et fork manuel non affectés`);
    }
    return ok;
  }

  // Contrôle INDIVIDUEL des forks automatiques pour UN bot (dashboard). Persistance via
  // saveState() — même pattern que setAutoForkEnabled() : si l'écriture échoue, la valeur
  // précédente est restaurée en mémoire (mémoire et disque ne divergent jamais) et une erreur
  // explicite est retournée pour que la route API réponde par un échec au lieu d'un succès.
  // Indépendant du contrôle global (arrêt d'urgence) : celui-ci ne modifie JAMAIS les réglages
  // individuels, et une désactivation individuelle persiste — jamais réactivée par défaut,
  // migration ou bascule globale.
  setAutoForkEnabledForBot(botId, enabled) {
    if (typeof enabled !== 'boolean') throw new Error('enabled : booléen requis');
    const bot = this.bots.get(sanitizeId(botId));
    if (!bot || bot.status === 'dead') return { ok: false, error: 'bot introuvable ou dead' };

    const previous = toBool(bot.config.forkPolicy?.enabled, true);
    if (!bot.config.forkPolicy) bot.config.forkPolicy = {};
    bot.config.forkPolicy.enabled = enabled;
    const ok = this.saveState();
    if (!ok) {
      // Rollback : le disque n'a pas bougé → rétablir la valeur précédente en mémoire.
      bot.config.forkPolicy.enabled = previous;
      this.log('error', `[pool] auto-fork individuel ${bot.id} : persistance en échec — état restauré (${previous ? 'ACTIVÉ' : 'DÉSACTIVÉ'})`);
    } else {
      // Journalisé seulement après succès (même règle que le contrôle global).
      this.log('info', `[pool] auto-fork individuel ${bot.id} : ${enabled ? 'ACTIVÉ' : 'DÉSACTIVÉ'} — indépendant du contrôle global (${this.autoForkEnabled ? 'ON' : 'OFF'})`);
    }
    return ok ? { ok: true, id: bot.id, enabled } : { ok: false, error: 'échec de sauvegarde — état non persisté, valeur précédente restaurée en mémoire' };
  }

  // ── Liens de parenté & comptage de descendance (plafond maxChildren en durée de vie) ──
  // Résout le parent DIRECT d'un bot :
  // 1) convention d'ids `<parent>_fork_<ts>` — l'id est généré depuis le vrai parent et ne
  //    change jamais → toujours fiable quand la forme correspond. Match glouton : seul le
  //    DERNIER segment `_fork_<chiffres>` est retiré, donc un petit-enfant `a_fork_1_fork_2`
  //    résout vers `a_fork_1` (son parent direct), pas vers `a`.
  // 2) sinon lien explicite persisté : hint fourni (config.lineage de l'entrée brute au
  //    chargement), lineage.parent du bot en mémoire, ou champ parent d'un record deadBots.
  //    Couvre les ids tronqués par sanitizeId (>80 car.) qui ne matchent plus la convention.
  // Retourne null pour un bot racine (jamais forké).
  _directParentOf(id, lineageHint = null) {
    const m = /^(.+)_fork_\d+$/.exec(String(id || ''));
    if (m) return m[1];
    const lp = lineageHint?.parent ?? this.bots.get(id)?.config?.lineage?.parent ?? this.deadBots[id]?.parent;
    return typeof lp === 'string' && lp.length > 0 ? lp : null;
  }

  // Nombre TOTAL de descendants d'un bot sur sa durée de vie : vivants (this.bots) ET
  // supprimés (this.deadBots), tous niveaux confondus (petits-enfants inclus). Un descendant
  // retiré ne libère PAS sa place — c'est le sémantique « lifetime » du plafond maxChildren.
  countDescendants(parentId) {
    const allIds = [...new Set([...this.bots.keys(), ...Object.keys(this.deadBots)])];
    // Parent direct de chaque id connu, résolu une seule fois par appel.
    const parentOf = new Map();
    for (const id of allIds) {
      parentOf.set(id, this._directParentOf(id, this.bots.get(id)?.config?.lineage || null));
    }
    let total = 0;
    const seen = new Set([parentId]);   // garde anti-cycle (ids corrompus / boucles théoriques)
    const queue = [parentId];
    while (queue.length) {
      const cur = queue.shift();
      for (const id of allIds) {
        if (!seen.has(id) && parentOf.get(id) === cur) {
          seen.add(id);
          total++;
          queue.push(id);
        }
      }
    }
    return total;
  }

  createBot(id, strategyName, config = {}, opts = {}) {
    id = sanitizeId(id);

    if (this.bots.has(id)) throw new Error(`bot ${id} existe déjà`);

    // Réglage individuel par défaut : un bot créé SANS choix explicite de forkPolicy.enabled
    // reçoit le défaut du MODE — activé en paper (comportement historique), désactivé en live
    // (sécurité : jamais d'auto-fork implicite sur argent réel, cohérent avec la migration au
    // chargement et le défaut global live). Il ne forke simplement pas tant que le contrôle
    // global reste OFF ; le réglage individuel n'est jamais modifié par celui-ci. Un choix
    // explicite (true OU false) est toujours conservé — jamais écrasé ici, ni à la migration
    // d'un ancien état. Les enfants de forks passent par cette même méthode avec le forkPolicy
    // explicite du parent copié → ils héritent du choix du parent.
    const rawFp = (config && typeof config === 'object' && config.forkPolicy && typeof config.forkPolicy === 'object') ? config.forkPolicy : null;
    if (!rawFp || !Object.prototype.hasOwnProperty.call(rawFp, 'enabled')) {
      const defaultEnabled = this.executionMode !== 'live';   // paper : activé ; live : désactivé
      config = { ...config, forkPolicy: { ...(rawFp || {}), enabled: defaultEnabled } };
    }

    const preview = normalizeStrategyConfig(config, this.env);
    const budget = num(preview.budget, 0);
    if (!(budget > 0)) throw new Error('budget bot invalide');

    const deductFromTreasury = toBool(opts.deductFromTreasury, true);
    if (deductFromTreasury && budget > this.treasuryBalance + 1e-9) {
      throw new Error(`trésorerie insuffisante: demandé ${r2(budget)}, disponible ${r2(this.treasuryBalance)}`);
    }

    const bot = new StrategyBot(id, strategyName, this, { rawConfig: config, status: 'paused' });
    this.bots.set(id, bot);

    if (deductFromTreasury) {
      this.treasuryBalance = Math.max(0, this.treasuryBalance - budget);
    }

    return bot;
  }

  async addBot(id, strategyName, config = {}) {
    const bot = this.createBot(id, strategyName, config, { deductFromTreasury: true });
    await this._startBot(bot);
    return bot.getBotData();
  }

  async _startBot(bot) {
    if (bot.status === 'dead') throw new Error(`bot ${bot.id} est dead`);
    const ok = await bot.start({ activate: !bot._keepPaused });
    return ok;
  }

  forkBot(parentId, ratioRaw = null, opts = {}) {
    const parent = this.bots.get(sanitizeId(parentId));
    if (!parent || parent.status === 'dead') throw new Error('bot parent introuvable ou dead');

    const force = toBool(opts.force, false);
    // FIX : ratio borné à [0.05, 0.95] comme updateForkRatio() — avant, un ratio hors bornes
    // passé en paramètre (API/manuel) pouvait allouer 100 % du solde parent ou ~0 %.
    const ratio = Math.min(0.95, Math.max(0.05, num(ratioRaw ?? parent.config.forkPolicy?.ratio, 0.4)));
    const minBot = num(parent.config.minBotBalance, 30);

    if (!force) {
      const stats = computeBotStats(parent);
      const fp = parent.config.forkPolicy || {};

      if (stats.trades < num(fp.minTradesBeforeFork, 30)) {
        return { ok: false, error: `fork refusé: trades insuffisants (${stats.trades} < ${num(fp.minTradesBeforeFork, 30)})` };
      }

      const pfMin = num(fp.minProfitFactor, 1.2);
      if (Number.isFinite(stats.profitFactor) && stats.profitFactor <= pfMin) {
        return { ok: false, error: `fork refusé: profit factor insuffisant (${stats.profitFactor.toFixed(2)} ≤ ${pfMin})` };
      }

      if (!(stats.expectancy > 0)) {
        return { ok: false, error: 'fork refusé: expectancy non positive' };
      }

      const maxDDForFork = num(fp.maxDrawdownPercentForFork, 15);
      if ((stats.maxDrawdownPercent || 0) > maxDDForFork) {
        return { ok: false, error: `fork refusé: drawdown trop élevé (${stats.maxDrawdownPercent}% > ${maxDDForFork}%)` };
      }

      const maxChildren = num(fp.maxChildren, 5);
      // Durée de vie : vivants (this.bots) + supprimés (this.deadBots), petits-enfants inclus.
      // La suppression d'un descendant ne libère pas sa place dans le plafond.
      const descendantsCount = this.countDescendants(parent.id);
      if (descendantsCount >= maxChildren) {
        return { ok: false, error: `fork refusé: descendance maximale atteinte (${descendantsCount}/${maxChildren})` };
      }
    }

    const alloc = Math.floor(parent.account.balance * ratio);
    const remaining = parent.account.balance - alloc;

    if (!(alloc >= minBot) || !(remaining >= minBot)) {
      return { ok: false, error: `budget fork insuffisant (child=${r2(alloc)}, restant=${r2(remaining)}, min=${minBot})` };
    }

    // Re-vérification juste avant la mutation : le contrôle global peut avoir été désactivé
    // pendant que cette vérification automatique était en cours (course condition).
    if (toBool(opts.auto, false) && !this.autoForkEnabled) {
      return { ok: false, error: 'fork refusé : contrôle global des forks automatiques désactivé' };
    }

    const previousBalance = parent.account.balance;
    let child = null;
    let forkTs = 0;   // timestamp de la fenêtre d'évaluation ouverte par ce fork (agrégats)

    try {
      // FIX : l'enfant est créé en mémoire AVANT le débit du parent — chaque état persisté
      // (parent débité + enfant présent dans la map) est cohérent en capital. Avant, un crash
      // entre « sauvegarde du débit » et « création de l'enfant » perdait `alloc` au rechargement.
      const newId = sanitizeId(`${parent.id}_fork_${Date.now()}`);
      // FIX : copie profonde des objets imbriqués — le child ne doit pas partager
      // weights/forkPolicy/deathPolicy avec le parent (sinon updateForkRatio/updateBotConfig
      // sur l'un mutait silencieusement la config de l'autre).
      const childConfig = {
        ...parent.config,
        budget: alloc,
        weights: { ...(parent.config.weights || {}) },
        pairs: [...(parent.config.pairs || [])],                       // FIX aliasing : array partagée parent/child
        evolution: { ...(parent.config.evolution || {}) },             // FIX aliasing : objet partagé parent/child
        forkPolicy: { ...(parent.config.forkPolicy || {}) },
        deathPolicy: { ...(parent.config.deathPolicy || {}) },
        ...(parent.config.lineage ? { lineage: { ...parent.config.lineage } } : {}),  // FIX aliasing : idem
      };

      // Optimisation génétique : mutation d'UN SEUL gène au fork (règle stricte), bornes
      // respectées, plafonds de sécurité et budget intouchés. L'historique des mutations est
      // APPENDU — les générations précédentes ne sont jamais écrasées.
      if (toBool(parent.config.evolution?.enabled, true) && opts.mutate !== false) {
        const m = mutateConfig(parent.config);
        Object.assign(childConfig, m.genes);   // genes partiels → budget/forkPolicy/deathPolicy préservés
        const c = m.changes[0];                 // exactement un gène (invariant de mutateConfig)
        const entry = {
          parent: parent.id,
          generation: num(parent.config.lineage?.generation, 0) + 1,
          at: Date.now(),
          param: c.key, from: c.from, to: c.to, delta: +(c.to - c.from).toFixed(6),
          // Soldes de départ de la fenêtre d'évaluation (drawdown % comparable enfant/parent).
          startBalances: { parent: r2(parent.account.balance - alloc), child: r2(alloc) },
        };
        const prev = normalizeLineage(parent.config.lineage);
        childConfig.lineage = { ...entry, mutated: true, history: [...(prev ? prev.history : []), entry] };
        this.log('info', `[pool] mutation ${parent.id} → ${newId} : ${c.key} ${c.from}→${c.to}`);
      } else {
        // Lien de parenté explicite persisté même SANS mutation (évolution désactivée ou
        // mutate === false) : l'enfant documente son VRAI parent, champs de mutation nuls.
        // Avant, un enfant non muté héritait d'une copie du lineage DU PARENT — qui pouvait
        // revendiquer le grand-parent comme parent (artefact legacy). Ce lien explicite est la
        // source de secours de BotPool._directParentOf() quand l'id ne matche plus la
        // convention `<parent>_fork_<ts>` (ids tronqués par sanitizeId).
        const entry = {
          parent: parent.id,
          generation: num(parent.config.lineage?.generation, 0) + 1,
          at: Date.now(),
          param: null, from: null, to: null, delta: null,
          startBalances: { parent: r2(parent.account.balance - alloc), child: r2(alloc) },
        };
        const prev = normalizeLineage(parent.config.lineage);
        childConfig.lineage = { ...entry, mutated: false, history: [...(prev ? prev.history : []), entry] };
      }

      forkTs = Number(childConfig.lineage?.at) || 0;

      child = this.createBot(newId, parent.strategyName, childConfig, { deductFromTreasury: false });

      // Fenêtre d'évaluation post-fork : agrégats incrémentaux ouverts sur le PARENT et
      // l'ENFANT (bornés — une entrée par fork), persistés dans la sauvegarde unique ci-dessous.
      if (forkTs > 0) {
        registerForkAggregate(parent.account, forkTs);
        registerForkAggregate(child.account, forkTs);
      }

      // Sauvegarde unique cohérente : parent débité + enfant présent dans la map.
      parent.account.balance = remaining;
      this.saveState();

      const ok = this._startBot(child).then(() => true).catch(e => {
        this.log('error', `[pool] démarrage child ${child.id}: ${e.message}`);
        return false;
      });

      const check = async () => {
        const started = await ok;
        if (!started) {
          // FIX : rollback sans transfert en trésorerie. removeBot() aurait transféré le solde
          // du child (alloc) vers la trésorerie pendant que le parent est restauré à
          // previousBalance → capital total dupliqué de `alloc`.
          // FIX : rollback crash-safe — l'enfant est retiré de la map et le solde du parent
          // restauré AVANT child.die() (dont le hook saveState écrit un état intermédiaire).
          // loadState saute les bots « dead » sans restituer leur capital : si un snapshot
          // laissait l'enfant dead dans la map avec son solde `alloc`, un crash entre les deux
          // sauvegardes ferait perdre ce capital au rechargement.
          this.bots.delete(child.id);
          parent.account.balance = previousBalance;
          if (forkTs > 0) removeForkAggregate(parent.account, forkTs);   // fenêtre orpheline → retirée
          try { await child.die('fork-annulé', true); } catch (e2) { this.log('error', `[pool] die ${child.id}: ${e2.message}`); }
          this.saveState();
          return { ok: false, error: 'aucun feed démarré pour le bot forké' };
        }

        this.log('info', `[pool] fork ${parent.id} → ${child.id} (child=${r2(alloc)}, parent restant=${r2(parent.account.balance)})`);
        this.saveState();
        return { ok: true, id: child.id };
      };

      return check();
    } catch (e) {
      // Si l'enfant a déjà été créé en mémoire, il est retiré avant la sauvegarde de restauration → état cohérent.
      parent.account.balance = previousBalance;
      if (child) this.bots.delete(child.id);
      if (forkTs > 0) removeForkAggregate(parent.account, forkTs);   // fenêtre orpheline → retirée
      this.saveState();
      throw e;
    }
  }

  removeBot(id, opts = {}) {
    id = sanitizeId(id);
    const bot = this.bots.get(id);
    if (!bot) return { ok: false, error: 'bot introuvable' };

    // FIX : opts.closeAll était ignoré (true codé en dur) — respecté maintenant, défaut true (sûr).
    const closeAll = opts.closeAll !== false;

    try {
      bot.die('suppression', closeAll);
    } catch (e) {
      // die() est synchrone : le catch attrape vraiment. Le bot est marqué 'dead' en tête de
      // die(), donc même si la liquidation échoue en partie on continue la remise du capital
      // (sinon les fonds seraient perdus) — l'erreur est logguée pour visibilité.
      this.log('error', `[pool] die ${id}: ${e.message}`);
    }

    const transfer = String(bot.config.onDeathTransfer || 'treasury').toLowerCase();
    const balanceAtDeath = r2(bot.account.balance);

    let deadRecord = {
      id,
      walletId: bot.walletId,
      balance: 0,
      status: 'dead',
      reason: 'suppression',
      at: Date.now(),
      // Lien de parenté persisté : un descendant supprimé compte toujours dans le plafond
      // maxChildren du parent (sémantique durée de vie) — voir countDescendants(). Le bot est
      // encore dans this.bots ici (die() ne supprime pas), mais on passe le hint lineage au cas où.
      parent: this._directParentOf(id, bot.config.lineage || null),
      meta: { strategy: bot.strategyName, pairs: bot.config.pairs, timeframe: bot.config.timeframe },
    };

    if (transfer === 'treasury') {
      this.treasuryBalance += bot.account.balance;
      deadRecord.meta.transferredToTreasury = true;
      deadRecord.meta.balanceAtDeath = balanceAtDeath;
    } else {
      deadRecord.balance = balanceAtDeath;
      // VISIBILITÉ : sans ceci, un solde « wallet » partait dans deadBots sans aucun log.
      // Le capital est bien conservé (compté dans le total), mais l'utilisateur n'était pas
      // prévenu que les fonds ne remontent pas en trésorerie.
      this.log('warn', `[pool] ${id} : solde de ${balanceAtDeath} $ conservé dans le record dead (onDeathTransfer='${transfer}', non remonté en trésorerie)`);
    }

    this.deadBots[id] = deadRecord;
    this.bots.delete(id);
    this.saveState();

    return { ok: true, id };
  }

  startManagement() {
    if (this._managementTimer) return;

    this.log('info', '[pool] management démarré');

    const tick = async () => {
      try {
        await this.manageOnce();
      } catch (e) {
        this.log('error', `[pool] manageOnce: ${e.message}`);
      } finally {
        this._managementTimer = setTimeout(tick, 60000);
        if (typeof this._managementTimer.unref === 'function') this._managementTimer.unref();
      };
    };

    this._managementTimer = setTimeout(tick, 5000);
    if (typeof this._managementTimer.unref === 'function') this._managementTimer.unref();
  }

  stopManagement() {
    clearTimeout(this._managementTimer);
    this._managementTimer = null;
    this.log('info', '[pool] management arrêté');
  }

  async manageOnce() {
    const entries = Array.from(this.bots.entries());

    for (const [id, bot] of entries) {
      if (!this.bots.has(id) || bot.status === 'dead') continue;

      try {
        const fp = bot.config.forkPolicy || {};
        // Contrôle global (dashboard) ET politique par-bot : les deux doivent être actifs.
        if (this.autoForkEnabled && fp.enabled && bot.status === 'active' && bot.shouldFork()) {
          this.log('info', `[pool] auto-fork demandé pour ${id}`);
          const res = await this.forkBot(id, fp.ratio, { force: false, auto: true });
          if (!res.ok) this.log('warn', `[pool] auto-fork ${id}: ${res.error}`);
        } else {
          const dp = bot.config.deathPolicy || {};
          if (dp.enabled && bot.shouldDie()) {
            this.log('warn', `[pool] auto-die pour ${id}`);
            this.removeBot(id, { closeAll: true });
          }
        }
      } catch (e) {
        this.log('error', `[pool] gestion ${id}: ${e.message}`);
      }
    }
  }

  /* FIX : l'ancienne BotPool.getState() était un copier-coller du CryptoBot de server.js
     (this.pool / this.metrics / this.pairs inexistants ici) et fermait la classe trop tôt. */
  getState() {
    return {
      savedAt: new Date().toISOString(),
      executionMode: this.executionMode,
      autoForkEnabled: this.autoForkEnabled,   // contrôle global des forks automatiques (lecture seule)
      treasuryBalance: r2(this.treasuryBalance),
      deadBots: { ...this.deadBots },
      bots: Object.fromEntries(Array.from(this.bots.entries()).map(([id, b]) => [id, b.getBotData()])),
    };
  }

  updateForkRatio(botId, ratioRaw) {
    const bot = this.bots.get(sanitizeId(botId));
    if (!bot) return false;

    const r = num(ratioRaw, NaN);
    if (!(r > 0 && r <= 1)) return false;

    // FIX : garde anti-undefined — un bot rechargé avec une config sans forkPolicy (état
    // persisté ancien ou main-tenu à la main) plantait sur `forkPolicy.ratio = …`.
    if (!bot.config.forkPolicy || typeof bot.config.forkPolicy !== 'object') bot.config.forkPolicy = {};
    bot.config.forkPolicy.ratio = Math.min(0.95, Math.max(0.05, r));
    this.saveState();
    return true;
  }

  updateBotConfig(botId, patch = {}) {
    const bot = this.bots.get(sanitizeId(botId));
    if (!bot) return false;

    let changed = false;

    for (const key of [
      'riskPerTrade', 'stopLossATRMult', 'minStopPercent', 'riskReward',
      'trailingATRMult', 'maxLeverage', 'maxPositions', 'cooldownMs',
      'entryThreshold', 'trendMinADX', 'maxADXForMeanReversion',
      'breakoutMinADX', 'minVolumeRatio', 'maxDrawdown'
    ]) {
      if (patch[key] === undefined) continue;

      const v = num(patch[key], NaN);
      if (!Number.isFinite(v)) continue;

      bot.config[key] = v;
      changed = true;
    }

    if (typeof patch.requireVolumeSpike === 'boolean') {
      bot.config.requireVolumeSpike = patch.requireVolumeSpike;
      changed = true;
    }

    if (patch.weights && typeof patch.weights === 'object') {
      for (const k of Object.keys(DEFAULT_WEIGHTS)) {
        const w = num(patch.weights[k], NaN);
        if (Number.isFinite(w) && w >= 0 && w <= 1) {
          bot.config.weights[k] = w;
          changed = true;
        }
      }
    }

    if (changed) this.saveState();
    return changed;
  }
}

/* ──────────────────────────────────────────────────────────────
   CryptoBot — orchestrateur de niveau supérieur.
   FIX : le fichier fourni contenait ici une classe dupliquée et corrompue
   (méthodes "{ ... }", paramètres "...", références à pick/fmtUsd/deriveSignal…).
   Version propre : agrège le pool réel, historise l'équité, émet "state".
   ────────────────────────────────────────────────────────────── */
class CryptoBot extends EventEmitter {
  constructor(env = {}) {
    super();
    this.env = env;
    this.executionMode = String(env.EXECUTION_MODE ?? 'paper').toLowerCase();

    this.pool = new BotPool(env);
    this.isRunning = true;

    this.eqHistory = [];   // [{t, v}] — fenêtre glissante 120 pts (drawdown / courbes)
    this.peakEquity = 0;
    this._tick = null;

    for (const ev of ['log', 'trade', 'risk-halt']) {
      this.pool.on(ev, payload => this.emit(ev, payload));
    }
  }

  log(level, msg) {
    this.pool.log(level, msg);
  }

  _totalEquity() {
    let e = 0;
    for (const b of this.pool.bots.values()) e += Number(b.equity()) || 0;
    return r2(e);
  }

  _aggregateMetrics() {
    const m = { trades: 0, wins: 0, losses: 0, totalProfit: 0, feesPaid: 0, avgWin: 0, avgLoss: 0 };
    let sumW = 0, sumL = 0;
    for (const b of this.pool.bots.values()) {
      const a = b.account; if (!a) continue;
      m.wins += Number(a.metrics.wins) || 0;
      m.losses += Number(a.metrics.losses) || 0;
      sumW += (Number(a.metrics.avgWin) || 0) * (Number(a.metrics.wins) || 0);
      sumL += Math.abs(Number(a.metrics.avgLoss) || 0) * (Number(a.metrics.losses) || 0);
      m.totalProfit = r2(m.totalProfit + (Number(a.metrics.totalProfit) || 0));
      m.feesPaid = r2(m.feesPaid + (Number(a.metrics.feesPaid) || 0));
    }
    m.trades = m.wins + m.losses;
    // FIX : la barre de stats du front lit avgWin/avgLoss — agrégés depuis les métriques par bot
    m.avgWin = m.wins ? r2(sumW / m.wins) : 0;
    m.avgLoss = m.losses ? -r2(sumL / m.losses) : 0;
    return m;
  }

  async init() {
    this.pool.log('info', `🚀 CryptoBot démarré | mode=${this.executionMode} | trésorerie=${r2(this.pool.treasuryBalance)}`);

    if (this.pool.bots.size === 0) {
      await this.bootstrapDefaultBots();
    }

    for (const [id, bot] of Array.from(this.pool.bots.entries())) {
      if (bot.status === 'dead') continue;

      try {
        const ok = await this.pool._startBot(bot);
        if (!ok) this.pool.log('warn', `[init] bot ${id} démarré en pause`);
      } catch (e) {
        this.pool.log('error', `[init] démarrage bot ${id}: ${e.message}`);
      }
    }

    this.pool.startManagement();
    this.startLoop();
    this.pushState();
  }

  async _safeAddBot(id, name, config) {
    try {
      const data = await this.pool.addBot(id, name, config);
      this.pool.log('info', `[bootstrap] bot ${id} créé (budget=${r2(data.balance)})`);
      return true;
    } catch (e) {
      this.pool.log('error', `[bootstrap] création ${id}: ${e.message}`);
      return false;
    }
  }

  async bootstrapDefaultBots() {
    const p = this.pool;
    if (p.bots.size > 0) return;

    const pairsEnv = String(this.env.PAIRS || 'BTCUSD,ETHUSD,SOLUSD')
      .split(',')
      .map(s => s.trim().toUpperCase())
      .filter(Boolean);

    if (this.executionMode === 'live') {
      await this._safeAddBot('main_trend_1h', 'trend', {
        budget: p.treasuryBalance,
        pairs: pairsEnv.slice(0, 2).length ? pairsEnv.slice(0, 2) : ['BTCUSD'],
        allowShort: false,
        timeframe: '1h',
        name: 'trend_1h',
        weights: { trend: 0.5, momentum: 0.3, breakout: 0.2, mean_reversion: 0 },
        entryThreshold: 0.40,
        trendMinADX: 18,
      });
      return;
    }

    const multi = String(this.env.BOOTSTRAP_POOL ?? 'multi').toLowerCase() !== 'single';

    if (multi && p.treasuryBalance >= 90) {
      try {
        await this._safeAddBot('trend_1h', 'trend', {
          budget: 40,
          pairs: ['BTCUSD'],
          timeframe: '1h',
          name: 'trend_1h',
          weights: { trend: 0.5, momentum: 0.3, breakout: 0.2, mean_reversion: 0 },
          entryThreshold: 0.40,
          trendMinADX: 18,
          forkPolicy: { enabled: true },   // bots du projet : auto-fork actif par défaut (seuils intacts)
        });

        await this._safeAddBot('range_15m_mr', 'mean_reversion', {
          budget: 30,
          pairs: ['ETHUSD'],
          timeframe: '15m',
          name: 'range_15m_mr',
          weights: { trend: 0.1, momentum: 0.2, mean_reversion: 0.5, breakout: 0.2 },
          entryThreshold: 0.38,
          maxADXForMeanReversion: 22,
          forkPolicy: { enabled: true },   // bots du projet : auto-fork actif par défaut (seuils intacts)
        });

        await this._safeAddBot('breakout_1h_momentum', 'breakout', {
          budget: 30,
          pairs: ['SOLUSD'],
          timeframe: '1h',
          name: 'breakout_1h_momentum',
          weights: { trend: 0.3, momentum: 0.3, mean_reversion: 0, breakout: 0.4 },
          entryThreshold: 0.42,
          breakoutMinADX: 20,
          requireVolumeSpike: true,
          minVolumeRatio: 1.2,
          forkPolicy: { enabled: true },   // bots du projet : auto-fork actif par défaut (seuils intacts)
        });

        return;
      } catch (e) {
        this.pool.log('warn', `[bootstrap] pool multi échoué – fallback single: ${e.message}`);
      }
    }

    const remaining = p.treasuryBalance;
    if (remaining > 0 && p.bots.size === 0) {
      await this._safeAddBot('main_trend_1h', 'trend', {
        budget: remaining,
        pairs: pairsEnv.length ? pairsEnv : ['BTCUSD'],
        timeframe: '1h',
        name: 'trend_1h',
        weights: { trend: 0.5, momentum: 0.3, breakout: 0.2, mean_reversion: 0 },
        entryThreshold: 0.40,
        forkPolicy: { enabled: true },   // bots du projet : auto-fork actif par défaut (seuils intacts)
      });
    }
  }

  startLoop() {
    this._tick = setInterval(() => {
      try {
        for (const bot of this.pool.bots.values()) {
          if (bot.status === 'dead') continue;
          const eq = bot.equity();
          bot.account.checkSafety(eq);
        }

        const v = this._totalEquity();
        this.eqHistory.push({ t: Math.floor(Date.now() / 1000), v });
        if (this.eqHistory.length > 120) this.eqHistory.shift();
        if (!this.peakEquity || v > this.peakEquity) this.peakEquity = v;

        this.pushState();
      } catch (e) {
        console.error('tick error', e);
      }
    }, 2000);

    if (typeof this._tick.unref === 'function') this._tick.unref();
  }

  pushState() {
    this.emit('state', this.getState());
  }

  /* Vue "dashboard" de la config globale (clés attendues par le front) */
  _dashboardConfig() {
    const first = Array.from(this.pool.bots.values())[0];
    const c = first ? first.config : null;
    return {
      RISK_PER_TRADE: c ? Number(c.riskPerTrade) || 0.005 : 0.005,
      STOP_LOSS_PERCENT: c ? r2(Number(c.minStopPercent) || 1.5) : 1.5,
      TAKE_PROFIT_PERCENT: c ? r2((Number(c.minStopPercent) || 1.5) * (Number(c.riskReward) || 2)) : 3,
      MAX_LEVERAGE: c ? Number(c.maxLeverage) || 1 : 1,
      MAX_POSITIONS: c ? Number(c.maxPositions) || 1 : 1,
      TRADE_COOLDOWN_MS: c ? Number(c.cooldownMs) || 0 : 0,
      AI_MODE: getAiStatus().mode,
    };
  }

  getState() {
    const eqTotal = this._totalEquity();
    const balTotal = r2(Array.from(this.pool.bots.values()).reduce((c, b) => c + (Number(b.account.balance) || 0), 0));
    const m = this._aggregateMetrics();
    const dd = this.peakEquity > 0 ? Math.max(0, (this.peakEquity - eqTotal) / this.peakEquity * 100) : 0;

    /* Agrégation des paires : premier moteur par symbole ; taux EUR injecté ici */
    const rate = Number(globalThis.__eurRate) > 0 ? globalThis.__eurRate : 1;
    const bySym = new Map();
    for (const bot of this.pool.bots.values()) {
      if (bot.status === 'dead') continue;
      for (const pe of Object.values(bot.pairEngines)) {
        if (bySym.has(pe.symbol)) continue;
        bySym.set(pe.symbol, { ...pe.getState(), eurRate: rate });
      }
    }

    return {
      balance: balTotal, equity: eqTotal, drawdown: +dd.toFixed(2),
      isRunning: this.isRunning,
      autoForkEnabled: this.pool.autoForkEnabled,   // contrôle global des forks automatiques (lecture seule)
      ai: Object.assign({ confidence: 1 }, getAiStatus()),
      metrics: Object.assign({}, m, { winRate: (m.wins + m.losses) ? r2(m.wins / (m.wins + m.losses) * 100) : null }),
      openPositions: Array.from(this.pool.bots.values()).reduce((c, b) => c + Object.keys(b.account.positions).length, 0),
      pairs: Array.from(bySym.values()),
      config: this._dashboardConfig(),
      poolState: Object.fromEntries(Array.from(this.pool.bots.entries()).map(([id, b]) => {
        const lin = normalizeLineage(b.config.lineage);
        return [id, {
          id,
          strategyName: b.strategyName,
          status: b.status,
          isRunning: b.status === 'active',
          haltedByRisk: !!b.account.haltedByRisk,
          autoForkEnabled: !!(b.config.forkPolicy && b.config.forkPolicy.enabled),   // réglage INDIVIDUEL de ce bot (indépendant du contrôle global)
          balance: r2(b.account.balance),
          equity: r2(b.equity()),
          forkRatio: Number((Number(b.config.forkPolicy?.ratio) || 0).toFixed(3)) || null,
          parent: lin?.parent ?? null,
          generation: num(lin?.generation, 0),
          mutation: (lin && this.pool) ? computeMutationResults(b, this.pool.bots.get(lin.parent) || null) : null,
          forkMultiplier: Number((Number(b.config.forkPolicy?.ratio) || 0).toFixed(3)) || null,
        }];
      })),
      equityHistory: this.eqHistory.slice(),
      eurRate: rate,
    };
  }

  async stop({ closeAll = false } = {}) {
    this.isRunning = false;
    let closed = 0;
    for (const bot of Array.from(this.pool.bots.values())) {
      if (bot.status === 'dead') continue;
      const n = Object.keys(bot.account.positions).length;
      try { await bot.stop(closeAll); } catch (e) { this.log('error', `[stop] ${bot.id}: ${e.message}`); }
      closed += n;
    }
    this.log('info', `Stop ${closeAll ? 'total' : 'partiel'} exécuté${closed ? ` · ${closed} position(s) fermée(s)` : ''}`);
    return { isRunning: false, closed };
  }

  async resume() {
    this.isRunning = true;
    for (const bot of Array.from(this.pool.bots.values())) {
      if (bot.status === 'dead') continue;
      try { await bot.resume(); } catch (e) { this.log('error', `[resume] ${bot.id}: ${e.message}`); }
    }
    return { isRunning: true };
  }

  /* Trade manuel depuis le dashboard : BUY/SELL via un bot actif surveillant la paire,
     CLOSE ferme la position du bot détenteur. Exécuté au dernier prix connu (cours réel). */
  manualTrade(symbol, side) {
    const sym = String(symbol || '').toUpperCase();
    const dir = String(side || '').toUpperCase();
    if (!sym) throw new Error('symbole requis');

    const alive = [...this.pool.bots.values()].filter(b => b.status !== 'dead');

    if (dir === 'CLOSE') {
      const holder = alive.find(b => b.account.positions[sym]);
      if (!holder) throw new Error(`Aucune position ouverte sur ${sym}`);
      const pe = holder.pairEngines[sym];
      const price = pe && Number.isFinite(pe.lastPrice) ? pe.lastPrice : null;
      if (price == null) { const e = new Error(`Marché ${sym} non synchronisé — réessayez dans quelques secondes`); e.status = 503; throw e; }
      const res = holder.account.closePosition(sym, price, 'manuel');
      if (!res.ok) throw new Error(res.reason || `fermeture impossible sur ${sym}`);
      return { profit: r2(res.net) };
    }

    if (dir !== 'BUY' && dir !== 'SELL') throw new Error(`côté invalide : ${side} (attendu BUY/SELL/CLOSE)`);

    const target = alive.find(b => b.pairEngines[sym]);
    if (!target) throw new Error(`Aucun bot actif ne surveille ${sym}`);
    if (target.account.positions[sym]?.direction === dir) {
      throw new Error(`${sym} : position ${dir} déjà ouverte par ${target.id}`);
    }
    const pe = target.pairEngines[sym];
    const price = Number.isFinite(pe.lastPrice) ? pe.lastPrice : null;
    if (price == null) { const e = new Error(`Marché ${sym} non synchronisé — réessayez dans quelques secondes`); e.status = 503; throw e; }

    // Bougie d'entrée = dernière bougie clôturée (lastPrice en est la clôture) :
    // managePosition() ne doit pas utiliser son haut/bas pour SL/TP/trailing.
    const lastCandle = pe.chartCandles[pe.chartCandles.length - 1];
    const entryTs = lastCandle ? lastCandle.time * 1000 : null;

    const res = target.account.openPosition(sym, dir, price, pe.engine.get(), target.config, 'manuel', entryTs);
    if (!res.ok) throw new Error(res.reason || `ouverture impossible sur ${sym}`);
    return { profit: 0 };
  }

  /* Mise à jour de la config "dashboard" (contrat legacy du front) : les clés sont
     appliquées aux bots vivants via le pool ; AI_MODE pilote le mode IA partagé. */
  updateConfig(patch = {}) {
    const applied = [];
    if ('AI_MODE' in patch) {
      try { setMode(String(patch.AI_MODE)); applied.push('AI_MODE'); }
      catch (e) { throw new Error(`AI_MODE : ${e.message}`); }
    }
    const map = {
      RISK_PER_TRADE: 'riskPerTrade',
      STOP_LOSS_PERCENT: 'minStopPercent',
      MAX_LEVERAGE: 'maxLeverage',
      MAX_POSITIONS: 'maxPositions',
      TRADE_COOLDOWN_MS: 'cooldownMs',
    };
    for (const [dashKey, cfgKey] of Object.entries(map)) {
      if (!(dashKey in patch)) continue;
      const v = Number(patch[dashKey]);
      if (!Number.isFinite(v) || v < 0) continue;
      let any = false;
      for (const b of this.pool.bots.values()) {
        if (b.status === 'dead') continue;
        // bornes de sécurité : on n'élargit jamais le levier au-delà du raisonnable
        const bounded = cfgKey === 'maxLeverage' ? Math.min(10, v) : v;
        if (this.pool.updateBotConfig(b.id, { [cfgKey]: bounded })) any = true;
      }
      if (any) applied.push(dashKey);
    }
    // TAKE_PROFIT_PERCENT → riskReward dérivé (la vue dashboard calcule TP% = SL% × RR)
    if ('TAKE_PROFIT_PERCENT' in patch && 'STOP_LOSS_PERCENT' in patch) {
      const sl = Number(patch.STOP_LOSS_PERCENT);
      const tp = Number(patch.TAKE_PROFIT_PERCENT);
      if (Number.isFinite(sl) && Number.isFinite(tp) && sl > 0) {
        const rr = Number(clampGene(tp / sl, GENE_BOUNDS.riskReward).toFixed(2));
        let any = false;
        for (const b of this.pool.bots.values()) {
          if (b.status === 'dead') continue;
          if (this.pool.updateBotConfig(b.id, { riskReward: rr })) any = true;
        }
        if (any) applied.push('TAKE_PROFIT_PERCENT');
      }
    }
    return applied;
  }

  shutdownForProcess() {
    for (const b of Array.from(this.pool.bots.values())) b.shutdownForProcess();
    clearInterval(this._tick);
    this.pool.stopManagement();
  }
}

module.exports = { CryptoBot, BotPool, StrategyBot, WalletManager, BotAccount, writeJsonAtomic, normalizeStrategyConfig, mutateConfig, GENE_BOUNDS, normalizeLineage, computeMutationResults, windowTradeStats, EVAL_WINDOW_TRADES };
