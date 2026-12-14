/**
 * aiServer.js — vérification ET gestion du serveur IA local avec le bot.
 * ────────────────────────────────────────────────────────────────────────────────────────
 * Deux backends OpenAI-compatibles possibles (env AI_BACKEND) :
 *   bionic   → serveur local intégré à Bionic (http://localhost:1235/v1). RECOMMANDÉ :
 *              pas besoin d'ouvrir LM Studio. Le bot ne le démarre JAMAIS ni ne l'arrête
 *              (c'est l'app hôte) — il vérifie /v1/models et résout l'ID du modèle ;
 *              si l'ID configuré est absent de la liste → bascule sur le 1er modèle dispo.
 *   lmstudio → serveur LM Studio (port dérivé de AI_BASE_URL, défaut 1234) :
 *              si éteint, `lms server start -p <port>` + attente ;
 *              si le modèle n'est pas chargé en mémoire, `lms load <modèle> -y`
 *              (-y : auto-approbation des prompts — indispensable en headless sans TTY).
 *
 * Si AI_BACKEND est absent : déduit de l'URL (port 1234 → lmstudio, sinon bionic) —
 * rétrocompatibilité avec les .env anciens qui ne définissent que LM_STUDIO_URL.
 *
 * Comportement dégradé : si tout échoue, on ne bloque PAS le bot — la couche IA bascule
 * sur son circuit breaker (HOLD) et les règles restent seules décisionneuses.
 *
 * Env lues : AI_MODE, AI_BACKEND, AI_BASE_URL (ou LM_STUDIO_URL), AI_MODEL_NAME (ou LM_MODEL_NAME),
 *            LM_STUDIO_CLI (uniquement en mode lmstudio).
 */

'use strict';

const http = require('http');
const { spawn } = require('child_process');

function log(msg)  { console.log(`[IA] ${msg}`); }
function warn(msg) { console.warn(`[IA] ⚠️ ${msg}`); }

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* GET JSON avec timeout court (sonde de disponibilité). */
function httpGetJson(url, timeoutMs = 2500) {
    return new Promise((resolve, reject) => {
        const req = http.get(url, res => {
            let body = '';
            res.on('data', c => (body += c));
            res.on('end', () => {
                if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
                try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
            });
        });
        req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
        req.on('error', reject);
    });
}

