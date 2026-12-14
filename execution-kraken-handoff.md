# Prise de relais — Module d'exécution réelle Kraken (CryptoMelio)

> **Nature** : prompt de reprise **prêt à exécuter** (pour la prochaine session) pour implémenter
> le module d'exécution de **vrais orders Kraken** (REST v1 + WebSocket v2 privés), hooké en aval
> du moteur papier, **sans casser aucune fonctionnalité existante**.
>
> **État actuel** : mode **paper 100 %**. La migration Binance→Kraken (couche données) est
> terminée et validée (voir `migration-kraken.md`) : 0 référence `binance`, paires en `USD`,
> base USD + conversion EUR temps réel via `eurRate` (source Kraken), 126/126 tests verts.
> Aucune code d'exécution réelle n'existe encore (aucun HMAC, aucun endpoint `/0/private`,
> aucun `GetWebSocketsToken`).
>
> **Règle d'or (contrainte utilisateur)** : *« sans casser les fonctionnalités existantes »*,
> *« tout doit être bon avant d'arrêter, aucune erreur, aucun bug, de syntaxe, d'affichage, de
> calcul, de logique »*. → Le **papier reste la source de vérité** et la logique synchrone
> (`openPosition` / `closePosition`) est **inchangée**. L'exécution réelle est un **hook
> asynchrone, non bloquant**, désactivé par défaut (paper) et sans clé.
>
> ⚠️ **Ce module est en attente de validation en DIRECT contre l'API Kraken** avant toute clé
> réelle. Kraken spot : **pas de testnet auto-service** (UAT = contact équipe API ; le démo
> Futures a été décommissionné le 14/07/2026). La **signature est vérifiée OFFLINE** contre
> l'exemple connu-bon des docs (§6.1). Les endpoints/orders réels nécessitent un test en direct.

---

## 0. État actuel (vérifié)

| Fait | Valeur vérifiée |
|---|---|
| Mode d'exécution | `EXECUTION_MODE=paper` (`.env`), `TESTNET=true` (variable conservée rétrocompat). |
| Clés Kraken | `KRAKEN_API_KEY=` / `KRAKEN_SECRET_KEY=` **vides**. Lues **uniquement** pour l'affichage de l'état (`server.js` L567-568). |
| Moteur papier | `BotAccount` (bot.js L439+) : `openPosition` (L522), `closePosition` (L598), `managePosition` (SL/TP/trailing), `equity()`, `checkSafety()`. **Synchrone**, retourne `{ok, pos}` / `{ok, net}`. |
| Points d'appel `openPosition` | bot.js L1163 (`PairEngine.maybeEnter`, signal stratégie), L2653 (`BotEngine.manualTrade`, dashboard). |
| Points d'appel `closePosition` | bot.js L711 (SL) & L720 (TP) dans `managePosition` ; L1429 (`Bot.stop` pause) ; L1467 (`Bot.die` faillite) ; L2632 (`BotEngine.manualTrade` CLOSE). |
| Construction `BotAccount` | bot.js L1324, dans le constructeur de la classe `Bot` (L1309), qui reçoit `pool`. |
| Construction du pool | `server.js` L459 : `new CryptoBot(process.env)` → `CryptoBot` ctor (bot.js L2342) → `new BotPool(env)` (L1612). `env === process.env`. |
| Helpers réutilisables | `fetchWithTimeout` (bot.js L21), `krakenWsSymbol` (L68), `num`/`r2`/`r6`/`rPx`/`toBool` — mais **pas exportés** ; le module d'exécution est autonome. |
| Tests actuels | `node --test` → 126/126 verts. `test/mutation-tracking.test.js` garantit que bot.js ne contient que des URLs publiques Kraken. |

**Conclusion** : l'exécution réelle doit être un **nouveau module autonome** (`krakenExecutor.js`)
hooké dans `BotAccount.openPosition` / `closePosition`. Le papier ne change jamais.

---

## 1. Décisions à prendre par l'utilisateur (AVANT d'exécuter)

