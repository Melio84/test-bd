'use strict';
/* ════════════════════════════════════════════════════════
   Tests ciblés — gestion des positions papier (bot.js)

   La détection stop-loss / take-profit s'appuie sur le HAUT/BAS de la bougie
   clôturée, avec les règles documentées dans BotAccount.managePosition() :

     R0 — Bougie d'entrée ignorée pour SL/TP/trailing (ses mouvements intrabougie
          ont pu précéder l'ouverture).
     R1 — Stop testé AVANT objectif : si une même bougie touche les deux, le stop
          est considéré atteint en premier (règle conservatrice).
     R2 — Take-profit sur l'extrême favorable de la bougie.
     R3 — Trailing/breakeven uniquement si la position a survécu à la bougie ;
          le stop ne peut jamais se dégrader (max BUY / min SELL) → aucun
          déplacement irréaliste à partir d'informations intrabougie ambiguës.

   Les calculs de frais/slippage/PnL de closePosition() sont reproduits mot pour
   mot dans expectedClose() afin de vérifier qu'ils sont conservés quand la
   fermeture se fait au niveau du stop/objectif. Simulation papier uniquement :
   aucun appel à Kraken n'est effectué (BotAccount ne place jamais d'ordre).
   ════════════════════════════════════════════════════════ */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { BotAccount } = require('../bot.js');

// ── Fixtures déterministes ────────────────────────────────
const SYM  = 'BTCUSDT';
const T0   = 1_700_000_000_000; // timestamp (ms) de la bougie d'entrée
const STEP = 60_000;            // intervalle 1 minute

// Prix de signal 100, ATR 5 → niveaux SL/TP prévisibles :
//   BUY  : entrée 100.05 (slippage 0.05 %), SL 90.05, TP 120.05
//   SELL : entrée  99.95, SL 109.95, TP 79.95
const CFG = {
    riskPerTrade: 0.01, maxLeverage: 1, minTradeAmount: 10,
    feeRate: 0.001, slippageRate: 0.0005,
    stopLossATRMult: 2, riskReward: 2, trailingATRMult: 3,
    minStopPercent: 1.5, cooldownMs: 0, maxPositions: 1,
};
const IND = { atr: 5, ready: true };

function makeAccount() {
    const account = new BotAccount({ id: 'test-paper', balance: 10000 });
    account.log = () => {}; // silencieux en test (pas de console, pas d'effet de bord)
    account.closes = [];
    account.on('trade', e => { if (e.type === 'close') account.closes.push(e); });
    return account;
}

function openPos(account, direction, entryTs = null) {
    const res = account.openPosition(SYM, direction, 100, IND, CFG, 'signal', entryTs);
    assert.ok(res.ok, `l'ouverture doit réussir : ${res.reason}`);
    return res.pos;
}

function candle(ts, o, h, l, c) {
    return { open: o, high: h, low: l, close: c, timestamp: ts };
}

const r2 = n => Number(n.toFixed(2));

// Reproduit EXACTEMENT les calculs de BotAccount.closePosition() (slippage,
// frais d'ouverture/fermeture, PnL net) pour un exit au niveau `level`.
function expectedClose(pos, level) {
    const slip = pos.slippageRate ?? 0;
    const exit = pos.direction === 'BUY' ? level * (1 - slip) : level * (1 + slip);
    const gross = (pos.direction === 'BUY' ? exit - pos.entryPrice : pos.entryPrice - exit) * pos.qty;
    const feeClose = pos.qty * exit * (pos.feeRate ?? 0);
    return { exit, net: gross - pos.feeOpen - feeClose };
}

