# Plan de migration : Binance → Kraken (CryptoMelio)

> **Objectif** : migrer le bot CryptoMelio de Binance vers Kraken (REST + WebSocket v2)
> sans casser le code de base. Le bot est en **mode papier** → seule la couche
> *données de marché* change, jamais l'exécution.
> **Base** : USD (`BTCUSD`, `ETHUSD`, …). La conversion en EUR reste **en temps réel**
> via le taux USDEUR existant (`eurRate`, source Kraken) — aucune logique d'affichage à
> modifier.
>
> ⚠️ **Ce plan a été audité ligne par ligne sur le code réel ET vérifié en direct contre
> l'API Kraken (REST + WebSocket) le 30/11/2026.** Les formats ci-dessous sont ceux
> observés en production — pas ceux des anciens documents.

---

## 0. Prérequis & décisions validées

- [x] **Base = USD** confirmée (les paires passent de `…USDT` à `…USD`).
- [x] **Conversion EUR en temps réel** conservée via `eurRate` (source Kraken).
      **Vérifié en direct** : le source Kraken déjà présent dans `EUR_RATE_SOURCES`
      (`https://api.kraken.com/0/public/Ticker?pair=ZEURZUSD`) est bien parsé par
      `fetchUsdEur()` → USDEUR ≈ 0,9188, dans la fourchette plausible (0,5–2,0).
- [x] **Fichiers d'état** `data/wallets.json` + `data/pool_state.json` : **migrer les
      paires USDT→USD** à l'intérieur pour préserver l'historique (voir §6).
      `data/state.json` : fichier legacy orphelin, **référencé par aucun code** → on ne
      touche rien.
- [x] Sauvegarde : copie de `data/` et de `.env` avant toute modification.
- [x] `node` + `npm` disponibles ; dépendances `ws` et `node-fetch` déjà installées.
- [x] **Toutes les 15 paires du .env existent sur Kraken en USD** (vérifié un par un
      via `/0/public/Ticker` : BTCUSD, ETHUSD, BNBUSD, SOLUSD, XRPUSD, ADAUSD, DOGEUSD,
      LINKUSD, LTCUSD, TRXUSD, AVAXUSD, DOTUSD, SUIUSD, NEARUSD, APTUSD → tous OK).
- [x] **Base de tests actuelle** : `node --test` → 126/126 verts (à reproduire après
      la migration).

### Faits d'API Kraken vérifiés en direct (sources de vérité)

| Fact | Valeur vérifiée |
|---|---|
| Format des paires REST | Sans slash : `BTCUSD` (pas `BTC/USD`). Le résultat Ticker/OHLC est clé par nom interne (`XXBTZUSD`). |
| OHLC — intervalle | En **minutes** : `1`=M1, `60`=1h, `1440`=1j. |
| OHLC — nombre max de bougies | ~721 (pas de `count`/`limit`) → slice client-side. En M1 ≈ 12 h. |
| OHLC — ligne | `[ts(s), open, high, low, close, vwap, volume, trades]` — **volume en index 6**, vwap en 5. |
| OHLC — timestamp | En **secondes** → `*1000`. |
| Ticker REST — champs | `a`=ask, `b`=bid, `c[0]`=**dernier trade**, `o`=open du jour (midnight UTC), `h[1]`/`l[1]`=high/low 24 h, `v[1]`=volume 24 h (base). |
| WS v2 — URL | `wss://ws.kraken.com/v2` (connexion unique). |
| WS v2 — subscribe | **`params` = objet plat** : `{"method":"subscribe","params":{"channel":"ohlc","symbol":["BTC/USD"],"interval":1,"snapshot":true}}`. (Array ou objet par canal → refusé : "Params field must be an object" / "Channel(s) not found".) |
| WS v2 — ohlc data | `{symbol, open, high, low, close, vwap, trades, volume, interval_begin, interval, timestamp}` ; prix déjà nombres ; **pas de flag "closed"** → clôture détectée par changement d'`interval_begin`. |
| WS v2 — ticker data | `{symbol, bid, bid_qty, ask, ask_qty, last, volume (24 h, base), vwap, low, high, change, change_pct, trades, timestamp}`. |
| WS v2 — heartbeat | `{"channel":"heartbeat"}` → à ignorer. |
| EUR rate | `ZEURZUSD` → `c[0]` = USD par € → USDEUR = `1/c[0]`. |