1. **Reste en paper (A) ou passe en exécution réelle (B/C) ?**
   - **A** = rien à faire : le bot reste en simulation. *Recommandé tant que le testnet n'est pas disponible.*
   - **B** = Kraken Spot **UAT** : nécessite un contact avec l'équipe API Kraken (pas auto-service).
   - **C** = Compte Kraken **réel** : clés réelles.
2. **Type d'orders** : `market` (recommandé — le moteur papier utilise « dernier prix + slippage ») ou `limit` ?
3. **Budget max par bot** et **budget total** (plafond de sécurité à imposer dans l'exécuter) ?
4. **Quelles paires** exécuter en réel ?
5. **Mode dry-run** : ajouter un mode où les orders sont préparés + loggés mais **non envoyés** (recommandé pour tester le wiring sans clé réelle) ?

> ⚠️ Tant que la réponse à (1) est **A**, ou que le test en direct (§6.3) n'est pas passé,
> **ne configure jamais de clé réelle** et garde `EXECUTION_MODE=paper`.

---

## 2. Architecture

- **Nouveau module autonome** : `krakenExecutor.js` (require depuis bot.js seulement).
  - `krakenSignature(uriPath, nonce, body, secret)` — signature HMAC-SHA512 (§3).
  - `class KrakenClient` — client REST privé (signing + `fetchWithTimeout`).
  - `createKrakenExecutor(env)` — retourne un exécuteur ou `null` (paper / pas de clés).
- **Intégration dans bot.js** (seul point de contact) :
  - `BotPool` ctor (L1612) : `this.executor = createKrakenExecutor(env);`
  - `Bot` ctor (L1324) : passer `executor: pool.executor` au `BotAccount`.
  - `BotAccount` ctor (L439) : `this._executor = executor || null;`
  - `openPosition()` : après le succès papier (avant `return { ok: true, pos }`), appeler
    `this._maybeRealOrder('open', {...})`.
  - `closePosition()` : après le succès papier (avant `return { ok: true, net }`), appeler
    `this._maybeRealOrder('close', {...})`.
  - Nouvelle méthode `BotAccount._maybeRealOrder(action, opts)` (hook async, `.catch` → log).
- **Pourquoi un hook async non bloquant** : `openPosition`/`closePosition` sont appelés depuis des
  chemins **synchrone** (`managePosition` R1/R2 → `closePosition(...).ok`). Les rendre async
  casserait `.ok` (deviendrait une Promise) → le papier doit rester synchrone. L'exécution réelle
  est un **fire-and-await** : si elle échoue, on log `error` + `warn`, on ne touche pas le papier.
- **Garde-fous** : `EXECUTION_MODE === 'paper'` → l'exécuter est `null` → **jamais** d'appel réseau.
  Pas de clés → `null`. Donc le mode paper est 100 % protégé.

### Divergence papier/échange (risque à documenter)
Le papier est la source de vérité. Si un order réel échoue (réseau/API), le papier croit que la
position est ouverte alors que l'exchange ne l'est pas. **Mitigations recommandées** (à implémenter
par la prochaine session) :
- Log `error` **bruyant** à chaque échec d'order réel.
- **Réconciliation au démarrage** : si l'exécuter est actif, appeler `getOpenOrders()` et
  réconcilier avec les positions papier (fermer au papier celles non présentes sur l'exchange,
  ou signaler la divergence).
- (Optionnel) garder le `txid` de l'order ouvert pour annuler à la fermeture au lieu d'un nouveau
  market sell/buy.

---

## 3. Spécification exacte Kraken v1 (signing + endpoints) — VÉRIFIÉE

### 3.1 Signature (HMAC-SHA512) — ALGORITHEME VÉRIFIÉ OFFLINE

Formule (docs kraken.com, guide *Spot REST Authentication*) :

```
API-Sign = base64( HMAC-SHA512(
                     key = base64decode(secret),
                     msg = uriPath + SHA256(nonce + body)
                   ) )
```

| Variable | Valeur / règle |
|---|---|
| `uriPath` | La partie de l'URL commençant par `/0/private` (ex. `/0/private/AddOrder`). |
| `nonce` | Entier non régressif, en **millisecondes** : `Date.now().toString()`. Doit toujours croître. |
| `body` | La **chaîne exacte** qui sera envoyée dans le body HTTP (elle-même contenant la nonce). |
| `secret` | La clé privée (secret) Kraken, **base64-decodée** avant d'être utilisée comme clé HMAC. |
| En-têtes | `API-Key` = clé publique, `API-Sign` = signature (base64). **Pas** d'en-tête `Signature`. |

> **L'invariant critique** : le corps signé (`nonce + body`) doit être **exactement** la même
> chaîne que celle envoyée dans le body HTTP. Tant que `body` est construit une seule fois et
> réutilisé pour signer et pour envoyer, la signature est valide quel que soit l'ordre des
> paramètres.

**Exemple connu-bon (fourni par les docs) — à utiliser comme test unitaire offline :**

| Field | Value |
|---|---|
| Private Key | `kQH5HW/8p1uGOVjbgWA7FunAmGO8lsSUXNsu3eow76sz84Q18fWxnyRzBHCd3pd5nE9qa99HAZtuZuj6F1huXg==` |
| Nonce | `1616492376594` |
| Encoded Payload | `nonce=1616492376594&ordertype=limit&pair=XBTUSD&price=37500&type=buy&volume=1.25` |
| URI Path | `/0/private/AddOrder` |
| **API-Sign attendu** | `4/dpxb3iT4tp/ZCVEwSnEsLxx0bqyhLpdfOpc6fn7OR8+UClSV5n9E6aSS8MPtnRfp32bAb0nmbRn6H8ndwLUQ==` |

### 3.2 Endpoints privés & paramètres

**Note d'API** : Kraken a deux générations d'endpoints privés. La **nouvelle API** (docs
`docs.kraken.com/api/docs`, spec OpenAPI `spot-rest.yaml`) utilise des **endpoints
`AddOrder`/`CancelOrder`** et un **body JSON** avec le paramètre `ordertype`. L'**API legacy**
utilise `/0/private/Order` / `/0/private/Cancel` avec un body **form-encoded** et le paramètre
`order`. Les deux utilisent la **même signature**. Le client par défaut ci-dessous cible la
**nouvelle API (JSON)** ; le repli legacy est noté.

| Operation | Nouvelle API (JSON) | API legacy (form) | Paramètres |
|---|---|---|---|
| Placer une order | `POST /0/private/AddOrder` | `POST /0/private/Order` | `pair` (req), `type` buy/sell (req), `ordertype`/`order` market/limit (req), `volume` (req, base), `price` (limit), optionnel `cl_ord_id`/`userref`. |
| Annuler une order | `POST /0/private/CancelOrder` | `POST /0/private/Cancel` | `pair`, `txid` (ou `userref` / `cl_ord_id`). |
| Open orders | `POST /0/private/OpenOrders` | idem | `pair` (opt), `trades` (opt bool). |
| Balance | `POST /0/private/Balance` | idem | `asset`/`pair`/`tx` (opt). |
| Token WS | `POST /0/private/GetWebSocketsToken` | idem | — |

**Paramètres d'order (nouvelle API)** — requêtes : `nonce` (int), `pair`, `type`, `ordertype`, `volume` (string). Optionnel : `price` (string, limit), `cl_ord_id`, `userref`, `reduce_only`, `timeinforce`.

### 3.3 Authentification WebSocket v2 (canal privé)

1. `POST /0/private/GetWebSocketsToken` (signé) → `{ result: { token: "..." } }`.
2. Connecter à `wss://ws.kraken.com/v2`.
3. Envoyer l'auth : `{"method":"auth","params":{"token":"<token>"}}`.
4. S'abonner aux canaux privés, ex. `{"method":"subscribe","params":{"channel":"openOrders"}}`.
5. Le token **expire en ~15 min** → à rafraîchir (`GetWebSocketsToken` + ré-auth).

> Le canal privé WS est **optionnel** pour ce module (le bot a déjà ses flux publics). Il sert
> à surveiller l'état des orders/balances en temps réel. À implémenter seulement si la
> réconciliation en temps réel est souhaitée.

---

## 4. Code — `krakenExecutor.js` (complet, à créer)

```js
'use strict';
/* ════════════════════════════════════════════════════════════════════════════
   krakenExecutor.js — Exécution de VRAIS orders Kraken (REST v1 + WS v2)
   ---------------------------------------------------------------------------
   • Module AUTONOME : ne touche PAS au moteur papier (bot.js).
   • Actif UNIQUEMENT si EXECUTION_MODE ∈ {testnet, live} ET clés API présentes.
   • Tous les appels réseau sont asynchrones. L'intégration dans bot.js est un hook
     NON BLOQUANT : le papier reste la source de vérité ; la logique synchrone
     (openPosition / closePosition) est inchangée.
   • ⚠️ À valider EN DIRECT contre l'API Kraken avant toute clé réelle.
     - La signature est vérifiée OFFLINE contre l'exemple connu-bon des docs (§6.1).
     - Les endpoints/orders réels nécessitent un test en direct (pas de testnet auto-service
       sur Kraken spot ; UAT = contact équipe API).
   ════════════════════════════════════════════════════════════════════════════ */

const crypto = require('crypto');

const baseFetch = (typeof globalThis.fetch === 'function')
  ? globalThis.fetch.bind(globalThis)
  : (require('node-fetch').default || require('node-fetch'));

function fetchWithTimeout(url, init = {}, ms = 10000) {
  if (!baseFetch) return Promise.reject(new Error('fetch indisponible (Node >=18 requis ou node-fetch)'));
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const t = setTimeout(() => { controller.abort(); reject(new Error(`timeout après ${ms}ms`)); }, ms);
    Promise.resolve(baseFetch(url, { ...init, signal: controller.signal }))
      .then((r) => { clearTimeout(t); resolve(r); })
      .catch((e) => { clearTimeout(t); reject(e); });
  });
}

const REST_BASE = 'https://api.kraken.com';

/*
 * Signature Kraken v1 (spot). VÉRIFIÉE OFFLINE contre l'exemple connu-bon des docs
 * (docs.kraken.com/api/docs/guides/spot-rest-auth) — voir test kraken-executor.test.js (§6.1).
 *
 *   API-Sign = base64( HMAC-SHA512(
 *                       key = base64decode(secret),
 *                       msg = uriPath + SHA256(nonce + body)
 *                     ) )
 *
 *   - uriPath : la partie de l'URL commençant par "/0/private" (ex. "/0/private/AddOrder").
 *   - nonce   : entier non régressif (Date.now().toString(), millisecondes).
 *   - body    : la chaîne exacte qui sera envoyée (elle-même contenant la nonce).
 *   L'invariant : le corps signé (nonce + body) doit être exactement celui envoyé dans le body HTTP.
 */
function krakenSignature(uriPath, nonce, body, secret) {
  const sha256  = crypto.createHash('sha256').update(nonce + body).digest();
  const message = Buffer.concat([Buffer.from(uriPath, 'utf8'), sha256]);
  const key     = Buffer.from(secret, 'base64');
  const hmac    = crypto.createHmac('sha512', key);
  hmac.update(message, 'binary');
  return hmac.digest('base64');
}

class KrakenClient {
  constructor({ apiKey, secret, baseUrl = REST_BASE, timeoutMs = 10000, bodyFormat = 'json' }) {
    this.apiKey = apiKey;
    this.secret = secret;
    this.baseUrl = baseUrl;
    this.timeoutMs = timeoutMs;
    this.bodyFormat = bodyFormat;   // 'json' (nouvelle API) ou 'form' (API legacy)
  }

  /* Construit le body exact (chaîne) qui sera envoyé, et la signature correspondante.
     Le même corps est signé et envoyé → invariant d'exactitude garanti. */
  _buildBodyAndSign(uriPath, params) {
    const nonce = Date.now().toString();
    let bodyStr;
    if (this.bodyFormat === 'form') {
      const pairs = ['nonce=' + nonce, ...Object.entries(params)
        .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)];
      bodyStr = pairs.join('&');
    } else {
      bodyStr = JSON.stringify({ nonce, ...params });
    }
    const signature = krakenSignature(uriPath, nonce, bodyStr, this.secret);
    return { bodyStr, signature };
  }

  async _request(uriPath, params = {}) {
    const { bodyStr, signature } = this._buildBodyAndSign(uriPath, params);
    const url = `${this.baseUrl}${uriPath}`;
    const res = await fetchWithTimeout(url, {
      method: 'POST',
      headers: {
        'API-Key': this.apiKey,
        'API-Sign': signature,
        'Content-Type': this.bodyFormat === 'form' ? 'application/x-www-form-urlencoded' : 'application/json',
      },
      body: bodyStr,
    }, this.timeoutMs);
    if (!res.ok) throw new Error(`Kraken HTTP ${res.status}`);
    const json = await res.json();
    if (json.error && json.error.length) throw new Error('Kraken: ' + json.error.join(', '));
    return json;
  }

  /* ── Endpoints privés ─────────────────────────────────────────────── */

  /* Placer une order.
     { pair, type: 'buy'|'sell', ordertype: 'market'|'limit', volume, price?, validate? }
     - validate=true : SIMULE l'order (vérifie les détails/erreurs) SANS l'envoyer — la réponse
       ne contient jamais d'order ID et aucun argent n'est déplacé. Idéal pour tester la
       construction des orders SANS mettre d'argent (mais avec un compte réel + clés API).
     Nouvelle API : /0/private/AddOrder + paramètre "ordertype".
     Repli legacy : /0/private/Order + paramètre "order" + bodyFormat='form'. */
  async placeOrder({ pair, type, ordertype = 'market', volume, price = null, validate = false }) {
    const params = { pair, type, ordertype, volume: String(volume) };
    if (price != null) params.price = String(price);
    if (validate) params.validate = 'true';
    return this._request('/0/private/AddOrder', params);
  }

  async cancelOrder({ pair, txid }) {
    const params = { pair };
    if (txid != null) params.txid = txid;
    return this._request('/0/private/CancelOrder', params);
  }

  async getOpenOrders() { return this._request('/0/private/OpenOrders', {}); }
  async getBalance()     { return this._request('/0/private/Balance', {}); }
  async getWsToken()     { return this._request('/0/private/GetWebSocketsToken', {}); }
}

/*
 * Fabrique l'exécuter selon le mode et la présence des clés.
 * Retourne null en paper, ou si les clés sont absentes (pas d'exécution réelle).
 */
function createKrakenExecutor(env) {
  const mode = String(env.EXECUTION_MODE ?? 'paper').toLowerCase();
  const apiKey = env.KRAKEN_API_KEY;
  const secret = env.KRAKEN_SECRET_KEY;
  if (!(mode === 'testnet' || mode === 'live')) return null;
  if (!apiKey || !secret) return null;
  const client = new KrakenClient({ apiKey, secret });
  return {
    mode,
    client,
    placeOrder: (opts) => client.placeOrder(opts),
    closeOrder: (opts) => client.placeOrder({
      pair: opts.symbol,
      type: opts.direction === 'BUY' ? 'sell' : 'buy',
      ordertype: 'market',
      volume: opts.qty,
    }),
  };
}

module.exports = { KrakenClient, krakenSignature, createKrakenExecutor, fetchWithTimeout };
```

---

## 5. Intégration dans `bot.js` (diff exacte, à appliquer)

> **Objectif** : hook non bloquant. `openPosition`/`closePosition` restent synchrone et retournent
> la même forme. Aucune autre ligne du papier n'est modifiée.

### 5.1 — require (après L10, après `const { DEFAULT_WEIGHTS } = require('./strategies');`)

```js
const { createKrakenExecutor } = require('./krakenExecutor');
```

### 5.2 — `BotPool` constructor (L1612, juste après L1623 `this.executionMode = ...`)

> **Attention** : la ligne `this.executionMode = String(env.EXECUTION_MODE ?? 'paper').toLowerCase();` est **doublée** — elle existe aussi à L2345 dans le constructeur `CryptoBot`. L'insertion doit se faire dans **`BotPool` (L1623)**, juste avant la ligne unique `this.autoForkEnabled = this.executionMode !== 'live';` (qui n'existe que dans `BotPool`). Utilise cette ligne comme ancrage pour éviter de modifier `CryptoBot`.