// La position doit être fermée au niveau attendu avec la raison attendue, et le
// PnL net émis doit correspondre aux calculs historiques de closePosition().
function assertClosed(account, pos, level, reason) {
    assert.equal(Object.keys(account.positions).length, 0, 'la position doit être fermée');
    const trade = account.metrics.closedTrades.at(-1);
    assert.ok(trade, 'un close doit être enregistré dans metrics.closedTrades');
    assert.equal(trade.reason, reason);

    const { exit, net } = expectedClose(pos, level);
    assert.ok(Math.abs(trade.net - r2(net)) <= 0.01,
        `PnL net ${trade.net} ≈ ${r2(net)} (frais/slippage conservés)`);

    const ev = account.closes.at(-1);
    assert.ok(ev, "un événement 'trade' de type close doit être émis");
    assert.equal(ev.reason, reason);
    assert.ok(Math.abs(ev.exit - r2(exit)) <= 0.01,
        `prix de sortie ${ev.exit} ≈ ${r2(exit)} (exit au niveau du stop/objectif)`);
    return trade;
}

function assertStillOpen(account) {
    const pos = account.positions[SYM];
    assert.ok(pos, 'la position doit rester ouverte');
    assert.equal(account.metrics.closedTrades.length, 0, 'aucun close ne doit être enregistré');
    return pos;
}

// ── openPosition : stockage de entryCandleTs ──────────────
test('openPosition stocke entryCandleTs tronquée (ou null par défaut)', () => {
    const a = makeAccount();
    const p1 = openPos(a, 'BUY', T0 + 123456.789);
    assert.equal(p1.entryCandleTs, T0 + 123456, 'timestamp tronqué en entier (ms)');

    a.closePosition(SYM, p1.stopLoss, 'test'); // libère le symbole
    const p2 = openPos(a, 'SELL');
    assert.equal(p2.entryCandleTs, null, 'null quand aucune bougie d\'entrée n\'est fournie');
});

// ── BUY ───────────────────────────────────────────────────
test('BUY — stop touché par le bas de la bougie (clôture sûre)', () => {
    const a = makeAccount();
    const pos = openPos(a, 'BUY', T0);
    // Bougie suivante : le low traverse le SL mais la clôture reste au-dessus.
    a.managePosition(SYM, 94, IND, CFG, candle(T0 + STEP, 95, 96, 89, 94));
    assertClosed(a, pos, pos.stopLoss, 'stop-loss');
});

test('BUY — objectif touché par le haut de la bougie (clôture sûre)', () => {
    const a = makeAccount();
    const pos = openPos(a, 'BUY', T0);
    // Le high atteint le TP ; le low reste bien au-dessus du SL.
    a.managePosition(SYM, 118, IND, CFG, candle(T0 + STEP, 110, 125, 109, 118));
    assertClosed(a, pos, pos.takeProfit, 'take-profit');
});

test('BUY — SL et TP touchés dans la même bougie → stop d\'abord (règle R1)', () => {
    const a = makeAccount();
    const pos = openPos(a, 'BUY', T0);
    const slInit = pos.stopLoss;
    // La plage couvre à la fois le SL et le TP : ordre intrabougie inconnu →
    // scénario défavorable. L'exit au NIVEAU INITIAL du stop prouve aussi que le
    // trailing n'a pas été appliqué depuis le high de cette bougie avant close.
    a.managePosition(SYM, 100, IND, CFG, candle(T0 + STEP, 100, 125, 89, 100));
    assertClosed(a, pos, slInit, 'stop-loss');
});

test('BUY — bougie d\'entrée ignorée pour SL/TP/trailing (règle R0)', () => {
    const a = makeAccount();
    const pos = openPos(a, 'BUY', T0);
    const slInit = pos.stopLoss;
    // Bougie d'entrée : son low est sous le SL et son high au-dessus du seuil de
    // breakeven — mais ces mouvements ont pu précéder l'ouverture → rien à faire.
    a.managePosition(SYM, 100, IND, CFG, candle(T0, 95, 102, 88, 100));
    const still = assertStillOpen(a);
    assert.equal(still.stopLoss, slInit, 'le stop ne doit pas bouger sur la bougie d\'entrée');
    assert.equal(still.highest, 100, 'highest ne doit pas être mis à jour (reste au prix de signal)');

    // La bougie SUIVANTE repasse sous le stop → fermeture normale.
    a.managePosition(SYM, 93, IND, CFG, candle(T0 + STEP, 94, 95, 89, 93));
    assertClosed(a, pos, slInit, 'stop-loss');
});

