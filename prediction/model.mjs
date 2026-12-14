// -*- coding: utf-8 -*-
/**
 * 5M-DP model modules (DP2) cho Binance Prediction BTC Up/Down 5 phut.
 * Day la san pham khac han Futures: khong SL/TP, khong don bay, khong funding.
 * Nhiem vu cua model: uoc luong P(UP) tai thoi diem quyet dinh, so sanh voi gia mua
 * UP/DOWN thuc te tru di phi -> edge. Khong du edge hoac du lieu loi -> NO_TRADE.
 * Ket qua thang/thua chi duoc gan bang startPrice/endPrice cua chinh hop dong (collector).
 */
import { atrList } from "../engine.mjs";

function flowImbalance(candles, minutes) {
  const w = candles.slice(-minutes);
  const tot = w.reduce((a, c) => a + c.v, 0);
  if (!tot) return 0;
  return w.reduce((a, c) => a + (2 * (c.tb || 0) - c.v), 0) / tot;
}

function retNorm(candles, minutes, atr) {
  if (candles.length <= minutes || !atr) return 0;
  const now = candles[candles.length - 1].c;
  const prev = candles[candles.length - 1 - minutes].c;
  return (now - prev) / atr;
}

function smaLast(candles, n) {
  const w = candles.slice(-n);
  return w.reduce((a, c) => a + c.c, 0) / w.length;
}

export function computeFeatures({ spotCandles = [], futuresCandles = [], nowMs = Date.now() } = {}) {
  const ref = spotCandles.length ? spotCandles : futuresCandles;
  if (ref.length < 60) return null;
  const atrS = atrList(spotCandles.length >= 60 ? spotCandles : futuresCandles);
  const atrF = atrList(futuresCandles.length >= 60 ? futuresCandles : spotCandles);
  const lastAtrS = atrS[atrS.length - 1] || 0;
  const lastAtrF = atrF[atrF.length - 1] || 0;

  // M1: Order Flow Imbalance (Spot + Futures, khung 1m/3m)
  const m1 = {
    ofiSpot1m: spotCandles.length ? flowImbalance(spotCandles, 1) : null,
    ofiSpot3m: spotCandles.length ? flowImbalance(spotCandles, 3) : null,
    ofiFut1m: futuresCandles.length ? flowImbalance(futuresCandles, 1) : null,
    ofiFut3m: futuresCandles.length ? flowImbalance(futuresCandles, 3) : null,
  };

  // M2: Liquidity Absorption — flow manh nhung gia khong dich chuyen tuong ung
  const ret3nS = spotCandles.length ? retNorm(spotCandles, 3, lastAtrS) : 0;
  const held = Math.max(0, Math.min(1, 1 - Math.abs(ret3nS)));
  const absorb = m1.ofiSpot3m != null ? -m1.ofiSpot3m * held : null;

  // M3: Momentum ngan han (10s/30s can tick data, chua co tu nen 1m -> null co chu dich)
  const m3 = {
    ret10sNorm: null,
    ret30sNorm: null,
    ret1mNorm: spotCandles.length ? retNorm(spotCandles, 1, lastAtrS) : null,
    ret3mNorm: ret3nS || null,
  };

  // M4: Volatility & Regime (ER tren 100 nen 1m, vol ratio 60/300 phut)
  const closes = ref.map(c => c.c);
  let er = 0;
  if (closes.length >= 100) {
    let path = 0;
    for (let i = closes.length - 99; i < closes.length; i++) path += Math.abs(closes[i] - closes[i - 1]);
    er = path > 0 ? Math.abs(closes[closes.length - 1] - closes[closes.length - 100]) / path : 0;
  }
  const logrets = [];
  for (let i = closes.length - 300; i < closes.length; i++) {
    if (i > 0 && closes[i] > 0 && closes[i - 1] > 0) logrets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const std = (arr) => {
    if (arr.length < 10) return 0;
    const mu = arr.reduce((a, b) => a + b, 0) / arr.length;
    return Math.sqrt(arr.reduce((a, b) => a + (b - mu) ** 2, 0) / arr.length);
  };
  const volRatio = std(logrets.slice(-60)) / (std(logrets) || 1);
  const sma300 = ref.length >= 300 ? smaLast(ref, 300) : null;
  const lastClose = closes[closes.length - 1];
  const regime = volRatio > 1.5 ? "vol_abnormal"
    : er < 0.18 ? "accumulation"
    : (sma300 != null && lastClose > sma300 ? "trend_up" : (sma300 != null && lastClose < sma300 ? "trend_down" : "neutral"));
  const m4 = { volRatio: +volRatio.toFixed(4), efficiencyRatio: +er.toFixed(4), regime };

  return {
    m1, m2: { absorption: absorb != null ? +absorb.toFixed(4) : null },
    m3, m4,
    asOf: ref[ref.length - 1].t + 60000,
    ageMs: Math.max(0, nowMs - (ref[ref.length - 1].t + 60000)),
  };
}

function erf(x) {
  const s = x < 0 ? -1 : 1;
  x = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return s * y;
}

/** Xac suat ket thu vong tren strike: driftless lognormal theo bien dong con lai cua vong. */
export function modelProbUp(S, K, sigmaTau) {
  if (!S || !K || !(sigmaTau > 0)) return null;
  const z = Math.log(S / K) / sigmaTau;
  return 0.5 * (1 + erf(z / Math.SQRT2));
}

/**
 * Quyet dinh M5: chi giao dich khi edge sau phi vuot nguong va du lieu VERIFIED.
 * Tra ve {action: UP|DOWN|NO_TRADE, edgeUp, edgeDown, reasons[]}.
 */
export function decide({ pUp, upAsk, downAsk, feeRate = 0.02, slipAllow = 0.01, edgeThreshold = 0.03, dataQuality } = {}) {
  const reasons = [];
  if (dataQuality && dataQuality !== "VERIFIED") reasons.push("dataQuality_" + dataQuality);
  if (pUp == null || upAsk == null || downAsk == null) reasons.push("missing_inputs");
  if (reasons.length) return { action: "NO_TRADE", edgeUp: null, edgeDown: null, reasons };
  const edgeUp = pUp - upAsk - feeRate - slipAllow;
  const edgeDown = (1 - pUp) - downAsk - feeRate - slipAllow;
  if (edgeUp >= edgeThreshold && edgeUp >= edgeDown) return { action: "UP", edgeUp: +edgeUp.toFixed(4), edgeDown: +edgeDown.toFixed(4), reasons };
  if (edgeDown >= edgeThreshold) return { action: "DOWN", edgeUp: +edgeUp.toFixed(4), edgeDown: +edgeDown.toFixed(4), reasons };
  return { action: "NO_TRADE", edgeUp: +edgeUp.toFixed(4), edgeDown: +edgeDown.toFixed(4), reasons: ["edge_below_threshold"] };
}