```js
    this.executionMode = String(env.EXECUTION_MODE ?? 'paper').toLowerCase();

    // Module d'exécution réelle (Kraken) — null en paper ou si pas de clés API.
    this.executor = createKrakenExecutor(env);
```

### 5.3 — `Bot` constructor (L1324, au `new BotAccount({...})`)

```js
    this.account = new BotAccount({
      id: this.id,
      walletId: this.walletId,
      balance,
      maxDrawdown: this.config.maxDrawdown,
      hooks: { save: () => pool.saveState() },
      executor: pool.executor,   // NOUVELLE LIGNE
    });
```

### 5.4 — `BotAccount` constructor (L439, après `this._hooks = hooks;`)

```js
    this._hooks = hooks;
    this._executor = executor || null;   // NOUVELLE LIGNE
```

### 5.5 — `openPosition` (L522, juste avant `return { ok: true, pos };`)

```js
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
```

### 5.6 — `closePosition` (L598, juste avant `return { ok: true, net: r2(net) };`)

```js
    this.log('trade', `${net >= 0 ? '✅' : '🛑'} ${symbol} fermé (${reason}) @ ${r2(exit)} | PnL net ${net >= 0 ? '+' : ''}${r2(net)}`);
    this.emit('trade', { type: 'close', botId: this.id, symbol, direction: pos.direction, net: r2(net), reason, exit: r2(exit) });

    this.save();

    // ── Exécution réelle (testnet/live) — hook async, NON bloquant ──
    this._maybeRealOrder('close', { symbol, direction: pos.direction, qty: pos.qty, price: exit, reason });

    return { ok: true, net: r2(net) };
```

