'use strict';

const clamp = v => Math.max(-1, Math.min(1, v));

function scoreTrend(i, opts = {}) {
  if (!i.ready || i.adx < (opts.trendMinADX ?? 18)) return 0;

  const trend = i.emaFast > i.emaSlow ? 1 : (i.emaFast < i.emaSlow ? -1 : 0);
  let s = trend * (0.35 + 0.65 * Math.min(i.adx / 45, 1));
  const diDelta = opts.diDelta ?? 4;

  if (i.plusDI > i.minusDI + diDelta) s += 0.15;
  else if (i.minusDI > i.plusDI + diDelta) s -= 0.15;

  return clamp(s);
}

function scoreMomentum(i, opts = {}) {
  if (!i.ready) return 0;

  let s = i.macdHist > 0 ? 0.35 : -0.35;
  s += i.macdLine > 0 ? 0.15 : -0.15;

  if (i.rsi >= 50 && i.rsi <= 75) s += 0.25;
  else if (i.rsi > 80) s -= 0.3;
  else if (i.rsi <= 50 && i.rsi >= 25) s -= 0.25;
  else if (i.rsi < 20) s += 0.3;

  return clamp(s);
}

function scoreMeanReversion(i, opts = {}) {
  if (!i.ready || !Number.isFinite(i.bbUpper)) return 0;

  const maxADX = opts.maxADXForMeanReversion ?? 25;
  if (Number.isFinite(maxADX) && i.adx > maxADX) return 0;

  if (i.close < i.bbLower && i.rsi < 35 && i.stochK < 30) return 1;
  if (i.close > i.bbUpper && i.rsi > 65 && i.stochK > 70) return -1;

  if (i.close < i.bbLower && i.rsi < 45) return 0.5;
  if (i.close > i.bbUpper && i.rsi > 55) return -0.5;

  return 0;
}

function scoreBreakout(i, opts = {}) {
  if (!i.ready || !Number.isFinite(i.bbUpper)) return 0;

  const minADX = opts.breakoutMinADX ?? 20;
  if (i.adx < minADX) return 0;

  if (opts.requireVolumeSpike) {
    const vr = Number.isFinite(i.volRatio) ? i.volRatio : 1;
    if (vr < (opts.minVolumeRatio ?? 1.2)) return 0;
  }

  if (i.close > i.bbUpper && i.macdHist > 0) return 0.6;
  if (i.close < i.bbLower && i.macdHist < 0) return -0.6;

  return 0;
}

const STRATEGIES = {
  trend: scoreTrend,
  momentum: scoreMomentum,
  mean_reversion: scoreMeanReversion,
  breakout: scoreBreakout,
};

const DEFAULT_WEIGHTS = {
  trend: 0.35,
  momentum: 0.30,
  mean_reversion: 0.15,
  breakout: 0.20,
};

function toBool(v, d = false) {
  if (v == null) return d;
  if (typeof v === 'boolean') return v;
  return !['0', 'false', 'no', 'off'].includes(String(v).trim().toLowerCase());
}

function ensembleScore(i, opts = {}) {
  const weights = { ...DEFAULT_WEIGHTS, ...(opts.weights || {}) };
  const threshold = Number.isFinite(opts.entryThreshold) ? opts.entryThreshold : 0.35;
  const safeThreshold = Math.max(-1, Math.min(1, threshold));

  const scores = {};
  let total = 0;
  let wSum = 0;

  for (const [name, fn] of Object.entries(STRATEGIES)) {
    const s = fn(i, opts) || 0;
    scores[name] = Number(s.toFixed(3));
    const w = weights[name] ?? 0;
    total += s * w;
    wSum += w;
  }

  let rawScore = wSum ? total / wSum : 0;
  rawScore = Math.max(-1, Math.min(1, rawScore));

  let direction = rawScore >= safeThreshold ? 'BUY' : rawScore <= -safeThreshold ? 'SELL' : 'HOLD';

  const allowLong = toBool(opts.allowLong, true);
  const allowShort = toBool(opts.allowShort, true);

  if (direction === 'BUY' && !allowLong) direction = 'HOLD';
  if (direction === 'SELL' && !allowShort) direction = 'HOLD';

  const outScore = direction === 'HOLD' ? 0 : rawScore;

  return {
    direction,
    score: Number(outScore.toFixed(3)),
    strength: direction === 'HOLD' ? 0 : Math.min(Math.abs(rawScore), 1),
    scores,
    rawScore: rawScore,
  };
}

const ENTRY_THRESHOLD = 0.35;
module.exports = { ensembleScore, STRATEGIES, DEFAULT_WEIGHTS, ENTRY_THRESHOLD };
