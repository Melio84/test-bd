'use strict';
/* ════════════════════════════════════════════════════════
   Sécurité admin + configuration locale par défaut
   1. Clé admin : en-tête x-api-key UNIQUEMENT (plus de query string).
      Refus 401 sans clé, avec une clé invalide, ou avec la bonne clé
      fournie seulement en query string ; accès OK via l'en-tête.
   2. Bind local par défaut : HOST=127.0.0.1 si non configuré ; un hôte
      non local (ex. 0.0.0.0, IP LAN) exige ADMIN_API_KEY, sinon refus.
   (Valeurs 100 % synthétiques ; état du pool isolé en tempdir : data/ n'est jamais touchée.)
   ════════════════════════════════════════════════════════ */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http   = require('http');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');

// Définies AVANT le require du serveur : dotenv ne remplace pas les variables existantes,
// donc ces valeurs synthétiques priment sur tout ce qui serait dans .env.
process.env.ADMIN_API_KEY = 'test-admin-key-local-only';
delete process.env.HOST;   // on teste le comportement par défaut (127.0.0.1)

// Isolation (fix D de l'audit) : server.js construit un moteur réel au niveau module et
// loadState() ré-écrit l'état s'il contient des bots — sans ces variables, ce test écrirait
// sur les vrais data/pool_state.json + data/wallets.json à chaque run.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cryptomelio-adminsec-'));
process.env.POOL_STATE_FILE = path.join(tmpDir, 'pool_state.json');
process.env.WALLETS_FILE    = path.join(tmpDir, 'wallets.json');

const { app, resolveBindHost, isLocalHost } = require('../server.js');

const GOOD_KEY  = process.env.ADMIN_API_KEY;
const BAD_KEY   = 'wrong-key-should-be-rejected';
const headersOk = { 'x-api-key': GOOD_KEY };

let srv, baseUrl;

before(async () => {
    await new Promise(resolve => { srv = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${srv.address().port}`;
});

after(async () => {
    await new Promise(resolve => { srv.close(resolve); srv.closeAllConnections?.(); });
    fs.rmSync(tmpDir, { recursive: true, force: true });   // cleanup tempdir (fix D)
});

/* ── 1. Routes protégées : clé en-tête uniquement ───────── */

test('GET /api/config sans clé → 401', async () => {
    const res = await fetch(`${baseUrl}/api/config`);
    assert.equal(res.status, 401);
    const r = await res.json();
    assert.ok(r.error && /clé admin/i.test(r.error), 'message d\'erreur attendu');
});

test('GET /api/botpool/state avec clé invalide → 401', async () => {
    const res = await fetch(`${baseUrl}/api/botpool/state`, { headers: { 'x-api-key': BAD_KEY } });
    assert.equal(res.status, 401);
});

test('clé valide en query string (sans en-tête) → 401 : plus acceptée', async () => {
    const res = await fetch(`${baseUrl}/api/config?apiKey=${encodeURIComponent(GOOD_KEY)}`);
    assert.equal(res.status, 401);
});

test('clé valide via x-api-key → 200 (GET /api/config)', async () => {
    const res = await fetch(`${baseUrl}/api/config`, { headers: headersOk });
    assert.equal(res.status, 200);
    const r = await res.json();
    assert.equal(r.ok, true);
});

test('POST protégé sans clé → 401 (avant toute action)', async () => {
    const res = await fetch(`${baseUrl}/api/resume`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
    });
    assert.equal(res.status, 401);
});

/* ── 2. Configuration locale par défaut (bind) ──────────── */

test('HOST non configuré → écoute sur 127.0.0.1', () => {
    delete process.env.HOST;
    assert.equal(resolveBindHost(), '127.0.0.1');
});

test('hôtes locaux acceptés sans clé (127.0.0.1, localhost, ::1)', () => {
    for (const h of ['127.0.0.1', 'localhost', '::1']) assert.ok(isLocalHost(h), `${h} doit être local`);
});

test('HOST non local sans ADMIN_API_KEY → refus de démarrage', () => {
    const savedKey = process.env.ADMIN_API_KEY;
    delete process.env.HOST;
    delete process.env.ADMIN_API_KEY;   // scénario « sans clé »
    try {
        for (const h of ['0.0.0.0', '192.168.1.50']) {
            process.env.HOST = h;
            assert.throws(() => resolveBindHost(), /ADMIN_API_KEY/, `HOST=${h} doit être refusé sans clé`);
        }
    } finally {
        delete process.env.HOST;
        if (savedKey !== undefined) process.env.ADMIN_API_KEY = savedKey;
    }
});

test('HOST non local AVEC ADMIN_API_KEY → autorisé', () => {
    const savedHost = process.env.HOST, savedKey = process.env.ADMIN_API_KEY;
    try {
        process.env.HOST = '0.0.0.0';
        process.env.ADMIN_API_KEY = GOOD_KEY;
        assert.equal(resolveBindHost(), '0.0.0.0');
    } finally {
        if (savedHost === undefined) delete process.env.HOST; else process.env.HOST = savedHost;
        if (savedKey === undefined) delete process.env.ADMIN_API_KEY; else process.env.ADMIN_API_KEY = savedKey;
    }
});

test('l\'app écoute bien sur 127.0.0.1 avec la config par défaut', async () => {
    delete process.env.HOST;
    const host = resolveBindHost();   // → '127.0.0.1'
    const s2   = http.createServer(app);
    await new Promise(resolve => { s2.listen(0, host, resolve); });
    try {
        assert.equal(s2.address().address, '127.0.0.1');
    } finally {
        await new Promise(resolve => { s2.close(resolve); s2.closeAllConnections?.(); });
    }
});