### 5.7 — Nouvelle méthode `_maybeRealOrder` (à ajouter dans `BotAccount`, ex. juste après `closePosition`)

```js
  /* Hook d'exécution réelle : feu d'ordre Kraken (async, non bloquant) seulement si l'exécuter
     est actif (testnet/live + clés). En cas d'échec : log error, jamais de crash du papier. */
  _maybeRealOrder(action, opts) {
    if (!this._executor) return;
    const fn = action === 'open' ? this._executor.placeOrder : this._executor.closeOrder;
    fn(opts).catch(e => this.log('error', `[exec] ${action} ${opts.symbol}: ${e.message}`));
  }
```

> **Ne PAS** rendre `openPosition`/`closePosition` async. Leur retour `{ok, pos}` / `{ok, net}`
> doit rester un objet synchrone (utilisé par `managePosition` via `.ok`, et par `manualTrade`).

---

## 6. Plan de test

### 6.1 — Test OFFLINE de la signature (à créer : `test/kraken-executor.test.js`)

Vérifie l'algorithme contre l'exemple connu-bon des docs. **Passé = signature correcte.**

```js
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { krakenSignature } = require('../krakenExecutor');

test('signature Kraken v1 — exemple connu-bon des docs', () => {
  const sig = krakenSignature(
    '/0/private/AddOrder',
    '1616492376594',
    'nonce=1616492376594&ordertype=limit&pair=XBTUSD&price=37500&type=buy&volume=1.25',
    'kQH5HW/8p1uGOVjbgWA7FunAmGO8lsSUXNsu3eow76sz84Q18fWxnyRzBHCd3pd5nE9qa99HAZtuZuj6F1huXg=='
  );
  assert.equal(sig, '4/dpxb3iT4tp/ZCVEwSnEsLxx0bqyhLpdfOpc6fn7OR8+UClSV5n9E6aSS8MPtnRfp32bAb0nmbRn6H8ndwLUQ==');
});
```

