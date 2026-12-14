#!/usr/bin/env node
// -*- coding: utf-8 -*-
/**
 * 5M-DP Paper Bot — Binance Prediction BTC Up/Down 5 phut.
 * Mac dinh PAPER thuan: chi ghi nhan tin hieu va lenh gia mao (khong tien that).
 * - Co BINANCE_API_KEY/SECRET (chi-doc, dat trong bien moi truong local): lay gia token
 *   UP/DOWN that tu order-book, vao lenh gia mao tai best ask.
 * - Chua co khoa: che do SIMULATED dung gia Spot/Chainlink on-chain + gia thi truong mo phong
 *   theo bien dong 24h — moi ghi deu gan nhan SIMULATED, khong phai gia that.
 * LIVE dat lenh that CHUA duoc cai dat (can xac minh API dat lenh vi du truoc): MODE=live se tu choi chay.
 * Phuong phap giu nguyen nhu da khoa: first-touch khong ap dung o day; day la he thong rieng cho Prediction:
 * quyet dinh tai moi thoi diem trong vong dua tren P(UP) so voi best ask tru phi, du lieu thieu/loi -> NO TRADE.
 */
import { createHmac, randomUUID } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { computeFeatures, modelProbUp, decide } from "./model.mjs";
import { fetchChainlinkBtc } from "./collector.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const MODE = (process.env.BOT_MODE || "paper").toLowerCase();
const API_KEY = process.env.BINANCE_API_KEY || "";
const API_SECRET = process.env.BINANCE_API_SECRET || "";
const POLL_MS = parseInt(process.env.POLL_MS || "5000", 10);
const EDGE_THR = parseFloat(process.env.EDGE_THRESHOLD || "0.03");
const SLIP_ALLOW = parseFloat(process.env.SLIP_ALLOW || "0.01");
const ROUND_MS = 300000;
const SIGNALS = join(HERE, "paper_signals.jsonl");
const EVALUATIONS = join(HERE, "paper_evaluations.jsonl");
const ROUND_REPORTS = join(HERE, "paper_round_reports.jsonl");
const TRADES = join(HERE, "paper_trades.jsonl");
const STATEF = join(HERE, "paper_state.json");
const ALERTS_STATE = join(HERE, "paper_alerts_state.json");
const API_MODE = Boolean(API_KEY && API_SECRET);

if (MODE === "live") {
  console.error("LIVE chua duoc cai dat cho Prediction (can xac minh API dat lenh/vi truoc khi dung tien that). Bot tu choi chay live.");
  process.exit(3);
}

let openPos = {};          // roundStart -> position
let alerts = {};           // roundStart -> active alert (signalId/expiresAt/status)
let curRoundStats = null;  // tong hop theo phien de bao cao cuoi moi vong 5 phut
let spotCache = { at: 0, candles: [] };
let futCache = { at: 0, candles: [] };
let sigmaCache = { at: 0, value: null };

async function logLine(file, obj) {
  try { await appendFile(file, JSON.stringify(obj) + "\n", "utf-8"); } catch (e) {}
}
async function saveAlerts() {
  try { await writeFile(ALERTS_STATE, JSON.stringify(alerts, null, 1), "utf-8"); } catch (e) {}
}

function classifyWarnings({ pUp, upAsk, downAsk, upBid, downBid, feats, quality }) {
  const w = [];
  if (quality === "INVALID") w.push("INVALID");
  else if (quality === "INCOMPLETE") w.push("INCOMPLETE");
  if (pUp != null && Math.max(pUp, 1 - pUp) < 0.6) w.push("LOW_CONFIDENCE");
  if (feats?.m4?.volRatio > 1.5 || feats?.m4?.regime === "vol_abnormal") w.push("HIGH_VOLATILITY");
  const spreadUp = (upAsk != null && upBid != null) ? upAsk - upBid : null;
  const spreadDown = (downAsk != null && downBid != null) ? downAsk - downBid : null;
  if ((spreadUp != null && spreadUp > 0.08) || (spreadDown != null && spreadDown > 0.08)) w.push("POOR_LIQUIDITY");
  return w;
}

