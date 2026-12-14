'use strict';
/* ════════════════════════════════════════════════════════
   Test de route : GET /api/botpool/wallet/:botId
   La réponse ne doit JAMAIS contenir KRAKEN_API_KEY ni
   KRAKEN_SECRET_KEY — y compris quand les variables sont définies.
   (Valeurs 100 % synthétiques ; état du pool isolé en tempdir : data/ n'est jamais touchée.)
   ════════════════════════════════════════════════════════ */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');

// Définies AVANT le require du serveur : dotenv ne remplace pas les variables existantes,
// donc ces valeurs synthétiques priment sur tout ce qui serait dans .env.
process.env.KRAKEN_API_KEY    = 'TEST_FAKE_KEY_NEVER_REAL';
process.env.KRAKEN_SECRET_KEY = 'TEST_FAKE_SECRET_NEVER_REAL';
process.env.ADMIN_API_KEY      = 'test-admin-key-local-only';

// Isolation (fix D de l'audit) : server.js construit un moteur réel au niveau module et
// loadState() ré-écrit l'état s'il contient des bots — sans ces variables, ce test écrirait
// sur les vrais data/pool_state.json + data/wallets.json à chaque run.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cryptomelio-walletroute-'));
process.env.POOL_STATE_FILE = path.join(tmpDir, 'pool_state.json');
process.env.WALLETS_FILE    = path.join(tmpDir, 'wallets.json');

const { app, botEngine } = require('../server.js');

const FAKE_KEY    = process.env.KRAKEN_API_KEY;
const FAKE_SECRET = process.env.KRAKEN_SECRET_KEY;
const BOT_ID      = 'test-wallet-bot-unique';
const headers     = { 'x-api-key': process.env.ADMIN_API_KEY };

let srv, baseUrl;

before(async () => {
    // La route ne vérifie que la présence du bot dans le Map du pool :
    // un stub suffit — aucune persistance disque, aucun flux WS démarré.
    botEngine.pool.bots.set(BOT_ID, { id: BOT_ID });
    await new Promise(resolve => { srv = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${srv.address().port}`;
});

after(async () => {
    botEngine.pool.bots.delete(BOT_ID);   // ne rien laisser derrière (Map en mémoire uniquement)
    await new Promise(resolve => { srv.close(resolve); srv.closeAllConnections?.(); });
    fs.rmSync(tmpDir, { recursive: true, force: true });   // cleanup tempdir (fix D)
});

function assertNoSecrets(body) {
    assert.ok(!body.includes(FAKE_KEY), 'le corps de la réponse contient la clé API');
    assert.ok(!body.includes(FAKE_SECRET), 'le corps de la réponse contient le secret');
}

test('clés définies : configured=true, aucun champ clé/secret dans la réponse', async () => {
    const res  = await fetch(`${baseUrl}/api/botpool/wallet/${BOT_ID}`, { headers });
    assert.equal(res.status, 200);
    const body = await res.text();
    const r    = JSON.parse(body);

    // Champs sensibles absents de la réponse JSON
    assert.ok(!('apiKey' in r), 'champ apiKey présent dans la réponse');
    assert.ok(!('secretKey' in r), 'champ secretKey présent dans la réponse');
    // Ni valeur (même synthétique) nulle part dans le corps brut
    assertNoSecrets(body);

    // Indication booléenne + message non sensible
    assert.equal(r.apiKeyConfigured, true);
    assert.equal(r.secretKeyConfigured, true);
    assert.equal(r.configured, true);
    assert.ok(typeof r.message === 'string' && r.message.length > 0, 'message absent');
});

test('clés absentes : configured=false, toujours aucune clé dans la réponse', async () => {
    delete process.env.KRAKEN_API_KEY;
    delete process.env.KRAKEN_SECRET_KEY;
    try {
        const res  = await fetch(`${baseUrl}/api/botpool/wallet/${BOT_ID}`, { headers });
        assert.equal(res.status, 200);
        const body = await res.text();
        const r    = JSON.parse(body);

        assert.ok(!('apiKey' in r));
        assert.ok(!('secretKey' in r));
        assertNoSecrets(body);
        assert.equal(r.apiKeyConfigured, false);
        assert.equal(r.secretKeyConfigured, false);
        assert.equal(r.configured, false);
    } finally {
        process.env.KRAKEN_API_KEY    = FAKE_KEY;      // restaure l'état pour la suite
        process.env.KRAKEN_SECRET_KEY = FAKE_SECRET;
    }
});

test('bot inconnu : 404 sans fuite de clé', async () => {
    const res  = await fetch(`${baseUrl}/api/botpool/wallet/does-not-exist`, { headers });
    assert.equal(res.status, 404);
    assertNoSecrets(await res.text());
});