### 6.2 — Tests unitaires mockés (à créer / compléter dans `test/kraken-executor.test.js`)

Mocker `fetch` (ou injecter un `baseUrl` fake) pour vérifier :
- Construction du body (JSON) + inclusion de la nonce.
- En-têtes `API-Key` / `API-Sign` présent.
- `placeOrder` → `/0/private/AddOrder` avec les bons paramètres.
- `closeOrder` → côté opposé (BUY→sell, SELL→buy), ordertype market.
- `createKrakenExecutor` → `null` en paper, `null` si pas de clés, objet si live + clés.
- Gestion d'erreur : HTTP non-2xx → throw ; `error: [...]` → throw.

### 6.3 — Vérification EN DIRECT (à faire AVANT toute clé réelle / order réel)

> **Pas de testnet auto-service Kraken spot.** Le testnet Futures a été décommissionné (14/07/2026).
> Le Spot UAT = « qualified clients » → contact équipe API (pas auto-service).
>
> **Bonne nouvelle** : Kraken propose le paramètre **`validate=true`** sur `AddOrder` : il vérifie les
> détails de l'order (erreurs) **sans l'envoyer** — la réponse ne contient jamais d'order ID et
> **aucun argent n'est déplacé**.
>
> ⇒ On peut tester la construction des orders **SANS mettre d'argent**, mais il faut un compte Kraken
> réel + clés API (KYC, **aucun dépôt requis** pour créer le compte ou les clés).

