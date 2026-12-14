'use strict';

const { ensembleScore } = require('./strategies');

const AI_MODES = ['off', 'rules', 'conservative', 'hybrid', 'aggressive'];

let mode = AI_MODES.includes(process.env.AI_MODE) ? process.env.AI_MODE : 'hybrid';

let baseFetch;
try {
  baseFetch = (typeof globalThis.fetch === 'function')
    ? globalThis.fetch.bind(globalThis)
    : (require('node-fetch').default || require('node-fetch'));
} catch (_) {
  baseFetch = null;
}

function fetchWithTimeout(url, init = {}, ms = 5000) {
  if (!baseFetch) return Promise.reject(new Error('fetch indisponible (Node >=18 requis ou node-fetch)'));

  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const t = setTimeout(() => {
      controller.abort();
      reject(new Error(`timeout après ${ms}ms`));
    }, ms);

    Promise.resolve(baseFetch(url, { ...init, signal: controller.signal }))
      .then((r) => {
        clearTimeout(t);
        resolve(r);
      })
      .catch((e) => {
        clearTimeout(t);
        reject(e);
      });
  });
}

class CircuitBreaker {
  constructor(failureThreshold = 2, cooldownMs = 60000) {
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.failures = 0;
    this.openedAt = 0;
  }

  get state() {
    if (this.failures < this.failureThreshold) return 'closed';
    if (Date.now() - this.openedAt >= this.cooldownMs) return 'half-open';
    return 'open';
  }

  allow() { return this.state !== 'open'; }
  success() { this.failures = 0; this.openedAt = 0; }
  fail() {
    this.failures++;
    if (this.failures >= this.failureThreshold) this.openedAt = Date.now();
  }
}

const breaker = new CircuitBreaker(
  Number(process.env.AI_MAX_FAILURES || 2),
  Number(process.env.AI_COOLDOWN_MS || 60000),
);

const CACHE_TTL_MS = Number(process.env.AI_CACHE_TTL_MS || 20000);
const cache = new Map();

function safeNum(v, d = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

function strategyKey(opts = {}) {
  return [
    opts.id || 'default',
    JSON.stringify(opts.weights || {}),
    opts.entryThreshold ?? '',
    toBoolLocal(opts.allowLong, true),
    toBoolLocal(opts.allowShort, true),
    opts.timeframe || '',
    opts.riskPerTrade ?? '',
    opts.balance ?? '',
    opts.performance?.trades ?? '',
    opts.performance?.profitFactor ?? '',
    opts.performance?.maxDrawdownPercent ?? '',
  ].join('|');
}

function toBoolLocal(v, d = false) {
  if (v == null) return d;
  if (typeof v === 'boolean') return v;
  return !['0', 'false', 'no', 'off'].includes(String(v).trim().toLowerCase());
}

function cacheKey(ctx, opts = {}) {
  const i = ctx.indicators || {};
  return [
    ctx.symbol,
    strategyKey(opts),
    Math.round(safeNum(ctx.lastClose) * 100),
    Math.round(safeNum(i.rsi)),
    Math.round(safeNum(i.macdHist) * 1000),
  ].join('|');
}

function cacheGet(ctx, opts = {}) {
  const key = cacheKey(ctx, opts);
  const e = cache.get(key);
  if (!e) return null;
  if (Date.now() - e.t > CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return e.value;
}

function cacheSet(ctx, opts = {}, value) {
  if (cache.size > 100) cache.delete(cache.keys().next().value);
  cache.set(cacheKey(ctx, opts), { t: Date.now(), value });
}

async function decideTrade(ctx, opts = {}) {
  const { symbol, lastClose, indicators } = ctx;
  const signal = ensembleScore(indicators, opts);

  if (mode === 'off') return { action: 'HOLD', source: 'ai_off', signal };
  if (mode === 'rules') return { action: signal.direction, source: 'rules', signal };

  if (signal.direction === 'HOLD') {
    return { action: 'HOLD', source: 'rules', signal };
  }
const minStrength = mode === 'conservative' ? 0.6 : 0;
  if ((Number(signal.strength) || 0) < minStrength) {
    return { action: 'HOLD', source: 'rules_weak', signal };
  }
  const hit = cacheGet(ctx, opts);
  if (hit) {
    const finalAction = hit === signal.direction ? signal.direction : 'HOLD';
    return { action: finalAction, source: 'cache', signal };
  }

  if (!breaker.allow()) {
    return { action: 'HOLD', source: 'ai_unavailable', signal };
  }

  const url = process.env.AI_BASE_URL || process.env.LM_STUDIO_URL || 'http://localhost:1235/v1/chat/completions';
  const model = process.env.AI_MODEL_NAME || process.env.LM_MODEL_NAME || 'chandra-latest';
  const timeoutMs = Number(process.env.AI_TIMEOUT_MS || 5000);

  try {
    const res = await fetchWithTimeout(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(process.env.LM_STUDIO_API_KEY ? { Authorization: `Bearer ${process.env.LM_STUDIO_API_KEY}` } : {}),
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 24,
        messages: [{ role: 'user', content: buildPrompt(ctx, signal, opts) }],
      }),
    }, timeoutMs);

    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const data = await res.json();
    const action = parseAction(data);

    if (!['BUY', 'SELL', 'HOLD'].includes(action)) {
      throw new Error('réponse IA invalide');
    }

    breaker.success();
    cacheSet(ctx, opts, action);

    const finalAction = action === signal.direction ? signal.direction : 'HOLD';
    return { action: finalAction, source: 'ai', signal };
  } catch (err) {
    breaker.fail();
    console.warn(`[IA] ${symbol}: ${err.message} (circuit: ${breaker.state})`);
    return { action: 'HOLD', source: 'ai_unavailable', signal };
  }
}

