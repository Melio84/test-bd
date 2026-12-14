'use strict';
/* ════════════════════════════════════════════════════════
   XSS dashboard — échappement des données dynamiques (innerHTML)
   1. esc() : les 5 caractères HTML (& < > " ') sont neutralisés,
      null/undefined → '', nombre → texte.
   2. renderPairs() : symbole et position.side malveillants (provenant
      de la config ou des bots ajoutés) ne produisent AUCUNE balise brute
      dans le HTML ; les valeurs saines restent inchangées (<b>BTCUSDT</b>,
      data-sym="BTCUSDT", class="pos-box long").
   3. renderBots() : id malveillant échappé dans tous les attributs
      (data-id ×4, title/aria-label) ; nom du bot et stratégie passent par
      textContent (jamais de HTML brut). Rendu normal inchangé.
   4. addLog() : niveau malveillant ne casse pas l'attribut class ; le
      message reste stocké tel quel via textContent. Niveau sain inchangé.

   Méthode : le script inline de public/index.html est extrait et exécuté
   (eval indirect) avec un stub DOM minimal + timers/fetch neutralisés —
   aucune dépendance externe, aucun navigateur requis. Le fichier doit
   rester parsable ET exécutable : ce test fait aussi office de filet de
   régression sur la structure du dashboard.
   ════════════════════════════════════════════════════════ */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs   = require('fs');
const path = require('path');

/* ── Stub DOM minimal (pas de jsdom dans le projet) ───────── */
function makeEl(tag){
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    _innerHTML: '',
    children: [],
    dataset: {},
    style: {},
    textContent: '',
    value: '',
    checked: false,
    disabled: false,
    type: '',
    className: '',
    scrollTop: 0,
    scrollHeight: 0,
    parentNode: null,
    _qcache: new Map(),
    classList: { add(){}, remove(){}, toggle(){}, contains(){ return false; } },
    get innerHTML(){ return this._innerHTML; },
    set innerHTML(v){
      v = String(v);
      this._innerHTML = v;
      if (v === '') this.children.length = 0;   // fidèle au DOM : innerHTML='' vide l'élément
    },
    get firstChild(){ return this.children[0] || null; },
    appendChild(c){ c.parentNode = this; this.children.push(c); return c; },
    remove(){
      const p = this.parentNode;
      if (p){ const i = p.children.indexOf(this); if (i >= 0) p.children.splice(i, 1); }
    },
    addEventListener(){},
    querySelector(sel){
      // cache stable par sélecteur : .bc-top small etc. restent accessibles après innerHTML
      if (!this._qcache.has(sel)) this._qcache.set(sel, makeEl('span'));
      return this._qcache.get(sel);
    },
    querySelectorAll(){ return []; },
  };
  return el;
}

const lastChild = box => box.children[box.children.length - 1];

let dash = null;                       // { esc, renderPairs, renderBots, addLog }
const saved = {};                      // globals d'origine à restaurer

before(() => {
  /* Timer + fetch neutralisés AVANT l'exécution du script : le dashboard
     démarre un polling (setInterval) et des fetch /api/* — sans stubs, le
     test ouvrirait de vrais handles réseau/timer et bloquerait node --test. */
  saved.setTimeout    = globalThis.setTimeout;
  saved.setInterval   = globalThis.setInterval;
  saved.clearTimeout  = globalThis.clearTimeout;
  saved.clearInterval = globalThis.clearInterval;
  saved.fetch         = globalThis.fetch;
  saved.document      = globalThis.document;

  globalThis.setTimeout    = () => 0;
  globalThis.setInterval   = () => 0;
  globalThis.clearTimeout  = () => {};
  globalThis.clearInterval = () => {};
  globalThis.fetch         = () => Promise.reject(new Error('offline (stub test)'));

  const bySelector = new Map();        // un élément stable par sélecteur $('#…')
  globalThis.document = {
    querySelector(sel){ if (!bySelector.has(sel)) bySelector.set(sel, makeEl('div')); return bySelector.get(sel); },
    querySelectorAll(){ return []; },
    createElement(tag){ return makeEl(tag); },
    head: makeEl('head'),
    body: makeEl('body'),
    addEventListener(){},
  };

  /* Extraction du script inline unique (le <script src=…> socket.io est exclu) */
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const matches = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.equal(matches.length, 1, 'un seul <script> inline attendu dans public/index.html');

  /* Exécution avec une remorque d'export : même programme → même portée,
     donc esc/renderPairs/renderBots/addLog restent accessibles. */
  (0, eval)(matches[0][1] + '\n;globalThis.__dash = { esc, renderPairs, renderBots, addLog };\n');
  dash = globalThis.__dash;
});