| Étape | Commande / action | Argent ? | Attendu |
|---|---|---|---|
| 1. Balance (lecture) | `getBalance()` avec clés | Non | `error: []` → **signing + auth validés** |
| 2. Open orders (lecture) | `getOpenOrders()` | Non | `error: []` |
| 3. Validation d'order (SANS envoyer) | `placeOrder({pair:'BTCUSD',type:'buy',ordertype:'market',volume:<taille min>,validate:true})` | Non | `error: []`, **pas** de `txid` → ordre valide |
| 4. (Optionnel) Order réel minuscule | `placeOrder({pair:'BTCUSD',type:'buy',ordertype:'market',volume:<taille min>})` | Oui (min) | `result.txid` renvoyé |
| 5. Annulation | `cancelOrder({pair:'BTCUSD',txid:<txid>})` | Oui (min) | `result.count === 1` |
| 6. Repli legacy (si AddOrder rejeté) | `bodyFormat='form'` + `/0/private/Order` + `order` | Non | `error: []` |

**Recommandation** : valider les étapes 1–3 (sans argent) d'abord. Les étapes 4–5 (order réel) n'ont à
être faites qu'après accord explicite de l'utilisateur, avec un budget très restreint et un
kill-switch. **NE PAS** envoyer d'order réel tant que les étapes 1–3 ne sont pas passées.