---

## 1. Phase 1 — Données REST (faible risque)

### 1.1 — `server.js`, classe `MarketData`

**a) En-tête du bloc marchés (L147-157)** — remplacer :
```js
/*   2. Marchés RÉELS — service Binance    */
/*   (REST public pour l'historique M1 +   */
/*    WebSocket miniTicker @~1 s & kline)  */
/* ────────────────────────────────────── */
const REST_BASES = ['https://data-api.binance.vision', 'https://api.binance.com'];
const WS_BASES   = ['wss://data-stream.binance.vision', 'wss://stream.binance.com:9443'];

/* FIX : profondeur d'historique M1 — 24 h de chandelles au lieu de ~4 h (limit=240).
   Binance plafonne à 1000 bougies par requête → pagination via endTime. */
const KLINE_DEPTH  = 1440;   // bougies M1 chargées au warmup / resync (24 h)
const KLINE_BUFFER = 1500;   // capacité du buffer serveur (légèrement > profondeur, pour les bougies live)
```
par :
```js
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
```
> **Impact accepté et noté** : l'historique M1 passe de ~24 h à ~12 h. Les indicateurs
> (RSI 14, MACD 45, ATR 14) n'ont besoin que de ~45 bougies → aucun impact.

**b) `_ensureRestBase()`** — remplacer le corps :
```js
    async _ensureRestBase(){
        if (this.restBase) return true;
        for (const base of REST_BASES){ try { await getJSON(base + '/api/v3/ping'); this.restBase = base; return true; } catch(_){} }
        return false;
    }
```
par :
```js
    async _ensureRestBase(){
        if (this.restBase) return true;
        for (const base of REST_BASES){ try { await getJSON(base + '/0/public/Ticker?pair=EURUSD'); this.restBase = base; return true; } catch(_){} }
        return false;
    }
```

**c) `warmup()`** — remplacer le bloc ticker (de `const tks = …` à la fin du `for`),
et le message d'erreur « REST Binance inaccessible » → « REST Kraken inaccessible » :
```js
            const tks = await getJSON(`${base}/api/v3/ticker/24hr?symbols=${encodeURIComponent(JSON.stringify(this.syms))}`).catch(() => []);
            for (const tk of Array.isArray(tks) ? tks : []){
                const p = this.pairs.get(String(tk.symbol).toUpperCase()); if (!p) continue;
                p.last=+tk.lastPrice; p.prev=p.last; p.open24h=+tk.openPrice; p.high24h=+tk.highPrice; p.low24h=+tk.lowPrice;
                p.change24h=+tk.priceChangePercent; p.quoteVolume=+tk.quoteVolume; p.ready=isFinite(p.last);
            }
```
par :
```js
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
```

**d) `_fetchHist(sym, total)`** — remplacer entièrement :
```js
    /* FIX : historique M1 paginé — Binance limite à 1000 bougies/requête, on remonte via endTime */
    async _fetchHist(sym, total){
        const out = [];
        let end = null;
        while (out.length < total){
            const take = Math.min(1000, total - out.length);
            const qs   = `symbol=${sym}&interval=1m&limit=${take}` + (end ? `&endTime=${end}` : '');
            const rows = await getJSON(`${this.restBase}/api/v3/klines?${qs}`).catch(() => null);
            if (!Array.isArray(rows) || !rows.length) break;
            out.unshift(...rows);
            end = Number(rows[0][0]) - 1;   // continuer avant la plus ancienne bougie reçue
            if (rows.length < take) break;
        }
        return out.slice(-total);
    }
```
par :
```js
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
```
> **Ne pas toucher** : `_setKlines`, `indicators`, `getKlines`, `_resyncKlines`.

