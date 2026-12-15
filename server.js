/* ════════════════════════════════════════════════════════
   CryptoMelio · server.js
   Dashboard temps réel — Express + Socket.IO
   Marchés : DONNÉES RÉELLES Kraken (REST public + WebSocket)
   ────────────────────────────────────────────────────────
   Env (.env chargée via dotenv) : PAIRS, INITIAL_BALANCE, EXECUTION_MODE, PORT, HOST (défaut 127.0.0.1), ADMIN_API_KEY, …
   SÉCURITÉ           : écoute locale par défaut (HOST=127.0.0.1). Hôte non local → ADMIN_API_KEY obligatoire.
                        Clé admin uniquement via l'en-tête x-api-key (jamais en query string).
   Lancement          : node server.js
   ════════════════════════════════════════════════════════ */

'use strict';

const http    = require('http');
const { execSync } = require('child_process');
const fs      = require('fs');
const crypto  = require('crypto');
const path    = require('path');
const https   = require('https');
const express = require('express');
const Joi     = require('joi');
const si      = require('socket.io');
const Server  = (si && si.Server) || si;   // CommonJS : compat socket.io v4 / legacy
const { EventEmitter } = require('events');
require('dotenv').config();   // charge .env (PAIRS, INITIAL_BALANCE, TESTNET, PORT, …)
const { ensureAiServer, stopAiServer } = require('./aiServer');     // vérif/gestion du serveur IA local (Bionic ou LM Studio)
const { CryptoBot } = require('./bot');                           // FIX : moteur réel (pool + évolution génétique) — remplace les classes legacy
const { getAiStatus } = require('./aiDecisionMaker');             // mode IA partagé (health / config dashboard)

/* ────────────────────────────────────── */
/*        1. Validation des ENV            */
/* ────────────────────────────────────── */
const DEFAULT_PAIRS = 'BTCUSD,ETHUSD,BNBUSD,SOLUSD,XRPUSD,LTCUSD,DOTUSD,AVAXUSD,DOGEUSD,SHIBUSD';

/* FIX : TESTNET retiré du schéma — le mode d'exécution est piloté par EXECUTION_MODE (paper|testnet|live),
   lu par krakenExecutor/bot.js. TESTNET n'était utilisé que dans un affichage trompeur (mainnet/testnet
   selon une variable sans aucun effet sur l'exécution). */
const envSchema = Joi.object({
    PAIRS:   Joi.string().default(DEFAULT_PAIRS),
    PORT:    Joi.number().integer().min(1).max(65535).default(3000)
}).unknown();

const { error: envErr, value: env } = envSchema.validate(process.env);
if (envErr) { console.error(`❌ Config invalide : ${envErr.message}`); process.exit(1); }

const PORT    = env.PORT;
const EXECUTION_MODE = String(process.env.EXECUTION_MODE || 'paper').toLowerCase();
const PAIRS   = [...new Set(env.PAIRS.split(',').map(s => s.trim().toUpperCase()).filter(Boolean))];
if (!PAIRS.length) { console.error('❌ Liste de paires vide'); process.exit(1); }

const INITIAL_BALANCE = Math.max(1, Number(process.env.INITIAL_BALANCE) || 100);   // $ par wallet bot (.env)

/* SÉCURITÉ : si ADMIN_API_KEY n'est pas définie dans .env, une clé aléatoire est générée au
   démarrage (startServer) et affichée une seule fois en console — les routes admin ne sont
   JAMAIS ouvertes sans clé en mode réel. Un simple `require` du module (tests) conserve le
   comportement « mode dev » : la génération n'a lieu que dans startServer(). */
let ADMIN_KEY = process.env.ADMIN_API_KEY || '';

/* ── Bind : local par défaut ─────────────────────────────── */
/* Usage prévu : développement local. Le serveur n'écoute que sur 127.0.0.1
   sauf si HOST est configuré ; un hôte non local (ex. 0.0.0.0, IP LAN) exige
   ADMIN_API_KEY, sinon le démarrage est refusé. */
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
function isLocalHost(host){ return LOCAL_HOSTS.has(String(host || '').trim().toLowerCase()); }
function resolveBindHost(){
    const host = String(process.env.HOST || '127.0.0.1').trim().toLowerCase() || '127.0.0.1';
    if (!isLocalHost(host) && !(process.env.ADMIN_API_KEY || '')) {
        throw new Error(`HOST=${host} expose le serveur au-delà de la machine locale : ADMIN_API_KEY est requise (définissez-la dans .env, ou repassez sur HOST=127.0.0.1).`);
    }
    return host;
}

/* ── utilitaires ─────────────────────── */
/* FIX : code mort supprimé (clamp, pick, rPrice, ApiError) — définis mais jamais appelés
   (vérifié sur tout le projet + tests). */
const r2 = v => Math.round(v * 100) / 100;

/* Petit client JSON HTTPS (pas de dépendance supplémentaire)
   FIX : statut HTTP vérifié (avant, une erreur 500 avec corps HTML finissait en « Réponse non
   JSON » ambiguë) + taille de réponse bornée (pas de buffering illimité d'une réponse
   anormale ou malveillante). */