---

## 7. Feuille de sécurité (checklist)

- [ ] `EXECUTION_MODE=paper` par défaut → `createKrakenExecutor` retourne `null` → **aucun appel réseau** (vérifié par un test).
- [ ] Pas de clés (`KRAKEN_API_KEY`/`KRAKEN_SECRET_KEY` vides) → `null` → aucun appel réseau.
- [ ] L'exécuter ne lit JAMAIS les valeurs des clés dans une réponse (seulement leur présence, comme la route wallet).
- [ ] Les erreurs d'order réel sont loggées (`error`) et **jamais** propargées au papier.
- [ ] Pas de crash du bot si l'ordre réel échoue (le `.catch` du hook).
- [ ] (Recommandé) Budget max par bot / total imposé dans l'exécuter avant d'envoyer un ordre.
- [ ] (Recommandé) Réconciliation au démarrage (paper vs `getOpenOrders`) si exécuter actif.
- [ ] (Recommandé) Mode dry-run disponible pour tester le wiring sans clé réelle.
- [ ] Les clés API ne sont jamais écrites dans un log ni dans une réponse API.

---

## 8. Feuille de vérification — migration d'exécution réussie

### 8.1 Suite de tests
- [ ] `node --test` → **100 % vert** (les 126 existants + les nouveaux `kraken-executor.test.js`).
- [ ] Le test offline de la signature (§6.1) passe.

### 8.2 Chargement sans erreur
- [ ] `node -e "require('./bot.js')"` → OK
- [ ] `node -e "require('./krakenExecutor.js')"` → OK
- [ ] `node -e "require('./server.js')"` → OK

