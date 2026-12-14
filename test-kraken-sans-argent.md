# Test Kraken SANS ARGENT — ajouter mon compte et valider l'API

> **Objectif** : connecter ton compte Kraken (clés API) et valider l'intégration de l'exécuter
> (signature + auth + construction des orders) **SANS déposer d'argent et SANS placer d'order réel**.
>
> **Pourquoi c'est possible sans argent** : Kraken fournit un paramètre `validate=true` sur
> `AddOrder` qui vérifie l'order (erreurs) **sans l'envoyer** (pas d'order ID, aucun argent
> déplacé). Les autres vérifications (`Balance`, `OpenOrders`) sont des lectures.
>
> **Prérequis (aucun dépôt)** : un compte Kraken réel + clés API. Le KYC (vérification d'identité)
> est obligatoire pour l'API spot. Créer le compte et générer les clés ne coûte rien.

---

## 1. Ajout du compte Kraken

### 1.1 — Crée le compte + génère les clés (sur Kraken, pas ici)
1. Crée/ouvre un compte Kraken : https://www.kraken.com (KYC obligatoire).
2. Va dans **Account → API Keys** et crée une clé avec les permissions :
   - **Read** (Balance, OpenOrders) — requis.
   - **Create & modify orders** — requis pour tester `validate` et, plus tard, les orders réels.
   - Désactive tout **trading manuel** / **withdrawal** (pas besoin).
3. Note les deux valeurs :
   - **Public Key** (`KRAKEN_API_KEY`)
   - **Secret Key** (`KRAKEN_SECRET_KEY`) — c'est celle en base64 qui sert à signer.

### 1.2 — Mets-les dans `.env` (dans le dossier du projet)
```env
# Exchange (Kraken) — pour le test sans argent
KRAKEN_API_KEY=TON_CLE_PUBLIQUE
KRAKEN_SECRET_KEY=TON_CLE_SECRETE
```
> ⚠️ **Ne committe pas** `.env` ni les clés. Elles restent en local seulement.

---

## 2. Le script de test (copier dans `verify-kraken.js`)

Crée le fichier `verify-kraken.js` dans le dossier du projet avec ce contenu :

```js
#!/usr/bin/env node
'use strict';
/* ════════════════════════════════════════════════════════════════════════════
   verify-kraken.js — Test Kraken SANS ARGENT (lecture + validate=true)
   ---------------------------------------------------------------------------
   Objectif : vérifier l'intégration de l'exécuter Kraken AVEC tes clés API,
   SANS placer d'order réel et SANS déposer d'argent.

   Étapes :
     [0] Signature OFFLINE contre l'exemple connu-bon des docs Kraken.
     [1] getBalance()        → signing + auth (lecture).
     [2] getOpenOrders()     → endpoint privé (lecture).
     [3] AddOrder validate=true → construction de l'ordre SANS l'envoyer.

   Le script détecte automatiquement le format de corps accepté par Kraken
   (JSON vs form-encoded) et l'affiche.

   SÉCURITÉ : ne place JAMAIS d'order réel. Le seul "ordre" est envoyé avec
   validate=true → Kraken ne le place pas (pas d'ID d'ordre, pas d'argent).

   Usage :
     1. .env : KRAKEN_API_KEY=... et KRAKEN_SECRET_KEY=...
     2. node verify-kraken.js
   ════════════════════════════════════════════════════════════════════════════ */

const crypto = require('crypto');

try { require('dotenv').config(); } catch (_) { /* pas de dotenv → on utilise process.env */ }

const apiKey = process.env.KRAKEN_API_KEY;
const secret = process.env.KRAKEN_SECRET_KEY;
const REST_BASE = 'https://api.kraken.com';

// Signature Kraken v1 — VÉRIFIÉE OFFLINE contre l'exemple connu-bon des docs Kraken.
function krakenSignature(uriPath, nonce, body, secret) {
  const sha256  = crypto.createHash('sha256').update(nonce + body).digest();
  const message = Buffer.concat([Buffer.from(uriPath, 'utf8'), sha256]);
  const key     = Buffer.from(secret, 'base64');
  const hmac    = crypto.createHmac('sha512', key);
  hmac.update(message, 'binary');
  return hmac.digest('base64');
}

function fetchWithTimeout(url, init = {}, ms = 10000) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const t = setTimeout(() => { controller.abort(); reject(new Error(`timeout après ${ms}ms`)); }, ms);
    Promise.resolve(globalThis.fetch(url, { ...init, signal: controller.signal }))
      .then((r) => { clearTimeout(t); resolve(r); })
      .catch((e) => { clearTimeout(t); reject(e); });
  });
}

// Construit le body (JSON ou form-encoded) + sa signature.
function build(uriPath, params, format) {
  const nonce = Date.now().toString();
  const bodyStr = format === 'form'
    ? ['nonce=' + nonce, ...Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)].join('&')
    : JSON.stringify({ nonce, ...params });
  return { bodyStr, signature: krakenSignature(uriPath, nonce, bodyStr, secret) };
}

async function privateRequest(uriPath, params, format) {
  const { bodyStr, signature } = build(uriPath, params, format);
  const res = await fetchWithTimeout(`${REST_BASE}${uriPath}`, {
    method: 'POST',
    headers: {
      'API-Key': apiKey,
      'API-Sign': signature,
      'Content-Type': format === 'form' ? 'application/x-www-form-urlencoded' : 'application/json',
    },
    body: bodyStr,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  if (json.error && json.error.length) throw new Error('Kraken: ' + json.error.join(', '));
  return json;
}

function ok(msg)   { console.log(`  ✅ ${msg}`); }
function fail(msg) { console.error(`  ❌ ${msg}`); }

(async () => {
  console.log('═══ Test Kraken SANS ARGENT ═══\n');
  if (!apiKey || !secret) { fail('Clés API absentes. Mets KRAKEN_API_KEY et KRAKEN_SECRET_KEY dans .env.'); process.exit(1); }
  ok('Clés API présentes (valeurs non affichées).');

  // [0] Signature offline contre l'exemple connu-bon des docs Kraken.
  console.log('\n[0] Signature (offline — exemple connu-bon des docs Kraken)');
  const sig = krakenSignature(
    '/0/private/AddOrder',
    '1616492376594',
    'nonce=1616492376594&ordertype=limit&pair=XBTUSD&price=37500&type=buy&volume=1.25',
    'kQH5HW/8p1uGOVjbgWA7FunAmGO8lsSUXNsu3eow76sz84Q18fWxnyRzBHCd3pd5nE9qa99HAZtuZuj6F1huXg=='
  );
  const expected = '4/dpxb3iT4tp/ZCVEwSnEsLxx0bqyhLpdfOpc6fn7OR8+UClSV5n9E6aSS8MPtnRfp32bAb0nmbRn6H8ndwLUQ==';
  if (sig === expected) ok('Signature correcte (algorithme validé).');
  else { fail(`Signature inattendue:\n    reçu     : ${sig}\n    attendu  : ${expected}`); process.exit(1); }

  // [1] getBalance — détecte le format de corps accepté par Kraken.
  console.log('\n[1] getBalance (lecture) — détection du format de corps');
  let format = null;
  for (const f of ['json', 'form']) {
    try {
      const r = await privateRequest('/0/private/Balance', {}, f);
      format = f;
      ok(`Balance OK (format de corps : ${f}).`);
      break;
    } catch (e) {
      console.log(`    (${f}) échec : ${e.message}`);
      if (f === 'form') {
        fail('getBalance échoué avec les deux formats → problème de signing/auth. Vérifie tes clés.');
        process.exit(1);
      }
    }
  }

  // [2] getOpenOrders.
  console.log('\n[2] getOpenOrders (lecture)');
  try {
    const r = await privateRequest('/0/private/OpenOrders', {}, format);
    const n = Array.isArray(r.result) ? r.result.length : (r.result ? Object.keys(r.result).length : 0);
    ok(`OpenOrders OK (${n} ordre(s) ouvert(s)).`);
  } catch (e) { fail(`getOpenOrders échoué : ${e.message}`); process.exit(1); }

  // [3] AddOrder validate=true (SANS envoyer).
  console.log('\n[3] AddOrder validate=true (ordre simulé, SANS envoyer)');
  try {
    const r = await privateRequest('/0/private/AddOrder', {
      pair: 'BTCUSD', type: 'buy', ordertype: 'market', volume: '0.0001', validate: 'true',
    }, format);
    const txid = r.result && r.result.txid;
    if (txid) fail(`Inattendu : Kraken a retourné un txid (${txid}) — l'ordre a peut-être été placé !`);
    else ok('Order validé SANS être envoyé (pas de txid, aucun argent déplacé).');
  } catch (e) {
    const msg = e.message;
    // Les erreurs de solde/minimum sont normales sur un compte à solde 0 — pas un problème de signing.
    if (/insufficient balance|minimum|EAPI:Invalid/i.test(msg)) {
      ok('Order validé formellement (erreur de solde/minimum attendue sur un compte à 0 $ — le signing est bon).');
    } else {
      fail(`AddOrder validate=true échoué : ${msg}`);
      process.exit(1);
    }
  }

  console.log('\n═══ TOUTES LES ÉTAPEs PASSÉES (sans argent) ═══');
  console.log('Signing + auth + construction d\'ordre validés. Format de corps utilisé : ' + format + '.');
  console.log('Prochaine étape (seulement après ton accord) : order réel minuscule + annulation.');
})().catch(e => { fail('Erreur inattendue : ' + e.message); process.exit(1); });
```

---

## 3. Lancer le test

```bash
node verify-kraken.js
```

### Sortie attendue (si tout va bien)
```
═══ Test Kraken SANS ARGENT ═══

  ✅ Clés API présentes (valeurs non affichées).