async function saveState() {
  try { await writeFile(STATEF, JSON.stringify(openPos, null, 1), "utf-8"); } catch (e) {}
}

async function signedGet(path, params = {}) {
  params.timestamp = Date.now();
  const qs = new URLSearchParams(params).toString();
  const sig = createHmac("sha256", API_SECRET).update(qs).digest("hex");
  const res = await fetch("https://api.binance.com" + path + "?" + qs + "&signature=" + sig, {
    headers: { "X-MBX-APIKEY": API_KEY },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error("Binance " + res.status + " " + JSON.stringify(body).slice(0, 200));
  return body;
}

function mapKlines(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map(r => ({ t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5], tb: +(r[9] || 0) }));
}

async function getCandles(kind) {
  const cache = kind === "spot" ? spotCache : futCache;
  if (cache.candles.length && Date.now() - cache.at < 60000) return cache.candles;
  const url = kind === "spot"
    ? "https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=1500"
    : "https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1m&limit=300";
  const rows = await (await fetch(url)).json();
  const candles = mapKlines(rows);
  if (kind === "spot") spotCache = { at: Date.now(), candles }; else futCache = { at: Date.now(), candles };
  return candles;
}

async function sigma1mSpot() {
  if (sigmaCache.value && Date.now() - sigmaCache.at < 60000) return sigmaCache.value;
  const cs = await getCandles("spot");
  if (cs.length < 30) return null;
  const allRets = [];
  for (let i = 1; i < cs.length; i++) allRets.push(Math.log(cs[i].c / cs[i - 1].c));
  const rets = allRets.slice(-60); // bien dong mo hinh: dung 60 phut gan nhat (khac han cua so 24h cua thi truong mo phong)
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  sigmaCache = { at: Date.now(), value: sd };
  return sd;
}

async function currentUnderlying() {
  // Chuan hoa: gia quyet dinh lay tu Binance Spot BTCUSDT (strike cung tu Spot).
  // Chainlink on-chain chi ghi de doi chieu quyet toan, khong dung lam gia chinh.
  let spot = null, chain = null;
  try {
    const r = await (await fetch("https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT")).json();
    const p = parseFloat(r.price);
    if (isFinite(p)) spot = { price: p, source: "BINANCE_SPOT", updatedAtMs: Date.now() };
  } catch (e) {}
  try { const c = await fetchChainlinkBtc(); chain = { price: c.price, updatedAtMs: c.updatedAtMs }; } catch (e) {}
  if (spot) return { ...spot, chainlinkPrice: chain?.price ?? null, chainlinkUpdatedAtMs: chain?.updatedAtMs ?? null };
  if (chain) return { price: chain.price, source: "CHAINLINK_BSC_ONCHAIN", updatedAtMs: chain.updatedAtMs, chainlinkPrice: chain.price, chainlinkUpdatedAtMs: chain.updatedAtMs };
  return { price: null, source: null, updatedAtMs: null, chainlinkPrice: null, chainlinkUpdatedAtMs: null };
}

async function fetchOrderBookBest(vendor, marketId, tokenId) {
  if (!vendor || marketId == null || tokenId == null) return { bestBid: null, bestAsk: null };
  const resp = await signedGet("/sapi/v1/w3w/wallet/prediction/order-book", { vendor, marketId, tokenId });
  const book = resp?.data || resp || {};
  const lvlP = (x) => { const v = parseFloat(Array.isArray(x) ? x[0] : x.price); return isFinite(v) ? v : null; };
  const bids = (book.bids || []).map(lvlP).filter(v => v != null);
  const asks = (book.asks || []).map(lvlP).filter(v => v != null);
  return { bestBid: bids.length ? Math.max(...bids) : null, bestAsk: asks.length ? Math.min(...asks) : null };
}

async function settlePosition(roundStart) {
  const pos = openPos[roundStart];
  if (!pos) return;
  let endPrice = null, source = null;
  if (pos.mode === "PAPER_API" && pos.topicId) {
    try {
      const det = await signedGet("/sapi/v1/w3w/wallet/prediction/market/detail", { marketTopicId: pos.topicId });
      const vd = (det?.data || det || {}).variantData || {};
      if (vd.endPrice != null) { endPrice = parseFloat(vd.endPrice); source = "CONTRACT_API"; }
    } catch (e) {}
    if (endPrice == null && Date.now() - pos.endMs < 3600000) return; // doi them o cac poll sau
  }
  if (endPrice == null) {
    // SIMULATED: dung gia spot tai thoi diem ket thuc vong (proxy, gan nhan ro rang)
    const cs = await getCandles("spot").catch(() => []);
    const last = cs.find(c => c.t >= roundStart + ROUND_MS - 60000);
    endPrice = last ? last.c : pos.lastUnderlying;
    source = "SPOT_PROXY_SIM";
  }
  const tie = endPrice === pos.strike;
  const label = tie ? "TIE_UNVERIFIED" : (endPrice > pos.strike ? "UP" : "DOWN");
  const win = !tie && ((pos.side === "UP" && label === "UP") || (pos.side === "DOWN" && label === "DOWN"));
  const cost = pos.ask + pos.feeRate + pos.slipAllow;
  const pnl = tie ? 0 : (win ? 1 - cost : -cost);
  const rec = {
    roundStart, topicId: pos.topicId || null, side: pos.side, mode: pos.mode,
    entryTime: pos.entryTime, ask: pos.ask, feeRate: pos.feeRate, slipAllow: pos.slipAllow,
    entryPriceAtSignal: pos.entryPriceAtSignal, strike: pos.strike, endPrice, settlementSource: source,
    label, pnlTokens: +pnl.toFixed(4), closedAt: Date.now(),
    signalId: pos.signalId || null,
    brier: (label === "UP" || label === "DOWN") && pos.pUp != null ? +((pos.pUp - (label === "UP" ? 1 : 0)) ** 2).toFixed(4) : null,
    predictionError: (label === "UP" || label === "DOWN") && pos.pUp != null ? +(pos.pUp - (label === "UP" ? 1 : 0)).toFixed(4) : null,
  };
  await logLine(TRADES, rec);
  console.log(`[PAPER CLOSE] round ${new Date(roundStart).toISOString()} ${pos.side} ${label} pnl ${pnl >= 0 ? "+" : ""}${pnl.toFixed(3)} tokens (${pos.mode})`);
  delete openPos[roundStart];
  await saveState();
}

async function emitRoundReport(stats) {
  if (!stats) return;
  let endPrice = null;
  try {
    const cs = await getCandles("spot").catch(() => []);
    const lastC = cs.find(c => c.t === stats.roundStart + ROUND_MS - 60000);
    if (lastC) endPrice = lastC.c;
  } catch (e) {}
  const outcome = endPrice == null || stats.strike == null ? null : (endPrice >= stats.strike ? "UP" : "DOWN");
  const lean = stats.lastPUp == null ? null : (stats.lastPUp >= 0.5 ? "UP" : "DOWN");
  const rec = {
    type: "ROUND_REPORT", roundStart: stats.roundStart, roundEnd: stats.roundStart + ROUND_MS,
    strike: stats.strike, evals: stats.evals,
    bestEdgeUp: stats.bestEdgeUp, bestEdgeDown: stats.bestEdgeDown,
    lean, pUpFinal: stats.lastPUp,
    actionTaken: stats.opened ? "OPENED" : "NO_TRADE",
    endPriceProxy: endPrice, outcomeProxy: outcome,
    correctLean: outcome && lean ? (lean === outcome) : null,
    reportedAt: Date.now(),
  };
  await logLine(ROUND_REPORTS, rec);
  console.log(`[ROUND REPORT] ${new Date(stats.roundStart).toISOString().slice(11, 16)} lean=${lean || "—"} pUp=${stats.lastPUp != null ? stats.lastPUp.toFixed(3) : "—"} bestEdgeUp=${stats.bestEdgeUp ?? "—"} bestEdgeDown=${stats.bestEdgeDown ?? "—"} action=${rec.actionTaken} outcomeProxy=${outcome || "—"} correctLean=${rec.correctLean}`);
}

async function poll() {
  const now = Date.now();
  const roundStart = Math.floor(now / ROUND_MS) * ROUND_MS;
  const roundEnd = roundStart + ROUND_MS;
  if (!curRoundStats || curRoundStats.roundStart !== roundStart) {
    if (curRoundStats) await emitRoundReport(curRoundStats);
    curRoundStats = { roundStart, evals: 0, bestEdgeUp: null, bestEdgeDown: null, lastPUp: null, opened: false, strike: null };
  }
  // Don dep cac vong da ket thuc
  for (const rs of Object.keys(openPos).map(Number)) {
    if (now >= rs + ROUND_MS) await settlePosition(rs);
  }
  const und = await currentUnderlying();
  const S = und.price;
  if (!S) { await logLine(EVALUATIONS, { ts: now, roundStart, action: "NO_TRADE", reasons: ["missing_underlying"], mode }); return; }
  const spot = await getCandles("spot").catch(() => []);
  const fut = await getCandles("fut").catch(() => []);
  const feats = computeFeatures({ spotCandles: spot, futuresCandles: fut, nowMs: now });
  const s1 = await sigma1mSpot();
  if (!s1) { await logLine(EVALUATIONS, { ts: now, roundStart, action: "NO_TRADE", reasons: ["missing_sigma"], mode, priceSource: und.source }); return; }
  const tauSec = Math.max((roundEnd - now) / 1000, 1);

  let strike = null, upAsk = null, downAsk = null, upBid = null, downBid = null, feeRate = 0.02, topicId = null, provider = null, upMarketId = null, downMarketId = null;
  let mode = "SIMULATED";
  if (API_MODE) {
    try {
      const listResp = await signedGet("/sapi/v1/w3w/wallet/prediction/market/list", { limit: 100, offset: 0 });
      const topics = listResp?.data?.marketTopics || listResp?.marketTopics || listResp?.data || [];
      const topic = (Array.isArray(topics) ? topics : []).find(t => /BTC/i.test(String(t.symbol || "") + " " + String(t.title || "")));
      if (topic) {
        topicId = topic.marketTopicId;
        const det = await signedGet("/sapi/v1/w3w/wallet/prediction/market/detail", { marketTopicId: topicId }).catch(() => topic);
        const d = det?.data || det || {};
        const vd = d.variantData || topic.variantData || {};
        strike = parseFloat(vd.startPrice);
        provider = vd.priceFeedProvider || null;
        feeRate = (topic.feeRateBps ?? d.feeRateBps ?? 200) / 10000;
        const markets = d.markets || d.outcomes || topic.markets || topic.outcomes || [];
        const vendor = topic.vendor || d.vendor || null;
        for (const o of Array.isArray(markets) ? markets : []) {
          const nm = String(o.name || o.outcome || "").toUpperCase();
          const isUp = nm.includes("UP") || nm.includes("YES") || nm.includes("HIGH");
          const isDown = nm.includes("DOWN") || nm.includes("NO") || nm.includes("LOW");
          if (!isUp && !isDown) continue;
          const book = await fetchOrderBookBest(vendor, o.marketId ?? o.id, o.tokenId).catch(() => null);
          if (isUp) { upAsk = book?.bestAsk ?? parseFloat(o.price); upBid = book?.bestBid ?? null; upMarketId = o.marketId ?? o.id ?? null; }
          else { downAsk = book?.bestAsk ?? parseFloat(o.price); downBid = book?.bestBid ?? null; downMarketId = o.marketId ?? o.id ?? null; }
        }
        mode = "PAPER_API";
      }
    } catch (e) {
      console.log("API poll loi (chuyen SIM tam thoi):", e.message);
    }
  }
  if (strike == null || !isFinite(strike)) {
    const c0 = spot.find(c => c.t === roundStart);
    strike = c0 ? c0.o : S;
    mode = API_MODE ? mode : "SIMULATED";
  }
  if (mode === "SIMULATED") {
    // Gia thi truong mo phong: xac suat theo bien dong 24h + spread 1% + slip 1% (gan nhan ro rang la gia dinh)
    const rets24 = [];
    const closes = spot.map(c => c.c);
    for (let i = Math.max(1, closes.length - 1440); i < closes.length; i++) rets24.push(Math.log(closes[i] / closes[i - 1]));
    const mu = rets24.reduce((a, b) => a + b, 0) / Math.max(rets24.length, 1);
    const sd24 = Math.sqrt(rets24.reduce((a, b) => a + (b - mu) ** 2, 0) / Math.max(rets24.length, 1));
    const pMkt = modelProbUp(S, strike, sd24 * Math.sqrt(tauSec / 60));
    upAsk = Math.min(Math.max(pMkt + 0.01, 0.01), 0.99);
    downAsk = Math.min(Math.max((1 - pMkt) + 0.01, 0.01), 0.99);
    feeRate = 0; // da nam trong ask mo phong o tren (spread+slip), tranh tinh trung
  }
  const sigmaTau = s1 * Math.sqrt(tauSec / 60);
  const pUp = modelProbUp(S, strike, sigmaTau);
  const quality = (mode === "PAPER_API" && (upAsk == null || downAsk == null || !provider)) ? "INCOMPLETE" : "VERIFIED";
  const decision = decide({ pUp, upAsk, downAsk, feeRate, slipAllow: mode === "SIMULATED" ? 0 : SLIP_ALLOW, edgeThreshold: EDGE_THR, dataQuality: quality });
  const warnings = classifyWarnings({ pUp, upAsk, downAsk, upBid, downBid, feats, quality });
  if (decision.action === "NO_TRADE" && !warnings.includes("NO_EDGE")) warnings.push("NO_EDGE");
  await logLine(EVALUATIONS, {
    ts: now, roundStart, S, strike, pUp, upAsk, downAsk,
    edgeUp: decision.edgeUp, edgeDown: decision.edgeDown,
    action: decision.action, reasons: decision.reasons, warnings, mode,
    priceSource: und.source, chainlinkPrice: und.chainlinkPrice ?? null,
    features: feats,
  });

  // Vong doi tin hieu: ALERT (phat hanh) -> FILL (paper) khi edge van dung o poll ke tiep;
  // mat edge hoac qua han -> REVOKED/EXPIRED, khong de tin hieu cu bi nham la tin hieu moi.
  curRoundStats.evals += 1;
  curRoundStats.lastPUp = pUp;
  curRoundStats.strike = strike;
  if (decision.edgeUp != null) curRoundStats.bestEdgeUp = curRoundStats.bestEdgeUp == null ? decision.edgeUp : Math.max(curRoundStats.bestEdgeUp, decision.edgeUp);
  if (decision.edgeDown != null) curRoundStats.bestEdgeDown = curRoundStats.bestEdgeDown == null ? decision.edgeDown : Math.max(curRoundStats.bestEdgeDown, decision.edgeDown);
  if (openPos[roundStart]) curRoundStats.opened = true;
  let alert = alerts[roundStart];
  if (alert && alert.status === "ACTIVE" && decision.action !== "NO_TRADE" && alert.side !== decision.action) {
    alert.status = "REVOKED";
    await logLine(SIGNALS, { type: "ALERT_REVOKED", roundStart, signalId: alert.signalId, side: alert.side, at: now, reasons: ["side_changed"], warnings });
    console.log(`[ALERT REVOKED] round ${new Date(roundStart).toISOString()} signal ${alert.signalId} (doi chieu)`);
    delete alerts[roundStart];
    alert = null;
  }
  if (decision.action !== "NO_TRADE" && !openPos[roundStart]) {
    const ask = decision.action === "UP" ? upAsk : downAsk;
    const edgeNow = decision.action === "UP" ? decision.edgeUp : decision.edgeDown;
    if (!alert) {
      alert = {
        signalId: randomUUID(), roundId: topicId || roundStart, topicId,
        side: decision.action, issuedAt: now,
        expiresAt: Math.min(roundEnd, now + 120000),
        ask, pUp, edge: edgeNow, status: "ACTIVE", mode,
      };
      alerts[roundStart] = alert;
      await logLine(SIGNALS, { type: "ALERT", roundStart, ...alert, features: feats, priceSource: und.source, warnings });
      console.log(`[ALERT ${mode}] ${alert.side} round ${new Date(roundStart).toISOString()} ask=${ask.toFixed(3)} pUp=${pUp?.toFixed(3)} edge=${edgeNow?.toFixed(3)} expires=${new Date(alert.expiresAt).toISOString()}`);
      await saveAlerts();
    } else if (alert.status === "ACTIVE" && now - alert.issuedAt >= 5000 && now <= alert.expiresAt) {
      openPos[roundStart] = {
        mode, topicId, side: decision.action, ask, feeRate, slipAllow: mode === "SIMULATED" ? 0 : SLIP_ALLOW,
        strike, endMs: roundEnd, entryTime: now, entryPriceAtSignal: S, lastUnderlying: S,
        pUp, edge: edgeNow, signalId: alert.signalId, alertIssuedAt: alert.issuedAt, expiresAt: alert.expiresAt,
      };
      alert.status = "FILLED";
      await logLine(SIGNALS, { type: "FILL", roundStart, ...openPos[roundStart], features: feats, priceSource: und.source, warnings });
      console.log(`[PAPER FILL] ${decision.action} round ${new Date(roundStart).toISOString()} ask=${ask.toFixed(3)} pUp=${pUp?.toFixed(3)} edge=${edgeNow?.toFixed(3)} (${mode})`);
      await saveState();
      await saveAlerts();
    }
  } else if (decision.action === "NO_TRADE" && alert && alert.status === "ACTIVE") {
    alert.status = now >= alert.expiresAt ? "EXPIRED" : "REVOKED";
    await logLine(SIGNALS, { type: "ALERT_" + alert.status, roundStart, signalId: alert.signalId, side: alert.side, at: now, reasons: decision.reasons, warnings });
    console.log(`[ALERT ${alert.status}] round ${new Date(roundStart).toISOString()} signal ${alert.signalId}`);
    delete alerts[roundStart];
    await saveAlerts();
  }
  // cap nhat gia cuoi cung cho cac lenh dang mo (de settle TIME khi thieu endPrice)
  for (const rs of Object.keys(openPos)) openPos[rs].lastUnderlying = S;
}

async function main() {
  console.log(`5M-DP Paper Bot: MODE=${MODE} (live se bi tu choi), API=${API_MODE ? "co khoa (paper voi gia that)" : "SIMULATED (khong co khoa)"}`);
  try {
    const saved = JSON.parse(await readFile(STATEF, "utf-8"));
    if (saved && typeof saved === "object") { openPos = saved; console.log("Khoi phuc open positions:", Object.keys(openPos)); }
  } catch (e) {}
  try {
    const savedA = JSON.parse(await readFile(ALERTS_STATE, "utf-8"));
    if (savedA && typeof savedA === "object") { alerts = savedA; console.log("Khoi phuc alerts:", Object.keys(alerts)); }
  } catch (e) {}
  console.log("Dang chay... Ctrl+C de dung.");
  const tick = async () => {
    try { await poll(); } catch (e) { console.error("poll loi:", e.message); }
  };
  await tick();
  setInterval(tick, POLL_MS);
  process.on("SIGINT", async () => { await saveState(); process.exit(0); });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main().catch(e => { console.error(e); process.exit(1); });
export { modelProbUp };