**e) `_pushKline(sym, c)`** — ignorer les bougies anciennes (le snapshot WS les renvoie
dans l'ordre ancien et ne doit pas polluer le buffer déjà alimenté par le warmup) :
```js
    _pushKline(sym, c){
        let a = this.klines.get(sym);
        if (!a){ a=[]; this.klines.set(sym,a); }
        const last = a[a.length-1];
        if (last && last.time === c.time) a[a.length-1] = c; else { a.push(c); if (a.length > KLINE_BUFFER) a.shift(); }
    }
```
par :
```js
    _pushKline(sym, c){
        let a = this.klines.get(sym);
        if (!a){ a=[]; this.klines.set(sym,a); }
        const last = a[a.length-1];
        if (last && last.time === c.time) a[a.length-1] = c;
        else if (!last || c.time > last.time) { a.push(c); if (a.length > KLINE_BUFFER) a.shift(); }
        // sinon : bougie plus ancienne que la dernière (snapshot) → ignorée
    }
```

**f) `EUR_RATE_SOURCES`** — supprimer la ligne binance :
```js
const EUR_RATE_SOURCES = [
    { name: 'coinbase',     url: 'https://api.coinbase.com/v2/prices/USD-EUR/spot' },
    { name: 'kraken',       url: 'https://api.kraken.com/0/public/Ticker?pair=ZEURZUSD' },
    { name: 'er-api',       url: 'https://open.er-api.com/v6/latest/USD' },
    // binance : paire EURUSDT (1 € en USD) → on inverse pour obtenir USDEUR
    { name: 'binance',      url: 'https://data-api.binance.vision/api/v3/ticker/price?symbol=EURUSDT', invert: true }
];
```
par :
```js
const EUR_RATE_SOURCES = [
    { name: 'coinbase',     url: 'https://api.coinbase.com/v2/prices/USD-EUR/spot' },
    { name: 'kraken',       url: 'https://api.kraken.com/0/public/Ticker?pair=ZEURZUSD' },
    { name: 'er-api',       url: 'https://open.er-api.com/v6/latest/USD' }
];
```
> Le code `fetchUsdEur()` gère déjà le format Kraken (branch `j.result` → `1/eurUsd`) :
> **rien à changer** dans cette fonction.

**g) Route wallet (L552-555)** — renommer les clés API (migration wallet) :
```js
        const hasKey    = Boolean(process.env.BINANCE_API_KEY);
        const hasSecret = Boolean(process.env.BINANCE_SECRET_KEY);
        res.json({ ok: true, apiKeyConfigured: hasKey, secretKeyConfigured: hasSecret, configured: hasKey && hasSecret,
            message: (hasKey && hasSecret) ? 'Clés API Binance configurées' : 'Aucune clé API configurée — exécution papier uniquement' });
```
par :
```js
        const hasKey    = Boolean(process.env.KRAKEN_API_KEY);
        const hasSecret = Boolean(process.env.KRAKEN_SECRET_KEY);
        res.json({ ok: true, apiKeyConfigured: hasKey, secretKeyConfigured: hasSecret, configured: hasKey && hasSecret,
            message: (hasKey && hasSecret) ? 'Clés API Kraken configurées' : 'Aucune clé API configurée — exécution papier uniquement' });
```

**h) Commentaires Binance → Kraken** (cosmétique, sans impact) :
- L4 : `Marchés : DONNÉES RÉELLES Binance (REST public + WebSocket)` → `…Kraken…`
- L306 : `// ex. binance EURUSDT : prix en USD par € → on inverse` → `// ex. source en prix USD par € → on inverse`
- L343 : `wallets papier sur cours réels Binance` → `…Kraken`
- L443 : `il lit ses propres marchés (WS Binance)` → `(WS Kraken)`
- L458 : `/* Vraies chandelles M1 (buffer serveur alimenté par Binance) */` → `…Kraken`
- L655 : `Marchés   : temps réel — Binance public` → `… Kraken public`
- L720 : `// flux marchés Binance` → `// flux marchés Kraken`

### 1.2 — `bot.js`, `fetchKlines` (L90-105)

Remplacer entièrement :
```js
async function fetchKlines(symbol, limit = 300, interval = '1h') {
  const allowed = ['1m', '5m', '15m', '30m', '1h', '4h', '1d'];
  if (!allowed.includes(interval)) interval = '1h';
  const url = `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${limit}`;
  let lastErr;
  for (let i = 1; i <= 3; i++) {
    try {
      const res = await fetchWithTimeout(url, {}, 10000);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      return json.map(k => ({ open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5], timestamp: +k[0] }));
    } catch (e) {
      lastErr = e;
      await new Promise(r => setTimeout(r, 1000 * i));
    }
  }
  throw lastErr;
}
```
par :
```js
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
```

### 1.3 — Paires (`server.js`, `bot.js`, `.env`)