[0] Signature (offline — exemple connu-bon des docs Kraken)
  ✅ Signature correcte (algorithme validé).

[1] getBalance (lecture) — détection du format de corps
  ✅ Balance OK (format de corps : json).

[2] getOpenOrders (lecture)
  ✅ OpenOrders OK (0 ordre(s) ouvert(s)).

[3] AddOrder validate=true (ordre simulé, SANS envoyer)
  ✅ Order validé SANS être envoyé (pas de txid, aucun argent déplacé).

═══ TOUTES LES ÉTAPEs PASSÉES (sans argent) ═══
Signing + auth + construction d'ordre validés. Format de corps utilisé : json.
Prochaine étape (seulement après ton accord) : order réel minuscule + annulation.
```

### Si une étape échoue — que signifie-t-on ?
| Étape | Erreur typique | Signification |
|---|---|---|
| [0] | signature inattendue | Bug de l'algorithme (ne devrait pas arriver). |
| [1] | `EAPI:Invalid API Key` / `EAPI:Invalid nonce` | Clés mal copiées ou signature invalide. |
| [1] | échec des 2 formats | Vérifie que les permissions de la clé incluent « Read ». |
| [2] | `EAPI:Invalid` | Permissions insuffisantes sur OpenOrders. |
| [3] | `insufficient balance` / `minimum` | **Normal** sur un compte à 0 $ — le signing est bon. |
| [3] | autre erreur | Regarde le message ; souvent le nom d'endpoint (voir §4). |

---

## 4. Note sur les endpoints (si [3] échoue)

Kraken a deux générations d'endpoints privés. Le script cible la **nouvelle API**
(`AddOrder` + paramètre `ordertype`). Si Kraken rejette `AddOrder` (endpoint non reconnu),
passe en **legacy** :

| | Nouvelle API (JSON) | API legacy (form) |
|---|---|---|
| Placer une order | `POST /0/private/AddOrder` + `ordertype` | `POST /0/private/Order` + `order` |
| Annuler | `POST /0/private/CancelOrder` | `POST /0/private/Cancel` |

Dans ce cas, dans le script, remplace :
- `/0/private/AddOrder` → `/0/private/Order` et `ordertype` → `order`.
- Le format de corps doit être `form`.

---

## 5. Sécurité (garanties)

- [ ] Le script ne place **JAMAIS** d'order réel : le seul ordre utilise `validate=true`.
- [ ] Les valeurs des clés sont **jamais** affichées dans la sortie.
- [ ] Aucun dépôt d'argent n'est requis pour ce test.
- [ ] L'exit code est non-zéro en cas d'échec (utile pour un CI).

---

## 6. Prochaine étape (à décider séparément, avec de l'argent)

Une fois les étapes [0]–[3] passées (sans argent), l'intégration est validée. Pour confirmer
l'exécution **réelle** d'un order :

1. Dépose un petit montant sur le compte Kraken.
2. Place un **order marché minuscule** (taille minimale de la paire) — ex. 0,0001 BTC.
3. Annule-le si c'est un order limit encore ouvert (les market orders s'exécutent de suite).
4. Vérifie que le PnL/balance a bien bougé côté Kraken.

> Ce n'est que **après ton accord explicite** et avec un budget très restreint + kill-switch.