const MAX_JSON_BYTES = 5 * 1024 * 1024;   // garde-fou : 5 Mo max par réponse JSON
function getJSON(url, timeoutMs = 8000){
    return new Promise((resolve, reject) => {
        let u; try { u = new URL(url); } catch(e){ return reject(e); }
        // FIX : respecter le protocole/port de l'URL — avant, tout était forcé en https/443,
        // donc un EUR_RATE_URL http:// custom échouait silencieusement (retombait sur la source suivante).
        const isHttp = u.protocol === 'http:';
        const req = (isHttp ? http : https).request({ hostname: u.hostname, port: u.port || (isHttp ? 80 : 443), path: u.pathname + (u.search || ''), method:'GET',
            headers:{ 'User-Agent':'CryptoMelio/1.0.2', 'Accept':'application/json' } }, res => {
            if (res.statusCode < 200 || res.statusCode >= 300){
                res.resume();
                return reject(new Error(`HTTP ${res.statusCode} depuis ${u.hostname}`));
            }
            let d = '', size = 0;
            res.on('data', c => {
                size += c.length;
                if (size > MAX_JSON_BYTES){ req.destroy(new Error(`réponse > ${MAX_JSON_BYTES} octets de ${u.hostname}`)); return; }
                d += c;
            });
            res.on('end', () => { try { resolve(JSON.parse(d)); } catch(_){ reject(new Error(`Réponse non JSON de ${u.hostname}`)); } });
        });
        req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout HTTP')));
        req.on('error', reject);
        req.end();
    });
}

/* FIX : code mort supprimé — MarketData.indicators() (calcul RSI/ADX/MACD/ATR avec cache this.ind)
   et les fonctions d'indicateurs qui l'alimentent (emaArr, rsiWilder, atrWilder, macdHistogram,
   adxWilder) n'étaient appelées par AUCUN code (serveur, bots, front, tests) : les bots calculent
   leurs indicateurs via indicatorEngine.js sur LEUR timeframe. fmtUsd (jamais appelé) supprimé aussi.
   L'affichage passe par /api/state + le formatage côté front. */

/* ────────────────────────────────────── */
/*   2. Marchés RÉELS — service Kraken     */
/*   (REST public pour l'historique M1 +   */
/*    WebSocket v2 : ohlc (bougies M1) +   */
/*     ticker (cours & stats 24 h)         */
/* ────────────────────────────────────── */
const REST_BASES = ['https://api.kraken.com'];
const WS_BASES   = ['wss://ws.kraken.com/v2'];

/* FIX : profondeur d'historique M1 — Kraken plafonne l'endpoint OHLC à ~720 bougies
   (~12 h en M1) → pas de pagination possible. */
const KLINE_DEPTH  = 720;    // bougies M1 chargées au warmup / resync (~12 h)
const KLINE_BUFFER = 1500;   // capacité du buffer serveur (légèrement > profondeur, pour les bougies live)

class MarketData {
    constructor(symbols){
        this.syms  = symbols.map(s => s.toUpperCase());
        this.pairs = new Map();
        for (const s of this.syms)
            this.pairs.set(s, { symbol:s, last:null, prev:null, open24h:null, high24h:null, low24h:null, change24h:0, quoteVolume:0, ready:false });
        this.klines = new Map();   // sym → [{time,open,high,low,close}] (M1 réelles)
        this.restBase = null;      // base REST fonctionnelle
        this.connected = false;    // état du WebSocket marchés
        this.onLog  = null;
        this.onKline = null;
        this._ws = null; this._closed = false; this._wsI = 0; this._warming = false;
    }

    log(level, message){ if (this.onLog) this.onLog({ t: Date.now(), level, message }); }
    getKlines(sym){ return (this.klines.get(String(sym).toUpperCase()) || []).slice(-KLINE_BUFFER); }
    countReady(){ let n=0; for (const p of this.pairs.values()) if (p.ready) n++; return n; }

    _setKlines(sym, rows){
        if (!Array.isArray(rows)) return;
        const arr = rows.map(r => ({ time: Math.floor(r[0]/1000), open:+r[1], high:+r[2], low:+r[3], close:+r[4] })).filter(k => isFinite(k.close));
        if (arr.length) this.klines.set(sym, arr.slice(-KLINE_BUFFER));
    }

    _pushKline(sym, c){
        let a = this.klines.get(sym);
        if (!a){ a=[]; this.klines.set(sym,a); }
        const last = a[a.length-1];
        if (last && last.time === c.time) a[a.length-1] = c;
        else if (!last || c.time > last.time) { a.push(c); if (a.length > KLINE_BUFFER) a.shift(); }
        // sinon : bougie plus ancienne que la dernière (snapshot) → ignorée
    }

    async _ensureRestBase(){
        if (this.restBase) return true;
        for (const base of REST_BASES){ try { await getJSON(base + '/0/public/Ticker?pair=EURUSD'); this.restBase = base; return true; } catch(_){} }
        return false;
    }

    /* Historique M1 + ticker 24 h RÉELS pour tous les symboles */
    async warmup(){
        if (this._warming) return true; this._warming = true;
        try {
            if (!(await this._ensureRestBase())){ this.log('warn', 'REST Kraken inaccessible — historique M1 indisponible (WS seul).'); return false; }
            const base = this.restBase;
            // Kraken : un Ticker par paire (clé du résultat = nom interne, ex. XXBTZUSD).
            // c[0]=dernier trade, o=open du jour, h[1]/l[1]=high/low 24 h, v[1]=volume 24 h (base).
            await Promise.all(this.syms.map(async sym => {
                const json = await getJSON(`${base}/0/public/Ticker?pair=${sym}`).catch(() => null);
                if (!json || !json.result) return;
                const key = Object.keys(json.result).find(k => k !== 'last');
                const t = json.result[key]; if (!t) return;
                const p = this.pairs.get(sym.toUpperCase()); if (!p) return;
                p.last = +t.c[0]; p.prev = p.last;
                p.open24h = +t.o; p.high24h = +t.h[1]; p.low24h = +t.l[1];
                p.change24h = (+t.o > 0) ? +(((+t.c[0] - +t.o) / +t.o) * 100).toFixed(2) : 0;
                p.quoteVolume = +t.v[1]; p.ready = isFinite(p.last);
            }));
            await Promise.all(this.syms.map(s =>
                this._fetchHist(s, KLINE_DEPTH)   // FIX : historique M1 Kraken (~12 h) au lieu de limit=240
                    .then(kl => this._setKlines(s, kl)).catch(() => {})
            ));
            return true;
        } finally { this._warming = false; }
    }