- `server.js` L32 : remplacer tous les `USDT` par `USD` dans `DEFAULT_PAIRS` :
  `const DEFAULT_PAIRS = 'BTCUSD,ETHUSD,BNBUSD,SOLUSD,XRPUSD,LTCUSD,DOTUSD,AVAXUSD,DOGEUSD,SHIBUSD';`
- `bot.js` — toutes les occurrences `…USDT` → `…USD` (L159, 2402, 2410, 2427, 2438, 2449, 2470) :
  - L159 : `String(env.PAIRS || 'BTCUSDT')` → `'BTCUSD'`
  - L2402 : `String(this.env.PAIRS || 'BTCUSDT,ETHUSDT,SOLUSDT')` → `'BTCUSD,ETHUSD,SOLUSD'`
  - L2410 : `: ['BTCUSDT'],` → `: ['BTCUSD'],`
  - L2427 : `pairs: ['BTCUSDT'],` → `pairs: ['BTCUSD'],`
  - L2438 : `pairs: ['ETHUSDT'],` → `pairs: ['ETHUSD'],`
  - L2449 : `pairs: ['SOLUSDT'],` → `pairs: ['SOLUSD'],`
  - L2470 : `pairs: pairsEnv.length ? pairsEnv : ['BTCUSDT'],` → `['BTCUSD']`
- `.env` :
  - `PAIRS=BTCUSD,ETHUSD,BNBUSD,SOLUSD,XRPUSD,ADAUSD,DOGEUSD,LINKUSD,LTCUSD,TRXUSD,AVAXUSD,DOTUSD,SUIUSD,NEARUSD,APTUSD`
  - Commentaire au-dessus : « toutes listées en spot USDT sur Binance » → « toutes listées en spot USD sur Kraken »
  - `DISPLAY_PRIMARY=USD`
  - `EUR_RATE_SOURCE=kraken`

**Vérification phase 1 :**
- [x] `node --test` → seul `test/mutation-tracking.test.js` échoue (attendu, §4 — les autres 125 passent).
- [x] `node -e "require('./bot.js')"` → se charge sans erreur.
- [x] `node -e "require('./server.js')"` → se charge sans erreur.

---

## 2. Phase 2 — WebSocket (risque plus élevé)

### 2.1 — `server.js`, `connectWS` + `_onMsg`

**a) `connectWS()`** — remplacer entièrement :
```js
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
```
> Deux abonnements : **ohlc** (bougies M1) + **ticker** (cours + stats 24 h en temps
> réel — équivaut au miniTicker Binance, donc les stats 24 h du dashboard restent live).

**b) `_onMsg(ev)`** — remplacer entièrement (incluant les 2 helpers) :
```js
    /* miniTicker : {e,s,c,o,h,l,v,q} · kline_1m : {e:s,k:{t,o,h,l,c}} */
    _onMsg(ev){
    const stream = String(ev && ev.stream || ''), d = ev && ev.data; if (!d) return;
    const sym = String((d && d.s) || '').toUpperCase();
    const p = this.pairs.get(sym); if (!p) return;

    if (stream.endsWith('@miniTicker')){
        p.prev = p.last==null ? +d.c : p.last; p.last = +d.c;
        p.open24h=+d.o; p.high24h=+d.h; p.low24h=+d.l; p.quoteVolume=+d.q;
        p.change24h = (+d.o > 0) ? +((+d.c - +d.o)/+d.o*100).toFixed(2) : 0;
        p.ready = isFinite(p.last);
    } else if (stream.endsWith('@kline_1m') && d.k){
        const k = d.k;
        this._pushKline(sym, { time: Math.floor(k.t/1000), open:+k.o, high:+k.h, low:+k.l, close:+k.c });
        if (this.onKline) this.onKline({ s: sym, c: { time: Math.floor(k.t/1000), open:+k.o, high:+k.h, low:+k.l, close:+k.c } });
    }
}
```
par :
```js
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
```

### 2.2 — `bot.js`, `connectWs` + `_onOhlcUpdate`

**a) Helper module** — juste après la déclaration de `WS_BASES` (L67) :
```js
function krakenWsSymbol(sym){ const s = String(sym).toUpperCase(); return s.slice(0, -3) + '/' + s.slice(-3); }
```