test('BUY — trailing : ancre favorable, jamais de dégradation, exit au niveau traîné (règle R3)', () => {
    const a = makeAccount();
    const pos = openPos(a, 'BUY', T0);
    // c1 : survie ; high 112 ≥ entrée+stopDistance → breakeven, stop remonté à l'entrée.
    a.managePosition(SYM, 110, IND, CFG, candle(T0 + STEP, 100, 112, 99, 110));
    assertStillOpen(a);
    assert.equal(pos.breakeven, true, 'breakeven déclenché');
    assert.equal(pos.highest, 112);
    assert.equal(pos.stopLoss, pos.entryPrice, 'stop remonté au prix d\'entrée (breakeven)');

    // c2 : survie ; trailing ATR depuis high 118 → stop = 118 - 3*5 = 103.
    a.managePosition(SYM, 117, IND, CFG, candle(T0 + 2 * STEP, 110, 118, 113, 117));
    assertStillOpen(a);
    assert.equal(pos.stopLoss, 103, 'trailing appliqué depuis le high de la bougie survivante');

    // c3 : bougie baissière mais survivante (low 104 > stop 103) → le stop ne
    // doit PAS redescendre (monotonie BUY).
    a.managePosition(SYM, 105, IND, CFG, candle(T0 + 3 * STEP, 117, 117.5, 104, 105));
    assertStillOpen(a);
    assert.equal(pos.stopLoss, 103, 'le stop ne se dégrade jamais (max BUY)');
    assert.equal(pos.highest, 118, 'highest inchangé par une bougie plus basse');

    // c4 : le low 102 traverse le stop traîné → fermeture au niveau traîné.
    a.managePosition(SYM, 106, IND, CFG, candle(T0 + 4 * STEP, 107, 107, 102, 106));
    assertClosed(a, pos, 103, 'stop-loss');
});

// ── SELL (miroir des cas BUY) ─────────────────────────────
test('SELL — stop touché par le haut de la bougie (clôture sûre)', () => {
    const a = makeAccount();
    const pos = openPos(a, 'SELL', T0);
    // Le high traverse le SL ; la clôture reste en dessous.
    a.managePosition(SYM, 105, IND, CFG, candle(T0 + STEP, 104, 112, 103, 105));
    assertClosed(a, pos, pos.stopLoss, 'stop-loss');
});

test('SELL — objectif touché par le bas de la bougie (clôture sûre)', () => {
    const a = makeAccount();
    const pos = openPos(a, 'SELL', T0);
    // Le low atteint le TP ; le high reste bien en dessous du SL.
    a.managePosition(SYM, 80, IND, CFG, candle(T0 + STEP, 85, 86, 75, 80));
    assertClosed(a, pos, pos.takeProfit, 'take-profit');
});

test('SELL — SL et TP touchés dans la même bougie → stop d\'abord (règle R1)', () => {
    const a = makeAccount();
    const pos = openPos(a, 'SELL', T0);
    const slInit = pos.stopLoss;
    // La plage couvre à la fois le SL et le TP → scénario défavorable ; l'exit au
    // niveau initial du stop prouve que le trailing n'a pas été appliqué avant close.
    a.managePosition(SYM, 100, IND, CFG, candle(T0 + STEP, 100, 112, 75, 100));
    assertClosed(a, pos, slInit, 'stop-loss');
});