    async _resyncKlines(){ if (!this.restBase) return;
        await Promise.all(this.syms.map(s =>
            this._fetchHist(s, KLINE_DEPTH)
                .then(kl => this._setKlines(s, kl)).catch(() => {})
        )); }

    /* FIX : historique M1 Kraken — interval en minutes ; l'endpoint ne renvoie jamais plus de
       ~720 bougies → pas de pagination, slice client-side. Ligne : [ts(s), open, high, low, close, vwap, volume, trades]. */
    async _fetchHist(sym, total){
        const json = await getJSON(`${this.restBase}/0/public/OHLC?pair=${sym}&interval=1`).catch(() => null);
        if (!json || !json.result) return [];
        const key = Object.keys(json.result).find(k => k !== 'last');
        const rows = json.result[key];
        if (!Array.isArray(rows) || !rows.length) return [];
        return rows.map(r => [Math.floor(r[0]*1000), r[1], r[2], r[3], r[4], r[6]]).slice(-total);
    }

    connectWS(){
        if (this._closed) return;
        let WS; try { WS = require('ws'); } catch(_){ this.log('err', 'Module "ws" introuvable — exécutez : npm i ws'); return; }
        const base = WS_BASES[0];
        let ws; try { ws = new WS(base); } catch(_){ return this._scheduleWs(); }
        this._ws = ws;
        ws.on('open', () => {
            const wasDown = !this.connected; this.connected = true;
            if (wasDown) this.log('info', `Flux marchés Kraken connecté ✓ (${this.syms.length} symboles, cours réels)`);
            ws.send(JSON.stringify({ method: 'subscribe', params: { channel: 'ohlc', symbol: this.syms.map(s => this._krakenWsSymbol(s)), interval: 1, snapshot: true } }));
            ws.send(JSON.stringify({ method: 'subscribe', params: { channel: 'ticker', symbol: this.syms.map(s => this._krakenWsSymbol(s)), snapshot: true } }));
            if (!this.restBase) this._ensureRestBase().then(ok => { if (ok) this._resyncKlines(); });
        });
        ws.on('message', raw => { try { this._onMsg(JSON.parse(raw)); } catch(_){} });
        const fail = () => { if (!this.connected) return; this.connected = false; this.log('warn', 'WebSocket marchés perdu — reconnexion…'); this._scheduleWs(); };
        ws.on('close', fail); ws.on('error', () => {});
    }

    _scheduleWs(){ if (this._closed) return; setTimeout(() => this.connectWS(), 3000 + Math.floor(Math.random()*2000)); }

    /* Kraken v2 — ohlc (bougies, data[]) + ticker (cours & stats 24 h, data[]).
       "heartbeat" et tout ce qui n'est pas ohlc/ticker est ignoré. */
    _krakenWsSymbol(sym){ const s = String(sym).toUpperCase(); return s.slice(0, -3) + '/' + s.slice(-3); }
    _krakenSymbolToPair(sym){ return String(sym).toUpperCase().replace('/', ''); }

    _onMsg(ev){
        const channel = ev && ev.channel;
        const data = ev && ev.data;
        if (!Array.isArray(data)) return;   // heartbeat / status / acknowledgement → ignorés
        if (channel === 'ohlc'){
            for (const c of data){
                const sym = this._krakenSymbolToPair(c.symbol);
                const p = this.pairs.get(sym); if (!p) continue;
                const time = Math.floor(new Date(c.interval_begin).getTime() / 1000);
                this._pushKline(sym, { time, open: c.open, high: c.high, low: c.low, close: c.close });
                if (this.onKline) this.onKline({ s: sym, c: { time, open: c.open, high: c.high, low: c.low, close: c.close } });
            }
        } else if (channel === 'ticker'){
            for (const t of data){
                const sym = this._krakenSymbolToPair(t.symbol);
                const p = this.pairs.get(sym); if (!p) continue;
                p.prev = p.last == null ? t.last : p.last; p.last = t.last; p.ready = isFinite(p.last);
                p.high24h = t.high; p.low24h = t.low;
                p.change24h = Number(t.change_pct) || 0;
                p.quoteVolume = Number(t.volume) || 0;   // Kraken : volume 24 h en base
            }
        }
    }

    start(){ this.warmup().catch(() => {}); this.connectWS(); }
    close(){ this._closed = true; if (this._ws){ try { this._ws.close(); } catch(_){} } }
}

let eurRateCache = { t: 0, v: (Number.isFinite(globalThis.__eurRate) && globalThis.__eurRate > 0) ? globalThis.__eurRate : null, src: null };
const EUR_RATE_MIN = 0.5, EUR_RATE_MAX = 2.0;   // fourchette de plausibilité USDEUR