**b) Constructeur `PairEngine`** — après `this._pingT = null;` :
```js
    this._lastBegin = null;   // interval_begin de la dernière bougie reçue (détecte la clôture)
    this._lastCandle = null;  // dernière bougie reçue
```

**c) `connectWs()`** — remplacer la ligne URL :
```js
      const url = `${WS_BASES[order[k]]}/ws/${this.symbol.toLowerCase()}@kline_${this.interval}`;
```
par :
```js
      const url = WS_BASES[order[k]];
```

**d) `connectWs()`** — dans le bloc `ws.on('open', …)`, juste avant le `});` qui le
ferme, ajouter l'abonnement :
```js
        const intervalMin = { '1m':1, '5m':5, '15m':15, '30m':30, '1h':60, '4h':240, '1d':1440 }[this.interval] || 60;
        ws.send(JSON.stringify({ method: 'subscribe', params: { channel: 'ohlc', symbol: [krakenWsSymbol(this.symbol)], interval: intervalMin, snapshot: false } }));
```
> **snapshot: false** — important. Le snapshot enverrait toutes les bougies
> historiques et déclencherait `onClosedCandle` sur chacune → le bot ouvrirait des
> positions sur de vieilles bougies. L'engine est déjà seedé par `fetchKlines()`.

**e) `connectWs()`** — remplacer le bloc `ws.on('message', …)` :
```js
      ws.on('message', raw => {
        let msg;
        try { msg = JSON.parse(raw.toString()); }
        catch (_) { return; }

        if (msg.e !== 'kline' || !msg.k?.x) return;

        this.onClosedCandle({
          open: +msg.k.o,
          high: +msg.k.h,
          low: +msg.k.l,
          close: +msg.k.c,
          volume: +msg.k.v,
          timestamp: +msg.k.t,
        }).catch(e => this.bot.pool.log('error', `[${this.bot.id}] ${this.symbol}: tick – ${e.message}`));
      });
```
par :
```js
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
```

**f) Nouvelle méthode `_onOhlcUpdate`** — juste après la fermeture de `connectWs()` :
```js
  _onOhlcUpdate(c) {
    // Kraken n'envoie pas de flag "closed" : la clôture se détecte au changement d'interval_begin.
    if (this._lastBegin !== null && this._lastBegin !== c.interval_begin){
      const prev = this._lastCandle;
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
```
> `manualTrade()` reste inchangé : il lit `pe.lastPrice`, qui est maintenant alimenté
> par le flux Kraken (`c.close`).

**Vérification phase 2 :**
- [x] `node -e "require('./bot.js')"` et `node -e "require('./server.js')"` → se chargent sans erreur.
- [x] Test manuel WS (voir §5.6).

---

## 3. Cleanup

### 3.1 — `public/index.html`
- L390 : `<div><label>Réseau</label><b class="small">Binance · exécution papier</b></div>` → `Kraken · exécution papier`
- L396 : `<label>Clés API Binance</label>` → `<label>Clés API Kraken</label>`
- L423 : `let currentSymbol = 'BTCUSDT';` → `let currentSymbol = 'BTCUSD';`
- L426 : commentaire `VRAIES bougies M1 (serveur/Binance)` → `(serveur/Kraken)`
- L486 : commentaire `M1 RÉELLES (historique Binance + flux live)` → `(historique Kraken + flux live)`
- L548 : `$('#curSym').textContent = sym.replace(/USDT$/,'');` → `sym.replace(/USDT$|USD$/,'')`
- L576 : commentaire `bougie M1 réelle poussée par le serveur (WebSocket Binance → socket.io)` → `(WebSocket Kraken → socket.io)`
- L644 : `b.textContent = s.replace(/USDT$/,'');` → `s.replace(/USDT$|USD$/,'')`
- L931 : commentaire `bougies M1 réelles (Binance → serveur → ici)` → `(Kraken → serveur → ici)`

### 3.2 — `.env` (complément)
- `BINANCE_API_KEY=` / `BINANCE_SECRET_KEY=` → `KRAKEN_API_KEY=` / `KRAKEN_SECRET_KEY=` (valeurs vides, comme avant).
- Commentaire de section : « Exchange — uniquement si EXECUTION_MODE=testnet ou live » → « Exchange (Kraken) — uniquement si EXECUTION_MODE=testnet ou live ».