test('SELL — bougie d\'entrée ignorée pour SL/TP/trailing (règle R0)', () => {
    const a = makeAccount();
    const pos = openPos(a, 'SELL', T0);
    const slInit = pos.stopLoss;
    // Bougie d'entrée : son high est au-dessus du SL → ignorée.
    a.managePosition(SYM, 100, IND, CFG, candle(T0, 105, 113, 104, 100));
    const still = assertStillOpen(a);
    assert.equal(still.stopLoss, slInit, 'le stop ne doit pas bouger sur la bougie d\'entrée');
    assert.equal(still.lowest, 100, 'lowest ne doit pas être mis à jour (reste au prix de signal)');

    // La bougie SUIVANTE repasse au-dessus du stop → fermeture normale.
    a.managePosition(SYM, 108, IND, CFG, candle(T0 + STEP, 106, 112, 105, 108));
    assertClosed(a, pos, slInit, 'stop-loss');
});

test('SELL — trailing : ancre favorable, jamais de dégradation, exit au niveau traîné (règle R3)', () => {
    const a = makeAccount();
    const pos = openPos(a, 'SELL', T0);
    // c1 : survie ; low 93 → trailing ATR : stop = min(109.95, 93 + 15) = 108.
    a.managePosition(SYM, 94, IND, CFG, candle(T0 + STEP, 100, 101, 93, 94));
    assertStillOpen(a);
    assert.equal(pos.lowest, 93);
    assert.equal(pos.stopLoss, 108, 'trailing appliqué depuis le low de la bougie survivante');

    // c2 : survie ; low 86 ≤ entrée-stopDistance → breakeven, stop = min(101, 99.95).
    a.managePosition(SYM, 87, IND, CFG, candle(T0 + 2 * STEP, 94, 95, 86, 87));
    assertStillOpen(a);
    assert.equal(pos.breakeven, true, 'breakeven déclenché');
    assert.equal(pos.stopLoss, pos.entryPrice, 'stop ramené au prix d\'entrée (breakeven)');

    // c3 : bougie haussière mais survivante (high 92 < stop 99.95) → le stop ne
    // doit PAS remonter (monotonie SELL).
    a.managePosition(SYM, 90, IND, CFG, candle(T0 + 3 * STEP, 87, 92, 85.5, 90));
    assertStillOpen(a);
    assert.equal(pos.stopLoss, pos.entryPrice, 'le stop ne se dégrade jamais (min SELL)');
    assert.equal(pos.lowest, 85.5, 'lowest mis à jour par une bougie plus basse');

    // c4 : le high 100.5 traverse le stop traîné → fermeture au niveau traîné.
    a.managePosition(SYM, 97, IND, CFG, candle(T0 + 4 * STEP, 96, 100.5, 95, 97));
    assertClosed(a, pos, pos.entryPrice, 'stop-loss');
});

// ── Repli sans bougie (compatibilité) ─────────────────────
test('Repli sans bougie : la détection par seule clôture reste fonctionnelle', () => {
    const a = makeAccount();
    const pos = openPos(a, 'BUY'); // entryCandleTs null → pas de garde R0
    // Clôture sous le SL (pas de haut/bas fourni) → fermeture au niveau du stop.
    a.managePosition(SYM, 89, IND, CFG);
    assertClosed(a, pos, pos.stopLoss, 'stop-loss');

    const b = makeAccount();
    const pos2 = openPos(b, 'SELL');
    // Clôture au-dessus du SL (SELL) → fermeture au niveau du stop.
    b.managePosition(SYM, 111, IND, CFG);
    assertClosed(b, pos2, pos2.stopLoss, 'stop-loss');
});

// ── État persistant legacy (sans entryCandleTs) ───────────
test('État legacy sans entryCandleTs : détection SL normale, pas de garde R0', () => {
    const a = makeAccount();
    const pos = openPos(a, 'BUY');
    // Simule un état sauvegardé avant l'ajout du champ.
    pos.entryCandleTs = undefined;
    // Même timestamp que la bougie d'entrée : sans le champ, aucune exclusion →
    // le low sous le SL ferme normalement (pas de crash).
    a.managePosition(SYM, 94, IND, CFG, candle(T0, 95, 96, 89, 94));
    assertClosed(a, pos, pos.stopLoss, 'stop-loss');
});