async function fetchUsdEur(src, timeoutMs = 6000){
    const j = await getJSON(src.url, timeoutMs);
    let v = null;
    if (j && typeof j === 'object'){
        if (Number.isFinite(+j.price)) v = +j.price;                            // { price } (fapi / custom)
        else if (Array.isArray(j) && j.length && Number.isFinite(+j[0].price)) v = +j[0].price;   // [{ price }]
        else if (j.data && Number.isFinite(+j.data.amount)) v = +j.data.amount; // coinbase { data:{ amount } }
        else if (j.rates && Number.isFinite(+j.rates.EUR)) v = +j.rates.EUR;    // er-api { rates:{ EUR } }
        else if (j.result && typeof j.result === 'object'){                    // kraken { result:{ PAIR:{ c:[eurUsd] } } }
            const k = Object.values(j.result).find(x => x && Array.isArray(x.c) && x.c.length);
            const eurUsd = k ? +k.c[0] : NaN;
            if (isFinite(eurUsd) && eurUsd > 0) v = 1 / eurUsd;
        }
    }
    /* Note de convention : toutes les sources renvoient des EUR par $ (coinbase/er-api
       directement ; la branche kraken ci-dessus inverse déjà le cours ZEURZUSD qui est en
       $ par €). Aucune inversion supplémentaire n'est nécessaire. */
    if (!isFinite(v) || v < EUR_RATE_MIN || v > EUR_RATE_MAX) throw new Error(`USDEUR hors fourchette plausible (${v})`);
    return v;
}

const EUR_RATE_SOURCES = [
    { name: 'coinbase',     url: 'https://api.coinbase.com/v2/prices/USD-EUR/spot' },
    { name: 'kraken',       url: 'https://api.kraken.com/0/public/Ticker?pair=ZEURZUSD' },
    { name: 'er-api',       url: 'https://open.er-api.com/v6/latest/USD' }
];

async function refreshEurRate(){
    const sources = [];
    if (process.env.EUR_RATE_URL) sources.push({ name: 'custom', url: process.env.EUR_RATE_URL });
    // FIX : EUR_RATE_SOURCE est désormais respecté — la source nommée passe en tête de liste
    //       (repli automatique sur les autres si elle échoue). Pas de splice : on ne modifie pas le tableau partagé.
    const pref = String(process.env.EUR_RATE_SOURCE || '').toLowerCase();
    if (pref){
        const named = EUR_RATE_SOURCES.find(s => s.name === pref);
        if (named) sources.push(named);
    }
    for (const s of sources.concat(EUR_RATE_SOURCES.filter(s => !sources.includes(s)))){
        try {
            const v = await fetchUsdEur(s);
            eurRateCache = { t: Date.now(), v, src: s.name };
            globalThis.__eurRate = v;
            return v;
        } catch (_) { /* source suivante */ }
    }
    return eurRateCache.v != null ? eurRateCache.v : 1;   // dernier taux connu (ou 1 en attendant le 1er)
}

let eurTimer = null;   // FIX : démarré dans startServer() — aucun réseau/timer au require (tests de routes)
 
// FIX : classes legacy BotPool + CryptoBot supprimées — remplacées par le moteur réel dans bot.js
//       (pool de bots, évolution génétique par fork/mutation, wallets papier sur cours réels Kraken).

/* ────────────────────────────────────── */
/*   enrichState : allège le payload WS    */
/* ────────────────────────────────────── */
function enrichState(state, md) {
    if (!state || !Array.isArray(state.pairs)) return state;
    const seen = new Set();
    for (const p of state.pairs) {
        delete p.candles;         // le graphique utilise /api/klines + événements 'kline'
        delete p.equityHistory;   // trop lourd pour 1 Hz
        if (p.position) {
            if (!p.position.side && p.position.direction) p.position.side = p.position.direction;
            if (p.position.entry == null && p.position.entryPrice != null) p.position.entry = p.position.entryPrice;
        }
        const m = md && md.pairs ? md.pairs.get(p.symbol) : null;   // stats 24 h du flux marchés serveur
        if (m) {
            /* FIX : cours LIVE du flux miniTicker (~1 s). Le moteur ne met à jour son prix qu'à la
               clôture de bougie sur SON timeframe (jusqu'à 1 h d'écart → "pas de données en direct"). */
            if (m.last != null){ p.price = m.last; p.prevPrice = m.prev; }
            if (p.change24h == null) p.change24h = Number(m.change24h || 0);
            if (p.high24h == null) p.high24h = m.high24h;
            if (p.low24h == null) p.low24h = m.low24h;
            if (p.quoteVolume == null) p.quoteVolume = Number(m.quoteVolume || 0);
        }
        /* FIX : uPnL de la position recalculé au cours live (le moteur ne le fait qu'à la clôture). */
        if (p.position && m && m.last != null){
            const qty   = Number(p.position.qty) || 0;
            const entry = Number(p.position.entry ?? p.position.entryPrice);
            if (qty > 0 && isFinite(entry)){
                p.position.upnl = r2((p.position.side === 'SELL' ? entry - m.last : m.last - entry) * qty);
            }
        }
        p.tradeable = true;   // un bot surveille cette paire → BUY/SELL/CLOSE possibles côté front
        seen.add(p.symbol);
    }
    /* FIX : paires configurées sans moteur actif — affichées avec cours live + stats 24 h (non tradables).
       Avant, seules les paires des bots actifs (BTC/ETH/SOL par défaut) apparaissaient au dashboard. */
    if (md && md.pairs){
        for (const [sym, m] of md.pairs){
            if (seen.has(sym)) continue;
            state.pairs.push({
                symbol: sym,
                price: m.last != null ? m.last : null,
                prevPrice: m.prev,
                change24h: Number(m.change24h || 0),
                high24h: m.high24h, low24h: m.low24h, quoteVolume: Number(m.quoteVolume || 0),
                ready: !!m.ready,
                tradeable: false,
            });
        }
    }
    state.eurRateAt  = eurRateCache.t || 0;      // le moteur réel ne les fournit pas — requis par le badge EUR du front
    state.eurRateSrc = eurRateCache.src || null;
    return state;
}