### 8.3 Mode paper intact (règle d'or)
- [ ] Avec `EXECUTION_MODE=paper`, aucun appel réseau privé (pas de `/0/private/`) est issu.
- [ ] Les 126 tests existants (paper positions, mutation tracking, wallet route, etc.) passent **sans modification**.
- [ ] Le dashboard reste 100 % fonctionnel (prix temps réel, conversion EUR, graphique M1, BUY/SELL/CLOSE manuel, fork/kill).
- [ ] `grep -rn "0/private" bot.js` → seulement dans les commentaires/le hook, jamais de code d'ordre actif en paper.

### 8.4 Exécution réelle (uniquement après accord utilisateur + clés)
- [ ] `getBalance()` en direct → `error: []`.
- [ ] `getOpenOrders()` en direct → `error: []`.
- [ ] (Si UAT/réel) order marché minuscule + annulation → succès.
- [ ] Les positions papier restent en cohérence avec l'exchange (réconciliation).

### 8.5 Acceptation finale
- [ ] Aucun log d'erreur récurrent.
- [ ] Aucun bug de syntaxe / d'affichage / de calcul / de logique.
- [ ] Les fonctionnalités existantes sont 100 % préservées.
- [ ] **Mode paper** = état stable et validé (le mode live n'est activé que par décision explicite de l'utilisateur).

---

## 9. Note sur les wallets (réponse à la question de l'utilisateur)

**« Si je rentre mes clés API, les wallets vont se créer tout seul ? » → NON.**

- Les **wallets** sont des **balances papier** créées au bootstrap (`data/wallets.json` : 3 bots —
  `trend_1h` 40 $, `range_15m_mr` 30 $, `breakout_1h_momentum` 30 $). Ils existent indépendamment
  des clés.
- Les **clés API Kraken** (`KRAKEN_API_KEY`/`KRAKEN_SECRET_KEY`) ne font que changer l'**état de
  configuration** affiché dans la modale wallet (`server.js` L567-568 : `configured: true/false`).
  Elles ne créent aucun wallet.
- En **mode paper**, les clés ne sont même pas utilisées (l'exécuter est `null`).
- Si un jour on passe en **live Kraken**, ce sont les clés API Kraken qui piloteront l'exécution
  (via `krakenExecutor.js`), **pas** MetaMask. MetaMask reste le portefeuille personnel de l'utilisateur
  (auto-custody, gratuit) — le bot ne communique pas avec MetaMask.

**« Que faut-il pour passer en test ? »** → voir §1 (décision B/C) et §6.3. Kraken spot n'a pas de
testnet auto-service : soit un contact avec l'équipe API Kraken (UAT), soit un compte réel avec un
budget très restreint. Le module d'exécution doit rester en paper jusqu'à ce que la validation en
direct (§6.3) soit passée.

---

## 10. Ordre d'exécution (checklist de la prochaine session)

1. **Confirmer la décision utilisateur** (§1) : A (restes en paper) / B (UAT) / C (réel).
   - Si **A** → **arrête ici** : le papier est déjà fonctionnel, rien à faire.
2. Créer `krakenExecutor.js` (§4).
3. Appliquer la diff dans `bot.js` (§5.1–§5.7).
4. Créer `test/kraken-executor.test.js` (§6.1 + §6.2).
5. Lancer `node --test` → tous verts.
6. `node -e "require('./bot.js')"` / `require('./krakenExecutor.js')` / `require('./server.js')` → OK.
7. Vérifier que le **mode paper reste intact** (§8.3).
8. (Si B/C) Vérification en direct (§6.3) avec UAT ou compte réel.
9. (Si B/C) Activer `EXECUTION_MODE=testnet|live` + clés → valider l'exécution réelle (§8.4).
10. Mettre à jour la doc (`migration-kraken.md` ou un nouveau `execution-kraken.md`) et la feuille
    de vérification.

> **Rappel** : tant que l'utilisateur n'a pas explicitement validé le passage en réel (B/C) et que
> la validation en direct n'est pas passée, le mode reste **paper** et aucune clé réelle n'est
> configurée.
