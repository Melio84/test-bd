'use strict';

const avg = arr => arr.reduce((a, b) => a + b, 0) / (arr.length || 1);
const k = period => 2 / (period + 1);

class IndicatorEngine {
  constructor(cfg = {}) {
    this.rsiPeriod = cfg.rsiPeriod ?? 14;
    this.macdFast = cfg.macdFast ?? 12;
    this.macdSlow = cfg.macdSlow ?? 26;
    this.macdSignal = cfg.macdSignal ?? 9;
    this.bbPeriod = cfg.bbPeriod ?? 20;
    this.bbMult = cfg.bbMult ?? 2;
    this.atrPeriod = cfg.atrPeriod ?? 14;
    this.adxPeriod = cfg.adxPeriod ?? 14;
    this.stochPeriod = cfg.stochPeriod ?? 14;
    this.volPeriod = cfg.volPeriod ?? 20;

    this.prevClose = null;
    this.prevHigh = null;
    this.prevLow = null;
    this.count = 0;

    this._gains = [];
    this._losses = [];
    this.avgGain = 0;
    this.avgLoss = 0;
    this.rsiSeeded = false;

    this.emaFast = null;
    this.emaSlow = null;
    this.macdLine = 0;
    this.macdSignalLine = null;

    this._trs = [];
    this.atr = null;

    this.trSmooth = 0;
    this.plusDM = 0;
    this.minusDM = 0;
    this.plusDI = 0;
    this.minusDI = 0;
    this.adx = null;
    this._adxCount = 0;
    this._trAccum = 0;
    this._pdmAccum = 0;
    this._mdmAccum = 0;
    this._dxAccum = 0;
    this._dxCount = 0;

    this.stochK = 50;
    this.stochD = null;

    this.lastVolume = 0;
    this.volumes = [];
    this.closes = [];
    this.highs = [];
    this.lows = [];
    this._keep = Math.max(this.bbPeriod, this.stochPeriod, this.volPeriod);

    this._minReadyCount = Math.max(
      this.rsiPeriod + 1,
      this.atrPeriod + 1,
      this.adxPeriod * 2 + 2,
      this.macdSlow + this.macdSignal + 5,
      this.bbPeriod,
      this.stochPeriod,
      this.volPeriod
    );
  }

  push(candle) {
    const { high, low, close, volume } = candle;
    this.count++;
    const pc = this.prevClose;
    this.prevClose = close;

    if (Number.isFinite(volume)) {
      this.lastVolume = volume;
      this.volumes.push(volume);
      if (this.volumes.length > this._keep) this.volumes.shift();
    }

    this.closes.push(close);
    if (this.closes.length > this._keep) this.closes.shift();
    this.highs.push(high);
    if (this.highs.length > this._keep) this.highs.shift();
    this.lows.push(low);
    if (this.lows.length > this._keep) this.lows.shift();

    if (pc !== null) {
      const gain = Math.max(close - pc, 0);
      const loss = Math.max(pc - close, 0);

      if (!this.rsiSeeded) {
        this._gains.push(gain);
        this._losses.push(loss);

        if (this._gains.length >= this.rsiPeriod) {
          this.avgGain = avg(this._gains.slice(-this.rsiPeriod));
          this.avgLoss = avg(this._losses.slice(-this.rsiPeriod));
          this.rsiSeeded = true;
          this._gains = [];
          this._losses = [];
        }
      } else {
        this.avgGain = (this.avgGain * (this.rsiPeriod - 1) + gain) / this.rsiPeriod;
        this.avgLoss = (this.avgLoss * (this.rsiPeriod - 1) + loss) / this.rsiPeriod;
      }

      const tr = Math.max(high - low, Math.abs(high - pc), Math.abs(low - pc));
      if (this.atr === null) {
        this._trs.push(tr);
        if (this._trs.length >= this.atrPeriod) {
          this.atr = avg(this._trs);
          this._trs = [];
        }
      } else {
        this.atr = (this.atr * (this.atrPeriod - 1) + tr) / this.atrPeriod;
      }

      const upMove = high - this.prevHigh;
      const downMove = this.prevLow - low;
      const plusDMv = (upMove > downMove && upMove > 0) ? upMove : 0;
      const minusDMv = (downMove > upMove && downMove > 0) ? downMove : 0;

      this._adxCount++;
      if (this._adxCount < this.adxPeriod) {
        this._trAccum += tr;
        this._pdmAccum += plusDMv;
        this._mdmAccum += minusDMv;
      } else if (this._adxCount === this.adxPeriod) {
        this.trSmooth = this._trAccum;
        this.plusDM = this._pdmAccum;
        this.minusDM = this._mdmAccum;
        this._trAccum = this._pdmAccum = this._mdmAccum = 0;
        this._updateDI();
      } else if (this.trSmooth > 0) {
        this.trSmooth = this.trSmooth - this.trSmooth / this.adxPeriod + tr;
        this.plusDM = this.plusDM - this.plusDM / this.adxPeriod + plusDMv;
        this.minusDM = this.minusDM - this.minusDM / this.adxPeriod + minusDMv;
        this._updateDI();
      }
    }

    this.prevHigh = high;
    this.prevLow = low;

    this.emaFast = this.emaFast === null ? close : close * k(this.macdFast) + this.emaFast * (1 - k(this.macdFast));
    this.emaSlow = this.emaSlow === null ? close : close * k(this.macdSlow) + this.emaSlow * (1 - k(this.macdSlow));
    this.macdLine = this.emaFast - this.emaSlow;
    this.macdSignalLine = this.macdSignalLine === null
      ? this.macdLine
      : this.macdLine * k(this.macdSignal) + this.macdSignalLine * (1 - k(this.macdSignal));

    if (this.highs.length >= this.stochPeriod) {
      const hh = Math.max(...this.highs.slice(-this.stochPeriod));
      const ll = Math.min(...this.lows.slice(-this.stochPeriod));
      this.stochK = hh === ll ? 50 : ((close - ll) / (hh - ll)) * 100;
      this.stochD = this.stochD === null ? this.stochK : (this.stochK + 2 * this.stochD) / 3;
    }
  }