/* ────────────────────────────────────── */
/*        5. Express app & Socket.IO       */
/* ────────────────────────────────────── */
const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', req.path.startsWith('/api') ? 'no-store' : 'public, max-age=300');
    next();
});
app.use(express.json({ limit: '10kb' }));

// Rate-limit des écritures (GET exempté), map purgée périodiquement
const writeHits = new Map();
app.use('/api', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    const now = Date.now();
    const arr = (writeHits.get(req.ip) || []).filter(t => now - t < 60000);
    if (arr.length >= 100) return res.status(429).json({ error: 'Rate limit dépassé' });
    writeHits.set(req.ip, [...arr, now]);
    next();
});

const requireAdmin = (req, res, next) => {
    if (!ADMIN_KEY) return next();                       // mode dev (require du module hors startServer — ex. tests)
    /* SÉCURITÉ : clé uniquement dans l'en-tête x-api-key — plus de fallback query string
       (?apiKey=…) qui finissait dans les historiques navigateur et journaux d'accès.
       Comparaison en TEMPS CONSTANT (timingSafeEqual) — pas d'oracle temporel sur la clé. */
    const key = String(req.header('x-api-key') || '');
    const a = Buffer.from(key, 'utf8');
    const b = Buffer.from(ADMIN_KEY, 'utf8');
    const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
    if (!ok) return res.status(401).json({ error: 'Clé admin invalide' });
    next();
};

const server = http.createServer(app);

/* FIX : ALLOWED_ORIGINS est une liste CSV (ex. http://localhost:5173,http://localhost:3000).
   Avant, la chaîne entière était passée comme origine unique → aucune origine multiple ne
   correspondait en comparaison exacte → CORS Socket.IO cassé dès qu'il y avait 2 origines. */
const ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
if (!ALLOWED_ORIGINS.length) ALLOWED_ORIGINS.push(`http://localhost:${PORT}`);
const io = new Server(server, { cors: { origin: ALLOWED_ORIGINS } });

/* SÉCURITÉ : les diffusions (state/log/kline) sont ouvertes à tout client connecté. Le modèle
   de sécurité existant exige ADMIN_API_KEY quand le serveur est exposé hors machine locale ;
   on l'étend aux connexions Socket.IO NON LOCALES : la clé doit accompagner le handshake
   (auth.apiKey ou en-tête x-api-key, comparaison en temps constant). Les clients locaux
   (dashboard sur la machine) sont exemptés — comportement inchangé en développement. */
function isLocalAddress(addr){
    const a = String(addr || '').replace(/^::ffff:/, '').toLowerCase();
    return a === '127.0.0.1' || a === '::1' || a === 'localhost';
}
io.on('connection', s => {
    if (ADMIN_KEY && !isLocalAddress(s.handshake.address)) {
        const key  = String((s.handshake.auth && s.handshake.auth.apiKey) || s.handshake.headers['x-api-key'] || '');
        const a = Buffer.from(key, 'utf8');
        const b = Buffer.from(ADMIN_KEY, 'utf8');
        if (!(a.length === b.length && crypto.timingSafeEqual(a, b))) {
            console.log(`   ! ws refusé (clé admin invalide) · ${s.handshake.address}`);
            s.disconnect(true);
            return;
        }
    }
    console.log(`   + ws · ${s.id.slice(0, 8)}`);
});

/* ────────────────────────────────────── */
/*        6. Engine + marchés réels       */
/* ────────────────────────────────────── */
const marketData = new MarketData(PAIRS);
marketData.onLog   = l => io.emit('log', l);
marketData.onKline = ev => io.emit('kline', ev);        // bougie M1 réelle → clients

// FIX : moteur réel (bot.js) — pool + évolution génétique intégrés ; il lit ses propres marchés (WS Kraken)
const botEngine = new CryptoBot(process.env);
botEngine.on('log', l => io.emit('log', l));   // le pool forward ses logs via CryptoBot (vérifié dans bot.js)

/* ────────────────────────────────────── */
/*        7. API routes                    */
/* ────────────────────────────────────── */
app.get('/api/health', (_, res) => {
    res.json({ ok: true, uptime: Math.floor(process.uptime()), aiActive: (getAiStatus().mode || 'hybrid') !== 'off',
               market:{ ws: marketData.connected, ready: marketData.countReady(), total: PAIRS.length },
               eur: { rate: eurRateCache.v, at: eurRateCache.t, src: eurRateCache.src } });
});

app.get('/api/state', (_, res) => { res.json(enrichState(botEngine.getState(), marketData)); });

/* Vraies chandelles M1 (buffer serveur alimenté par Kraken) */
app.get('/api/klines/:symbol', (req, res) => {
    res.json(marketData.getKlines(req.params.symbol));
});

app.get('/api/config', requireAdmin, (_, res) => {
    res.json({ ok: true, applied: [], config: botEngine._dashboardConfig() });
});

app.get('/api/botpool/state', requireAdmin, (_, res) => { res.json(botEngine.pool.getState()); });