after(() => {
  for (const [k, v] of Object.entries(saved)){
    if (v === undefined) delete globalThis[k]; else globalThis[k] = v;
  }
  delete globalThis.__dash;
  dash = null;
});

/* ── 1. esc() — fonction d'échappement unique du dashboard ─── */

test('esc() neutralise les 5 caractères HTML', () => {
  assert.equal(dash.esc('<a href="x">&\''), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
  assert.equal(dash.esc(null), '');
  assert.equal(dash.esc(undefined), '');
  assert.equal(dash.esc(42), '42');
});

/* ── 2. renderPairs — symboles + sides de positions ────────── */

test('renderPairs : symbole malveillant → aucune balise injectée', () => {
  const evil = 'BTC"><img src=x onerror=alert(1)>';
  dash.renderPairs({ isRunning: true, pairs: [
    { symbol: evil, ready: true, price: 65000, change24h: 1.2, rsi: 55, adx: 22, macdHist: 0.5, atr: 300, tradeable: true },
  ]});
  const html = document.querySelector('#pairs').innerHTML;
  assert.ok(!html.includes('<img'), 'pas de balise <img> brute dans le HTML');
  assert.ok(html.includes('<b>BTC&quot;&gt;&lt;img src=x onerror=alert(1)&gt;</b>'), 'symbole échappé dans <b>');
  assert.ok(html.includes('data-sym="BTC&quot;&gt;&lt;img src=x onerror=alert(1)&gt;" data-act="BUY"'), 'symbole échappé dans data-sym');
});

test('renderPairs : position.side malveillante → aucune balise injectée', () => {
  dash.renderPairs({ isRunning: true, pairs: [
    { symbol: 'ETHUSDT', ready: true, price: 3000, change24h: -0.5, rsi: 40, adx: 18, macdHist: -0.2, atr: 90,
      position: { side: 'long"><script>alert(2)</script>', qty: 2, entry: 2900, stopLoss: 2800, takeProfit: 3200, upnl: -5 } },
  ]});
  const html = document.querySelector('#pairs').innerHTML;
  assert.ok(!html.includes('<script>'), 'pas de <script> brut dans le HTML');
  assert.ok(html.includes('class="pos-box long&quot;&gt;&lt;script&gt;alert(2)&lt;/script&gt;"'), 'side échappé dans la classe');
});

test('renderPairs : rendu normal inchangé pour des valeurs saines', () => {
  dash.renderPairs({ isRunning: true, pairs: [
    { symbol: 'BTCUSDT', ready: true, price: 65000, change24h: 1.5, rsi: 50, adx: 20, macdHist: 0.1, atr: 300, tradeable: true },
    { symbol: 'ETHUSDT', ready: true, price: 3000, change24h: -0.8, rsi: 45, adx: 25, macdHist: -0.1, atr: 90,
      position: { side: 'long', qty: 1, entry: 2900, stopLoss: 2800, takeProfit: 3200, upnl: 12 } },
  ]});
  const html = document.querySelector('#pairs').innerHTML;
  assert.ok(html.includes('<b>BTCUSDT</b>'), 'symbole sain affiché tel quel');
  assert.ok(html.includes('data-sym="BTCUSDT" data-act="BUY"'), 'bouton BUY intact');
  assert.ok(html.includes('class="pos-box long"'), 'classe pos-box intacte');
  assert.ok(html.includes('<b>long</b>'), 'side sain affiché tel quel');
});

/* ── 3. renderBots — id + multiplicateur dans les attributs ── */

test('renderBots : id malveillant → échappé dans tous les attributs', () => {
  const evil = 'bot"><img src=x onerror=alert(1)>';
  dash.renderBots({ poolState: { [evil]: { strategyName: 'strat",<b>x</b>', balance: 100, equity: 200, isRunning: true } } });
  const list = document.querySelector('#botList');
  assert.equal(list.children.length, 1);
  const card = list.children[0];
  const html = card.innerHTML;
  assert.ok(!html.includes('<img'), 'pas de balise <img> brute dans la carte');
  assert.equal((html.match(/data-id=/g) || []).length, 5, 'les 5 boutons (dont auto-fork individuel) conservent leur data-id');
  assert.ok(html.includes('data-id="bot&quot;&gt;&lt;img src=x onerror=alert(1)&gt;"'), 'id échappé dans data-id');
  // Bouton auto-fork individuel : id échappé dans data-id ET aria-label.
  assert.ok(html.includes('class="ibtn af" data-id="bot&quot;&gt;&lt;img src=x onerror=alert(1)&gt;" data-act="autofork"'), 'bouton auto-fork individuel : id échappé');
  assert.ok(html.includes('aria-label="Auto-fork individuel de bot&quot;&gt;&lt;img src=x onerror=alert(1)&gt;">'), 'aria-label du bouton auto-fork : id échappé');
  // nom du bot + stratégie : textContent → stockés tels quels, jamais de HTML brut
  assert.equal(card.querySelector('.bc-top > b').textContent, evil);
  assert.equal(card.querySelector('.bc-top small').textContent, 'strat",<b>x</b>');
});

test('renderBots : rendu normal inchangé pour un id sain', () => {
  dash.renderBots({ poolState: { 'bot-1': { strategyName: 'Trend', balance: 500, equity: 600, isRunning: true, forkMultiplier: 2.5 } } });
  const card = document.querySelector('#botList').children[0];
  assert.ok(card.innerHTML.includes('data-id="bot-1"'), 'id sain intact dans data-id');
  assert.ok(card.innerHTML.includes('value="2.5"'), 'multiplicateur intact dans value');
  assert.equal(card.querySelector('.bc-top > b').textContent, 'bot-1');
  assert.equal(card.querySelector('.bc-top small').textContent, 'Trend');
});

/* ── 4. addLog — niveau + message de log ───────────────────── */

test('addLog : niveau malveillant → pas de casse d\'attribut', () => {
  dash.addLog({ t: Date.now(), level: 'info" onmouseover="alert(1)', message: '<script>alert(3)</script>' });
  const line = lastChild(document.querySelector('#logBox'));
  const html = line.innerHTML;
  assert.ok(!html.includes('onmouseover="alert'), 'pas de casse d\'attribut non échappée');
  assert.ok(html.includes('<span class="lv info&quot; onmouseover=&quot;alert(1)">'), 'niveau échappé dans la classe');
  assert.ok(html.includes('>INFO&quot; ONMOUSEOVER=&quot;ALERT(1)</span>'), 'niveau échappé dans le texte');
  // message : stocké tel quel via textContent → rendu comme du texte par le navigateur
  assert.equal(line.children[0].textContent, '<script>alert(3)</script>');
});

test('addLog : rendu normal inchangé pour un niveau sain', () => {
  dash.addLog({ t: Date.now(), level: 'warn', message: 'message simple' });
  const line = lastChild(document.querySelector('#logBox'));
  assert.ok(line.innerHTML.includes('<span class="lv warn">WARN</span>'), 'badge de niveau intact');
  assert.equal(line.children[0].textContent, 'message simple');
});