  _updateDI() {
    if (this.trSmooth === 0) return;

    this.plusDI = 100 * this.plusDM / this.trSmooth;
    this.minusDI = 100 * this.minusDM / this.trSmooth;
    const sum = this.plusDI + this.minusDI;
    if (sum === 0) return;

    const dx = 100 * Math.abs(this.plusDI - this.minusDI) / sum;

    if (this.adx === null) {
      this._dxAccum += dx;
      this._dxCount++;
      if (this._dxCount >= this.adxPeriod) {
        this.adx = this._dxAccum / this._dxCount;
        this._dxAccum = 0;
        this._dxCount = 0;
      }
    } else {
      this.adx = (this.adx * (this.adxPeriod - 1) + dx) / this.adxPeriod;
    }
  }

  get() {
    const rsi = !this.rsiSeeded ? 50
      : this.avgLoss === 0 ? 100
      : 100 - 100 / (1 + this.avgGain / this.avgLoss);

    let bbUpper = NaN, bbLower = NaN, bbMid = NaN;
    if (this.closes.length >= this.bbPeriod) {
      const slice = this.closes.slice(-this.bbPeriod);
      const mean = avg(slice);
      const sd = Math.sqrt(slice.reduce((s, v) => s + (v - mean) ** 2, 0) / this.bbPeriod);
      bbMid = mean;
      bbUpper = mean + this.bbMult * sd;
      bbLower = mean - this.bbMult * sd;
    }

    const volSlice = this.volumes.slice(-this.volPeriod);
    let avgVol = 0;
    if (volSlice.length > 1) avgVol = avg(volSlice.slice(1));
    else if (volSlice.length > 0) avgVol = avg(volSlice);

    const volRatio = this.lastVolume > 0 ? Math.min(5, this.lastVolume / avgVol) : 1;

    return {
      close: this.prevClose,
      rsi,
      emaFast: this.emaFast,
      emaSlow: this.emaSlow,
      macdLine: this.macdLine,
      macdSignal: this.macdSignalLine ?? 0,
      macdHist: this.macdLine - (this.macdSignalLine ?? 0),
      bbUpper,
      bbLower,
      bbMid,
      atr: this.atr ?? 0,
      adx: this.adx ?? 0,
      plusDI: this.plusDI,
      minusDI: this.minusDI,
      stochK: this.stochK,
      stochD: this.stochD ?? 50,
      lastVolume: Number.isFinite(this.lastVolume) ? this.lastVolume : 0,
      avgVol20: Number(avgVol.toFixed(4)),
      volRatio: Number(volRatio.toFixed(3)),
      /* FIX : this.bbUpper n'existe pas sur l'instance (bbUpper est une locale de get())
         → isFinite(undefined) = false → ready était TOUJOURS faux, aucun trade possible. */
      ready: this.count >= this._minReadyCount && this.rsiSeeded && this.atr !== null && this.macdSignalLine !== null && Number.isFinite(bbUpper),
    };
  }
}

module.exports = { IndicatorEngine };