app.post('/api/botpool/fork/:botId', requireAdmin, async (req, res) => {
    try {
        // FIX : moteur réel — forkBot clone le parent avec gènes mutés (évolution génétique),
        // ratio de transfert = forkPolicy.ratio du parent (défaut 0.4).
        const r = await botEngine.pool.forkBot(req.params.botId);
        if (!r.ok) return res.status(400).json({ error: r.error });
        res.json({ ok: true, message: `Fork créé : ${r.id}`, botId: r.id });
    } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

/* Contrôle global des forks automatiques : lecture + bascule (admin requis).
   Désactiver ne bloque QUE les nouveaux forks automatiques — bots existants et fork manuel intouchés. */
app.get('/api/botpool/auto-fork', requireAdmin, (_, res) => {
    res.json({ ok: true, autoForkEnabled: botEngine.pool.autoForkEnabled });
});

app.post('/api/botpool/auto-fork', requireAdmin, (req, res) => {
    try {
        const { enabled } = req.body || {};
        if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'champ "enabled" booléen requis' });
        // FIX : la persistance doit RÉUSSIR — sinon erreur explicite (503) au dashboard.
        // setAutoForkEnabled() a déjà restauré l'état mémoire à la valeur précédente
        // (rollback), donc le GET suivant et /api/state affichent un état cohérent avec
        // le disque : jamais un état « persisté » trompeur. adminCall() côté dashboard
        // rejette sur non-2xx → toast d'erreur au lieu du toast de succès.
        const ok = botEngine.pool.setAutoForkEnabled(enabled);   // persisté dans pool_state.json
        if (!ok) {
            return res.status(503).json({ error: 'Échec de sauvegarde du contrôle auto-fork : état non persisté, valeur précédente restaurée en mémoire' });
        }
        res.json({ ok: true, autoForkEnabled: enabled, message: enabled ? 'Forks automatiques activés' : 'Forks automatiques désactivés (bots existants et fork manuel non affectés)' });
    } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

/* Contrôle INDIVIDUEL des forks automatiques par bot : lecture + bascule (admin requis).
   Indépendant du contrôle global (arrêt d'urgence) : celui-ci ne modifie JAMAIS les réglages
   individuels, et une désactivation individuelle persiste — jamais réactivée par défaut,
   migration ou bascule globale. Persistance dans pool_state.json via saveState(). */
app.get('/api/botpool/auto-fork/:botId', requireAdmin, (req, res) => {
    const b = botEngine.pool.bots.get(req.params.botId);
    if (!b || b.status === 'dead') return res.status(404).json({ error: 'Bot non trouvé' });
    res.json({ ok: true, botId: b.id, autoForkEnabled: !!(b.config.forkPolicy && b.config.forkPolicy.enabled) });
});

app.post('/api/botpool/auto-fork/:botId', requireAdmin, (req, res) => {
    try {
        const b = botEngine.pool.bots.get(req.params.botId);
        if (!b || b.status === 'dead') return res.status(404).json({ error: 'Bot non trouvé' });

        const { enabled } = req.body || {};
        if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'champ "enabled" booléen requis' });

        // Même règle que le contrôle global : la persistance doit RÉUSSIR — sinon erreur
        // explicite (503) au dashboard. setAutoForkEnabledForBot() a déjà restauré l'état
        // mémoire à la valeur précédente (rollback), donc les lectures suivantes affichent
        // un état cohérent avec le disque : jamais un réglage « persisté » trompeur.
        const r = botEngine.pool.setAutoForkEnabledForBot(req.params.botId, enabled);   // persisté dans pool_state.json
        if (!r.ok) {
            return res.status(503).json({ error: 'Échec de sauvegarde du réglage auto-fork individuel : état non persisté, valeur précédente restaurée en mémoire' });
        }
        res.json({ ok: true, botId: r.id, autoForkEnabled: enabled, message: `Auto-fork ${enabled ? 'activé' : 'désactivé'} pour ${r.id} (réglage individuel — indépendant du contrôle global)` });
    } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

app.post('/api/botpool/kill/:botId', requireAdmin, (req, res) => {
    const r = botEngine.pool.removeBot(req.params.botId);   // FIX : moteur réel — ne lève pas, renvoie {ok}
    if (!r.ok) return res.status(404).json({ error: r.error });
    res.json({ ok: true, message: `Bot ${req.params.botId} supprimé` });
});

app.post('/api/botpool/add', requireAdmin, async (req, res) => {
    try {
        const { id, strategyName, config } = req.body || {};
        if (!id || !strategyName) return res.status(400).json({ error: 'ID et stratégie requises' });
        await botEngine.pool.addBot(id, strategyName, config);   // FIX : moteur réel — async (démarrage des feeds)
        res.json({ ok: true, message: `Bot ${id} ajouté`, botId: id });
    } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

app.get('/api/botpool/wallet/:botId', requireAdmin, (req, res) => {
    try {
        const b = botEngine.pool.bots.get(req.params.botId);   // FIX : Map de bots du moteur réel (plus de pool.get())
        if (!b) return res.status(404).json({ error: 'Bot non trouvé' });
        // SÉCURITÉ : ne jamais renvoyer les valeurs des clés — seulement leur état de configuration.
        const hasKey    = Boolean(process.env.KRAKEN_API_KEY);
        const hasSecret = Boolean(process.env.KRAKEN_SECRET_KEY);
        res.json({ ok: true, apiKeyConfigured: hasKey, secretKeyConfigured: hasSecret, configured: hasKey && hasSecret,
            message: (hasKey && hasSecret) ? 'Clés API Kraken configurées' : 'Aucune clé API configurée — exécution papier uniquement' });
    } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

app.put('/api/botpool/fork-multiplier/:botId', requireAdmin, (req, res) => {
    const m = Number(req.body && req.body.multiplier);
    if (!isFinite(m) || m < 0.1 || m > 50) return res.status(400).json({ error: 'Multiplicateur invalide (0.1 – 50)' });
    // FIX : conversion multiplicateur UI → ratio de fork du moteur réel (fraction du solde parent transférée au child)
    //   m ≤ 1  → ratio = m (direct)
    //   m > 1  → ratio = min(0.95, m/(m+1)) — monotone, asymptote vers 1
    const ratio = m <= 1 ? m : Math.min(0.95, m / (m + 1));
    if (!botEngine.pool.updateForkRatio(req.params.botId, ratio)) return res.status(404).json({ error: 'Bot non trouvé ou ratio invalide' });
    res.json({ ok: true, message: `Multiplicateur mis à jour pour ${req.params.botId}` });
});

app.post('/api/stop', requireAdmin, async (req, res) => {
    try {
        const r = await botEngine.stop({ closeAll: !!(req.body && req.body.closeAll) });   // FIX : moteur réel — async, log interne
        res.json({ ok: true, isRunning: r.isRunning, closed: r.closed });
    } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

app.post('/api/resume', requireAdmin, async (_, res) => {
    try {
        const r = await botEngine.resume();   // FIX : moteur réel — async, log interne
        res.json({ ok: true, isRunning: r.isRunning });
    } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

/* ────── Trade (validation Joi) ───────── */
const tradeSchema = Joi.object({
    symbol: Joi.string().max(20).required(),
    side:   Joi.string().valid('BUY', 'SELL', 'CLOSE').required()
}).options({ stripUnknown: true });

app.post('/api/trade', requireAdmin, async (req, res) => {
    const { error, value } = tradeSchema.validate(req.body || {});
    if (error) return res.status(400).json({ error: error.details[0].message || 'Trade invalide' });
    try {
        const result = await botEngine.manualTrade(value.symbol, value.side);   // FIX : moteur réel — renvoie {profit}
        io.emit('trade', { symbol: value.symbol, direction: value.side, profit: result.profit });
        res.json({ ok: true, profit: result.profit });
    } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

app.put('/api/config', requireAdmin, (req, res) => {
    try {
        const applied = botEngine.updateConfig(req.body || {});
        res.json({ ok: true, applied });
    } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

/* ────────────────────────────────────── */
/*        8. 404 API + UI (statique/SPA)   */
/* ────────────────────────────────────── */
app.use('/api', (_, res) => { res.status(404).json({ error: 'Route inconnue' }); });

/* FIX : libs de graphiques servies en local (node_modules) — plus de dépendance au CDN.
   Le front essaie ces routes d'abord et retombe sur le CDN si elles manquent. */
const VENDOR_FILES = {
    '/vendor/lightweight-charts.js': path.join(__dirname, 'node_modules', 'lightweight-charts', 'dist', 'lightweight-charts.standalone.production.js'),
    '/vendor/chart.umd.js':          path.join(__dirname, 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js')
};
for (const [route, file] of Object.entries(VENDOR_FILES)){
    app.get(route, (_, res) => {
        if (!fs.existsSync(file)) return res.status(404).end();
        res.type('application/javascript').sendFile(file);
    });
}

/* FIX : le statique pointe TOUJOURS vers public/ — l'ancien repli sur index.html à la racine
   faisait servir express.static(__dirname) quand public/index.html manquait, exposant .env,
   data/*.json et tout le code source. public/ manquant → erreur explicite au démarrage
   (startServer) au lieu d'une fuite silencieuse. */
const PUBLIC_DIR = path.join(__dirname, 'public');
const INDEX      = path.join(PUBLIC_DIR, 'index.html');
app.use(express.static(PUBLIC_DIR, { index: false, extensions: ['html'] }));

function serveIndex(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).end();
    res.sendFile(INDEX);
}
app.get('/', serveIndex);
app.use((req, res, next) => {                       // fallback SPA pour tout GET non-API
    if (req.method === 'GET' && !req.path.startsWith('/api')) return serveIndex(req, res);
    next();
});

/* ────────────────────────────────────── */
/*        9. Lancement & arrêt propre      */
/* ────────────────────────────────────── */
const timers = [];

function startServer() {
    if (!fs.existsSync(INDEX)) {
        console.error(`\n❌ Interface introuvable : ${INDEX}\n   Le dossier public/ est requis au même niveau que server.js.\n`);
        process.exit(1);
    }
    let host;
    try { host = resolveBindHost(); }
    catch (e) { console.error(`\n❌ ${e.message}\n`); process.exit(1); }

    /* SÉCURITÉ : sans ADMIN_API_KEY dans .env, une clé aléatoire est générée pour ce run et
       affichée une seule fois — les routes admin ne sont jamais ouvertes. Pour une clé stable
       d'un run à l'autre : ajoutez ADMIN_API_KEY=<votre clé> dans .env. */
    if (!ADMIN_KEY) {
        ADMIN_KEY = crypto.randomBytes(24).toString('hex');
        console.log('🔑 ADMIN_API_KEY absente de .env → clé aléatoire générée pour ce run :');
        console.log(`   ${ADMIN_KEY}`);
        console.log('   → Coller cette clé dans le champ « Clé admin » du dashboard (Réglages).');
        console.log('   → Pour une clé fixe : ADMIN_API_KEY=<votre clé> dans .env\n');
    }

    refreshEurRate().catch(() => {});   // premier taux réel dès le démarrage
    eurTimer = setInterval(() => { refreshEurRate().catch(() => {}); }, Math.max(5000, Number(process.env.EUR_RATE_CACHE_MS || 15000)));

    server.listen(PORT, host, () => {
        const url = host === '::1' ? `http://[::1]:${PORT}` : `http://${host === 'localhost' ? 'localhost' : host}:${PORT}`;
        console.log(`🚀 Dashboard : ${url} (écoute sur ${host})`);
        console.log(`   Marchés   : temps réel — Kraken public · ${PAIRS.join(', ')}`);
        /* FIX : affichage basé sur EXECUTION_MODE (la variable qui pilote réellement l'exécuteur) —
           avant, TESTNET affichait « testnet/mainnet » sans aucun lien avec le mode d'exécution. */
        console.log(`   Mode      : exécution ${EXECUTION_MODE}${EXECUTION_MODE === 'paper' ? ' (simulation)' : ' (ORDRES RÉELS Kraken)'} · Admin : ${ADMIN_KEY ? 'activé' : 'mode dev (sans clé, local uniquement)'}`);

        marketData.start();                             // historique M1 + WS cours réels

        ensureAiServer()                                // IA : vérifie le backend (Bionic 1235 / LM Studio 1234) + résout le modèle
            .then(st => { if (!st.ok) console.warn(`[IA] ⚠️ IA indisponible au démarrage (${st.reason || st.detail}) — mode dégradé (HOLD)`); })
            .catch(err => console.warn(`[IA] ⚠️ ${err.message} — mode dégradé (HOLD)`))
            .then(() => botEngine.init())
            .then(() => {
                timers.push(setInterval(() => {                       // diffusion à 1 Hz — le moteur réel tourne en interne, on n'émet que l'état allégé
                    try { io.emit('state', enrichState(botEngine.getState(), marketData)); }
                    catch (e) { console.error(e); }
                }, 1000));

                timers.push(setInterval(() => {                        // purge du rate-limit
                    const now = Date.now();
                    for (const [ip, arr] of writeHits) if (!arr.some(t => now - t < 60000)) writeHits.delete(ip);
                }, 120000));

                io.emit('state', enrichState(botEngine.getState(), marketData));
                io.emit('log', { t: Date.now(), level: 'info', message: 'Bot connecté et initialisé' });
            })
            .catch(err => { console.error('❌ Erreur init bot :', err); process.exit(1); });
    });

    /* Erreur d'écoute (ex. port déjà occupé) — message clair au lieu du crash brut */
    server.on('error', err => {
        if (err.code === 'EADDRINUSE') {
            let holder = '';                                   // détecte le PID qui occupe le port
            try {
                const out = execSync('netstat -ano', { encoding: 'utf8' });
                for (const line of out.split(/\r?\n/)) {
                    if (/LISTENING/.test(line) && new RegExp(`[:.]${PORT}\\s`).test(line)) {
                        holder = line.trim().split(/\s+/).pop(); break;
                    }
                }
            } catch (_) {}
            console.error(`\n❌ Port ${PORT} déjà utilisé : une autre instance du serveur tourne encore.`);
            if (holder) console.error(`   Processus qui l'occupe : PID ${holder}`);
            console.error(`   Arrêt rapide :  taskkill /F /PID ${holder || '<numéro>'}`);
            console.error(`      (ou exécutez arreter.bat, ou changez PORT dans .env)\n`);
        } else {
            console.error('❌ Erreur serveur :', err.message);
        }
        process.exit(1);
    });

    process.on('SIGINT', () => shutdown('SIGINT').catch(() => {}));
    process.on('SIGTERM', () => shutdown('SIGTERM').catch(() => {}));
    process.on('SIGBREAK', () => shutdown('SIGBREAK').catch(() => {}));   // Windows : Ctrl+Break / fermeture de la console
}

let closing = false;
async function shutdown(sig) {
    if (closing) {                                        // 2e Ctrl+C → arrêt forcé immédiat
        console.log('\n⚡ Arrêt forcé...');
        process.exit(1);
    }
    closing = true;
    const safety = setTimeout(() => {                      // filet de sécurité : sortie forcée si une étape bloque
        console.error('⏱️  Arrêt trop long — sortie forcée.');
        process.exit(1);
    }, 25000).unref();
    console.log(`\n🛑 ${sig} – arrêt propre...`);
    try { marketData.close(); } catch (_) {}               // flux marchés Kraken
    try { await botEngine.shutdownForProcess(); } catch (_) {}   // FIX : moteur réel — halt() n'existe plus
    timers.forEach(clearInterval);
    clearInterval(eurTimer);                              // timer EUR (n'était jamais purgé)
    try { io.close(() => {}); } catch (_) {}              // clients Socket.IO
    try { await stopAiServer(); } catch (_) {}             // IA : arrête LM Studio si c'est le bot qui l'a lancé (jamais Bionic)
    try { server.close(() => process.exit(0)); } catch (_) {}
    try { server.closeAllConnections?.(); } catch (_) {}  // coupe les keep-alive (onglet dashboard ouvert) pour ne pas attendre
}

if (require.main === module) startServer();   // FIX : ne pas écouter au require — les tests de routes chargent l'app sans démarrer le serveur

module.exports = { app, botEngine, marketData, startServer, resolveBindHost, isLocalHost };
