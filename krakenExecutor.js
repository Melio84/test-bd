'use strict';
/* ════════════════════════════════════════════════════════════════════════════
   krakenExecutor.js — Exécution de VRAIS orders Kraken (REST v1 + WS v2)
   ---------------------------------------------------------------------------
   • Module AUTONOME : ne touche PAS au moteur papier (bot.js). Il est require
     uniquement par bot.js.
   • Actif UNIQUEMENT si EXECUTION_MODE ∈ {testnet, live} ET clés API présentes.
     Sinon createKrakenExecutor() retourne null → aucun appel réseau.
   • Tous les appels réseau sont asynchrones. L'intégration dans bot.js est un
     hook NON BLOQUANT : le papier reste la source de vérité et la logique
     synchrone (openPosition / closePosition) est inchangée.
   • Le paramètre validate=true permet de simuler un ordre SANS l'envoyer
     (pas d'ID d'ordre, pas d'argent déplacé) — idéal pour tester sans argent.
   • ⚠️ Les endpoints/orders réels doivent être validés en direct contre l'API
     Kraken avant toute clé réelle (pas de testnet auto-service spot).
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
 * (docs.kraken.com/api/docs/guides/spot-rest-auth) — voir test/kraken-executor.test.js.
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
  constructor({ apiKey, secret, baseUrl = REST_BASE, timeoutMs = 10000, bodyFormat = 'json', fetchFn }) {
    this.apiKey = apiKey;
    this.secret = secret;
    this.baseUrl = baseUrl;
    this.timeoutMs = timeoutMs;
    this.bodyFormat = bodyFormat;   // 'json' (nouvelle API) ou 'form' (API legacy)
    this._fetch = fetchFn || fetchWithTimeout;   // injectable pour les tests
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
    const res = await this._fetch(url, {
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
       ne contient jamais d'order ID et aucun argent n'est déplacé.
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
function createKrakenExecutor(env, opts = {}) {
  const mode = String(env.EXECUTION_MODE ?? 'paper').toLowerCase();
  const apiKey = env.KRAKEN_API_KEY;
  const secret = env.KRAKEN_SECRET_KEY;
  if (!(mode === 'testnet' || mode === 'live')) return null;
  if (!apiKey || !secret) return null;
  const client = new KrakenClient({ apiKey, secret, fetchFn: opts.fetchFn });
  return {
    mode,
    client,
    // FIX : mapping du format « bot » ({symbol, direction, qty}) vers le format client
    // ({pair, type, volume}) — avant, l'objet du bot était transmis tel quel à client.placeOrder
    // → pair/type/volume undefined → tout ordre d'ouverture réel échouait côté API.
    placeOrder: (opts) => client.placeOrder({
      pair: opts.symbol,
      type: opts.direction === 'BUY' ? 'buy' : 'sell',
      ordertype: 'market',
      volume: opts.qty,
    }),
    closeOrder: (opts) => client.placeOrder({
      pair: opts.symbol,
      type: opts.direction === 'BUY' ? 'sell' : 'buy',
      ordertype: 'market',
      volume: opts.qty,
    }),
    getOpenOrders: () => client.getOpenOrders(),
    getBalance: () => client.getBalance(),
  };
}

module.exports = { KrakenClient, krakenSignature, createKrakenExecutor, fetchWithTimeout };