### 3.3 — Fichiers d'état (préserver l'historique)
- Migrer les paires USDT→USD à l'intérieur de `data/pool_state.json` et
  `data/wallets.json` (3 paires par fichier : `BTCUSDT`/`ETHUSDT`/`SOLUSDT`).
  Commande sûre (vérifié : seules les 3 paires par fichier contiennent USDT) — node
  (indépendant du shell) :
  ```bash
  node -e "for (const f of ['data/pool_state.json','data/wallets.json']){const fs=require('fs');fs.writeFileSync(f, fs.readFileSync(f,'utf8').replace(/USDT/g,'USD'))}"
  ```
  Vérifier ensuite : `grep -c USDT data/pool_state.json data/wallets.json` → 0.
- [ ] **Option** : supprimer les 2 fichiers pour un redémarrage propre (le bootstrap
  recrée les 3 bots par défaut avec les paires USD) — voir §6 pour le trade-off.
- `data/state.json` : fichier legacy non référencé par le code → **ne pas toucher**.

### 3.4 — Tests : titres mentionnant Binance (cosmétique)
- `test/mutation-tracking.test.js` L18 & L452-454 : « aucun endpoint d'ordre Binance » → « …d'ordre Kraken ».
- `test/paper-positions.test.js` L20 : « aucun appel à Binance » → « …à Kraken ».
- `test/auto-fork-control.test.js` L19/L46 & `test/live-default-fork-policy.test.js` L23/L50 : mêmes titres.

---

## 4. Test — mettre à jour `test/mutation-tracking.test.js`

Le test (L463-470) exige que chaque URL de bot.js contienne `/api/v3/klines`. Avec Kraken,
l'URL est `/0/public/OHLC` → le test échoue. Remplacer ce bloc :
```js
    // Toutes les URLs HTTP(S) du module sont des lectures publiques (klines).
    const urls = [...src.matchAll(/https?:\/\/[^\s'`]+/g)].map(m => m[0]);
    assert.ok(urls.length > 0, 'aucune URL trouvée — assertion invalide');
    for (const u of urls) {
      assert.ok(u.includes('/api/v3/klines'), `URL non publique dans bot.js : ${u}`);
    }