function buildPrompt(ctx, signal, opts = {}) {
  const i = ctx.indicators || {};
  const perf = ctx.performance || {};

  return [
    'Tu es un module de confirmation local pour trading crypto.',
    'Le moteur de règles propose une action. Ta seule tâche est de confirmer ou d opposer un veto HOLD si le contexte est défavorable.',
    `Bot: ${opts.id || 'default'} | Strategie: ${opts.name || 'default'} | Timeframe: ${opts.timeframe || ''}`,
    `Symbole: ${ctx.symbol} | Prix: ${safeNum(ctx.lastClose)}`,
    `RSI ${safeNum(i.rsi).toFixed(1)} | MACD hist ${safeNum(i.macdHist).toFixed(4)} | ADX ${safeNum(i.adx).toFixed(1)} | StochK ${safeNum(i.stochK).toFixed(0)} | VolRatio ${safeNum(i.volRatio, 1).toFixed(2)}`,
    `Capital bot: ${safeNum(ctx.balance).toFixed(0)} | Risque/trade: ${(safeNum(ctx.riskPerTrade) * 100).toFixed(2)}%`,
    perf.trades ? `Performance historique: ${perf.trades} trades | PF ${Number.isFinite(perf.profitFactor) ? perf.profitFactor.toFixed(2) : '?'} | MaxDD ${safeNum(perf.maxDrawdownPercent).toFixed(1)}%` : 'Pas assez de performance historique.',
    `Signal règles: ${signal.direction} (score ${signal.score})`,
    'Réponds UNIQUEMENT avec {"action":"BUY"}, {"action":"SELL"} ou {"action":"HOLD"}.',
  ].join('\n');
}

function parseAction(data) {
  const raw = String(data?.choices?.[0]?.message?.content ?? '').trim();
  const jsonMatch = raw.match(/"action"\s*:\s*"(BUY|SELL|HOLD)"/i);
  if (jsonMatch) {
    const a = jsonMatch[1].toUpperCase();
    if (['BUY', 'SELL', 'HOLD'].includes(a)) return a;
  }
  const token = raw.split(/\s+/).find((t) => ['BUY', 'SELL', 'HOLD'].includes(t.toUpperCase()));
  if (token) return token.toUpperCase();
  return 'HOLD';
}

function setMode(m) {
  if (!AI_MODES.includes(m)) throw new Error(`mode IA inconnu: ${m}`);
  mode = m;
  cache.clear();
  console.log(`[IA] mode -> ${mode}`);
}

function getAiStatus() {
  return { mode, circuit: breaker.state, failures: breaker.failures, cacheSize: cache.size };
}

module.exports = { decideTrade, setMode, getAiStatus };