/* Exécute une commande CLI et résout avec sa sortie (rejette si exit ≠ 0 ou timeout). */
function runCmd(cmd, args, timeoutMs = 180000) {
    return new Promise((resolve, reject) => {
        let child;
        try {
            child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        } catch (e) { return reject(e); }

        let out = '', errOut = '', done = false;
        const finish = (fn, val) => { if (!done) { done = true; fn(val); } };
        const t = setTimeout(() => {
            try { child.kill(); } catch (_) {}
            finish(reject, new Error(`timeout après ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);

        child.stdout.on('data', d => (out += d.toString()));
        child.stderr.on('data', d => (errOut += d.toString()));
        child.on('error', e => { clearTimeout(t); finish(reject, e); });
        child.on('close', code => {
            clearTimeout(t);
            if (code === 0) finish(resolve, out + errOut);
            else finish(reject, new Error(`${cmd} ${args.join(' ')} → exit ${code}: ${(errOut || out).replace(/\s+/g, ' ').slice(-300)}`));
        });
    });
}

/* Chemins CLI possibles : .env explicite d'abord, puis PATH. */
function cliCandidates() {
    const list = [];
    if (process.env.LM_STUDIO_CLI) list.push(process.env.LM_STUDIO_CLI);
    list.push('lms');
    return [...new Set(list)];
}

/* Essaie chaque candidat CLI ; ENOENT → suivant, autre erreur → propagate. */
async function withCli(fn) {
    let lastErr;
    for (const cmd of cliCandidates()) {
        try { return await fn(cmd); }
        catch (e) {
            lastErr = e;
            if (e.code !== 'ENOENT') throw e;
        }
    }
    throw lastErr || new Error('CLI LM Studio introuvable (lms)');
}

/* Backend effectif : AI_BACKEND explicite, sinon déduit de l'URL (port 1234 → lmstudio). */
function backend() {
    const explicit = String(process.env.AI_BACKEND || '').trim().toLowerCase();
    if (explicit === 'bionic' || explicit === 'lmstudio') return explicit;
    const url = process.env.AI_BASE_URL || process.env.LM_STUDIO_URL || '';
    if (/:(1234)(\/|$)/.test(url)) return 'lmstudio';
    return 'bionic';
}

/* Base du serveur OpenAI-compatible (…/v1), dérivée de AI_BASE_URL ou LM_STUDIO_URL. */
function serverBase() {
    const def = backend() === 'lmstudio'
        ? 'http://127.0.0.1:1234/v1/chat/completions'
        : 'http://localhost:1235/v1/chat/completions';
    const url = process.env.AI_BASE_URL || process.env.LM_STUDIO_URL || def;
    /* FIX : une URL finissant par « /v1 » (ex. http://127.0.0.1:1234/v1) produisait un double
       suffixe (« /v1/v1/models ») — on retire aussi le « /v1 » isolé en fin d'URL. */
    return url.replace(/\/v1\/chat\/completions.*$/, '').replace(/\/v1\/?$/, '');
}

/* Port du serveur, dérivé de la base URL (défaut 1234 lmstudio / 1235 bionic). */
function serverPort() {
    const m = /:(\d+)(\/|$)/.exec(serverBase());
    return m ? Number(m[1]) : (backend() === 'lmstudio' ? 1234 : 1235);
}

/* ID du modèle configuré (nouveau nom d'abord, ancien en rétrocompatibilité). */
function configuredModel() {
    return String(process.env.AI_MODEL_NAME || process.env.LM_MODEL_NAME || '').trim();
}

/* true uniquement si c'est le bot qui a lancé le serveur LM Studio (on ne coupe jamais un serveur déjà actif). */
let _startedByUs = false;

/**
 * S'assure que le backend IA est joignable et qu'un modèle valide est résolu.
 * En mode bionic : aucune commande CLI, jamais de démarrage/arrêt du serveur hôte ;
 * si l'ID configuré n'est pas dans /v1/models → bascule sur le 1er modèle dispo.
 * Ne lève jamais d'exception : renvoie { ok, ... } (le caller loggue).
 */
async function ensureAiServer() {
    const mode = String(process.env.AI_MODE || 'hybrid').toLowerCase();
    if (mode === 'off' || mode === 'rules') {
        log(`Mode IA "${mode}" — serveur IA non requis, vérification ignorée.`);
        return { ok: true, skipped: true };
    }

    const be = backend();
    const base = serverBase();
    const modelsUrl = `${base}/v1/models`;

    /* 1. Serveur up ? */
    let up = false;
    try { await httpGetJson(modelsUrl); up = true; } catch (_) {}

    if (!up) {
        if (be === 'bionic') {
            return { ok: false, reason: 'server-down', detail: `serveur local Bionic injoignable sur ${modelsUrl} — vérifiez que Bionic est ouvert` };
        }
        const port = serverPort();
        log(`Serveur LM Studio injoignable sur ${modelsUrl} — lancement via CLI (port ${port})...`);
        /* -p explicite : sans flag, `lms server start` réutilise le dernier port connu
           (ex. 1235 si Bionic l'a défini) → le bot pollerait le mauvais port. */
        await withCli(cmd => runCmd(cmd, ['server', 'start', '-p', String(port)], 60000));
        for (let i = 0; i < 30 && !up; i++) {
            try { await httpGetJson(modelsUrl); up = true; } catch (_) { await sleep(2000); }
        }
        if (!up) return { ok: false, reason: 'server-down', detail: `serveur LM Studio n'a pas démarré (port ${port})` };
        _startedByUs = true;
        log('Serveur LM Studio démarré ✓');
    }

    /* 2. Liste des modèles disponibles */
    let ids = [];
    try {
        const models = await httpGetJson(modelsUrl, 5000);
        ids = (models.data || []).map(m => m.id);
    } catch (e) {
        return { ok: false, reason: 'models-unreachable', detail: e.message };
    }

    /* 3. Résolution du modèle */
    const configured = configuredModel();

    if (be === 'bionic') {
        let model = configured && ids.includes(configured) ? configured : null;
        if (!model) {
            if (!ids.length) return { ok: false, reason: 'no-model', detail: 'aucun modèle listé par Bionic (/v1/models vide)' };
            model = ids[0];
            if (configured) warn(`Modèle "${configured}" introuvable chez Bionic (${ids.length} modèles) — bascule sur ${model}`);
            else log(`AI_MODEL_NAME vide — utilisation du 1er modèle dispo : ${model}`);
        }
        process.env.AI_MODEL_NAME = model;   // partagé avec aiDecisionMaker (lecture à l'appel)
        log(`Backend Bionic ✓ — modèle : ${model}`);
        return { ok: true, model };
    }

    /* lmstudio : le modèle doit exister dans la bibliothèque */
    if (!configured) {
        warn('AI_MODEL_NAME / LM_MODEL_NAME vide — couche IA inutilisable.');
        return { ok: false, reason: 'no-model' };
    }
    const model = configured;
    if (!ids.includes(model)) {
        const msg = `Modèle "${model}" introuvable dans la bibliothèque LM Studio (${ids.length} modèles). Vérifiez l'ID exact avec : lms ls`;
        warn(msg);
        return { ok: false, reason: 'model-missing', detail: msg };
    }

    /* 4. Modèle chargé en mémoire ? Sinon `lms load` (idempotent). */
    let ps = '';
    try { ps = await withCli(cmd => runCmd(cmd, ['ps'], 15000)); } catch (_) {}
    if (!ps.includes(model)) {
        log(`Chargement du modèle ${model}...`);
        const t0 = Date.now();
        try {
            /* -y : auto-approbation des prompts (contexte headless sans TTY). */
            await withCli(cmd => runCmd(cmd, ['load', model, '-y'], 300000));
        } catch (e) {
            warn(`Échec du chargement : ${e.message}`);
            return { ok: false, reason: 'load-failed', detail: e.message };
        }
        log(`Modèle chargé en ${Math.round((Date.now() - t0) / 1000)}s ✓`);
    } else {
        log(`Modèle ${model} déjà chargé ✓`);
    }

    process.env.AI_MODEL_NAME = model;   // partagé avec aiDecisionMaker (lecture à l'appel)
    return { ok: true, model };
}

/**
 * Arrête le serveur IA si c'est le bot qui l'a démarré (arrêt propre).
 * En mode bionic : ne fait JAMAIS rien — Bionic est l'application hôte.
 * Ne lève jamais d'exception : renvoie { ok, ... }.
 */
async function stopAiServer() {
    const mode = String(process.env.AI_MODE || 'hybrid').toLowerCase();
    if (mode === 'off' || mode === 'rules') return { ok: true, skipped: true };
    if (backend() !== 'lmstudio') { log('Backend Bionic — serveur hôte non arrêté.'); return { ok: true, skipped: true }; }
    if (!_startedByUs) { log('Serveur LM Studio déjà actif avant le bot — non arrêté.'); return { ok: true, skipped: true }; }
    try {
        await withCli(cmd => runCmd(cmd, ['server', 'stop'], 20000));
        _startedByUs = false;
        log('Serveur LM Studio arrêté ✓');
        return { ok: true };
    } catch (e) {
        warn(`Échec de l'arrêt du serveur : ${e.message}`);
        return { ok: false, detail: e.message };
    }
}

module.exports = { ensureAiServer, stopAiServer };