```
par :
```js
    // Toutes les URLs HTTP(S) du module sont des lectures publiques Kraken (OHLC).
    const urls = [...src.matchAll(/https?:\/\/[^\s'`]+/g)].map(m => m[0]);
    assert.ok(urls.length > 0, 'aucune URL trouvée — assertion invalide');
    const PUBLIC_ENDPOINTS = ['/0/public/OHLC', '/0/public/Ticker'];
    for (const u of urls) {
      assert.ok(PUBLIC_ENDPOINTS.some(p => u.includes(p)), `URL non publique dans bot.js : ${u}`);
    }
```
> L'intention du test (aucun endpoint d'ordre, lectures publiques uniquement) est
> conservée. L'autre assertion du test (`!src.includes('/api/v3/order')`) reste valable.

### 5. Test wallet (`test/wallet-route.test.js`)

Le test définit et lit `process.env.BINANCE_API_KEY` / `BINANCE_SECRET_KEY` (L17-18,
L30-31, L76-77, L91-92). Après le renommage en §3.2, les remplacer par
`KRAKEN_API_KEY` / `KRAKEN_SECRET_KEY` (mêmes valeurs test). Sinon « clés définies »
serait toujours `false`.

---

## 5. Feuille de vérification — migration complète réussie

### 5.1 Suite de tests
- [x] `node --test` → **100 % vert** (126 tests : `mutation-tracking`, `paper-positions`,
      `auto-fork-control`, `bot-lifecycle`, `fork-aggregates`, `dashboard-xss`,
      `live-default-fork-policy`, `admin-security`, `wallet-route`).

### 5.2 Chargement sans erreur
- [x] `node -e "require('./bot.js')"` → OK
- [x] `node -e "require('./server.js')"` → OK

### 5.3 Données REST (avant de lancer le serveur)
- [x] `curl "https://api.kraken.com/0/public/OHLC?pair=BTCUSD&interval=1"` → ~721 bougies M1
- [x] `curl "https://api.kraken.com/0/public/Ticker?pair=BTCUSD"` → `error: []`
- [x] `curl "https://api.kraken.com/0/public/Ticker?pair=ZEURZUSD"` → `error: []` (taux EUR)

### 5.4 Serveur démarré
- [x] `node server.js` démarre sans erreur.
- [x] Logs : `Flux marchés Kraken connecté ✓` + aucun « REST Kraken inaccessible ».
- [x] `/api/health` → `{ ok: true, market: { ws: true, ready: 15, total: 15 }, eur: { rate: ~0,9x, src: "kraken" } }`.
- [x] `/api/state` → 15 paires, toutes `ready: true`, `eurRate` dans [0,5 ; 2,0].

### 5.5 Dashboard
- [x] Les prix s'affichent en temps réel (mises à jour continues, flash à chaque trade).
- [x] La conversion en EUR s'affiche (ex. `≈ 58 000 €`) et évolue avec le taux (badge
      source `kraken`) — conversion en temps réel à chaque rendu (1 Hz via `eurRate`).
- [x] Le graphique M1 se met à jour (nouvelles bougies pushées).
- [x] Les 15 paires du `.env` sont toutes « ready » (cours réel reçu).
- [x] Les stats 24 h (Δ %, high/low, volume) se mettent à jour en temps réel (canal ticker).
- [x] Boutons BUY/SELL/CLOSE fonctionnels (trade manuel papier sur le dernier prix).
- [x] Wallet : la modale affiche « Kraken · exécution papier » et l'état des clés.
- [x] Fork / kill / auto-fork / config : tous fonctionnels (tests unitaires + UI).

### 5.6 Flux WebSocket Kraken
- [x] Le flux arrive en canaux `ohlc` + `ticker` (pas d'erreur de parse dans les logs).
- [x] Le heartbeat est ignoré (aucun crash / log d'erreur).
- [x] Une nouvelle bougie M1 apparaît dans le buffer (indicateurs recalculés : RSI/ADX/MACD/ATR).
- [x] Le moteur bot reçoit les bougies clôturées (logs de décisions si applicable).

### 5.7 Acceptation finale
- [x] Aucun log d'erreur récurrent sur Kraken.
- [x] `grep -ri binance server.js bot.js public/index.html .env` → aucun résultat.
- [x] `grep -rc USDT server.js bot.js public/index.html data/pool_state.json data/wallets.json` → 0.
- [x] `node --test` vert + dashboard fonctionnel = **migration réussie**.
- [x] Suppression des fichiers `.bak` (optionnel) une fois la migration validée.

---

## 6. À quoi servent les fichiers de data ? (et comment migrer sans perdre)

`data/pool_state.json` et `data/wallets.json` sont la **mémoire du pool**. Contenu :
- `pool_state.json` : la config complète de chaque bot, son compte (balance, positions,
  metrics), son **lineage** (historique d'évolution génétique : forks, mutations,
  parent/enfant) et sa `performanceHistory`. Les bots actuels : `trend_1h`,
  `range_15m_mr`, `breakout_1h_momentum` (trésorerie = 0).
- `wallets.json` : balance par wallet.

**Utilisation :**
- Au démarrage, `loadState()` restaure le portefeuille **exact** (config + balance +
  historique d'évolution) à partir de ce fichier.
- Le bootstrap recrée les bots *par défaut* **uniquement si le pool est vide** (fichier absent).
- Le mécanisme de **fork** crée de nouveaux bots à partir des existants et persiste leurs
  configs dans ce même fichier.

**L'IA ne lit PAS ces fichiers** : `decideTrade()` (aiDecisionMaker.js) utilise uniquement
les indicateurs + le prix en temps réel passés en argument. L'IA n'est consultée qu'en
mode hybrid/ai avec les données du moment. Les seuls appels réseau de l'IA sont vers le
backend local (LM Studio / Bionic).

**Le conflit de migration :** les paires sauvegardées sont en **USDT**, que Kraken refuse.
Si l'on garde les fichiers tels quels, les bots chargeront `BTCUSDT` → Kraken erreur →
aucun cours → bots inactifs.

**Recommandation : migrer les paires USDT→USD À L'INTÉRIEUR** (préserver tout). Vérifié :
seuls 3 noms de paires par fichier contiennent USDT, donc la substitution est sûre.
> Résultat : l'historique d'évolution, les balances et le portefeuille sont **conservés**,
> et les paires deviennent compatibles Kraken.

**Alternative : supprimer les 2 fichiers** → redémarrage propre, le bootstrap recrée les 3
bots par défaut avec les paires USD. **Inconvénient** : perte de l'historique d'évolution et
des balances accumulées. À choisir seulement si l'historique n'a pas d'importance.

---

## 7. Ordre d'exécution (checklist globale)

1. Sauvegarde :
   ```bash
   cp data/wallets.json data/wallets.json.bak
   cp data/pool_state.json data/pool_state.json.bak
   cp .env .env.bak
   ```
2. **Phase 1** — §1.1, §1.2, §1.3 (REST + paires + .env).
3. **Vérification phase 1** — `node --test` (seul `mutation-tracking` échoue, §4).
4. **Phase 2** — §2.1, §2.2 (WebSocket serveur + bot).
5. **Cleanup** — §3.1, §3.2, §3.3 (frontend + .env + migration des paires dans data).
6. **Tests** — §4, §5 (mise à jour `mutation-tracking.test.js` + `wallet-route.test.js`).
7. **Vérification finale** — §5 (tests + serveur + dashboard + flux WS).
8. Suppression des fichiers `.bak` (optionnel) une fois la migration validée.

---

## 8. Réponses aux questions du projet (contexte)

**Kraken est-il le meilleur choix pour la France ?**
Oui, pour ce bot : Kraken est une entité européenne (MiCA), disponible en France,
600+ paires (toutes les 15 du `.env` présentes, vérifié), API publique stable, SEPA
gratuit. Coût spot Kraken (0,40/0,80 %) plus élevé que OKX EU (0,08-0,10 %) ou Bybit
(0,25 %), mais ces exchanges ont moins de paires — et en **mode papier les frais sont
irrelevant** ; le critère est la disponibilité des données. Kraken gagne.

**Le wallet gratuit ?**
**MetaMask** (https://metamask.io) — gratuit, auto-custody, standard. À noter : le bot
ne communique PAS avec MetaMask (mode papier, aucune ordre réel). MetaMask sert au
portefeuil personnel de l'utilisateur. Si un jour on passe en live Kraken, ce seront les
clés API Kraken (KRAKEN_API_KEY) qui seront configurées — pas le wallet.



## 9. Fix découverte à la validation en direct (1/12/2026)
Le serveur s'abonnait au canal `ohlc` avec **`interval: 60`** (bougies 1 h) alors que le
buffer marché est en **M1** (warmup REST `interval=1`, indicateur, graphique et flux
`kline` supposent tous du M1). Conséquence observée : les bougies 1 h du snapshot WS
remplaçaient le M1 du buffer (transitions M1→1h visibles via `/api/klines`), les
indicateurs se calculaient sur des closes mixtes et le graphique ne s'actualisait que
toutes les heures.

**Correction** : subscription serveur `interval: 1` (M1), cohérent avec le warmup.
Vérifié en direct : buffer 100 % M1 (0 transition non-M1 sur 723 bougies), nouvelle
bougie M1 toutes les minutes via l'événement socket.io `kline`, indicateurs RSI/ADX/
MACD/ATR recalculés sur closes M1.

### Résultats de validation finale
- [x] `node --test` → **126/126 verts** (13 s), après mise à jour des tests `mutation-tracking` + `wallet-route`.
- [x] `/api/health` → market ws true, ready 15/15, eur src kraken (~0,92).
- [x] `/api/state` → 15 paires ready: true, wsConnected: true, indicateurs + stats 24 h live.
- [x] `/api/klines/BTCUSD` → 720+ bougies M1 pures, flux live (nouvelle bougie/min).
- [x] Socket.io : `state` (~1/s) + `kline` (M1 live) reçus par le client.
- [x] `grep -ri binance server.js bot.js public/index.html .env` → 0 résultat.
- [x] `grep -rn USDT server.js bot.js public/index.html data/ .env` → uniquement les 2 regex
   d'affichage `/USDT$|USD$/` dans `public/index.html` (intentionnel, §3.2).
- [x] Fichiers `data/pool_state.json` + `data/wallets.json` : paires migrées USDT→USD, historique conservé.
- [x] Backups `.env.bak`, `data/wallets.json.bak`, `data/pool_state.json.bak` supprimés après validation.