#!/usr/bin/env node
// -*- coding: utf-8 -*-
/**
 * 5M-DP SIGNAL BOT — Binance Prediction BTC Up/Down 5 phut. CHI BAO LENH, khong mo lenh mo phong.
 * Nguyen tac co dinh (theo yeu cau nguoi dung):
 * - Moi phien 5 phut chi co MOT huong duy nhat, chot tai moc +60s dau phien tu phan tich tai luc do.
 * - Huong chot = lean cua mo hinh (pUp>=0.5 -> UP, nguoc lai -> DOWN). Chi BAO LENH khi edge cua
 *   dung phia lean do vuot nguong; edge phia nguoc lai thi NO TRADE (khong bao gio 1 phien 2 huong).
 * - Sau +60s khong chot lai, khong doi huong, khong mo lenh giay. Du lieu moi phien chi dung lai
 *   de danh gia dung/sai cua tin hieu da bao khi phien ket thuc.
 * - Khởi động lại giữa phiên KHÔNG chốt lại: danh sách phiên đã chốt được nạp từ paper_predictions.jsonl.
 * - Co BINANCE_API_KEY/SECRET (chi-doc): lay gia token UP/DOWN that; chua co khoa: SIMULATED
 *   (gia mo phong theo bien dong 24h, gan nhan SIMULATED ro rang).
 * LIVE dat lenh that CHUA duoc cai dat: MODE=live se tu choi chay.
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
const PREDICTIONS = join(HERE, "paper_predictions.jsonl");
const ROUND_REPORTS = join(HERE, "paper_round_reports.jsonl");
const TRADES = join(HERE, "paper_trades.jsonl");
const STATEF = join(HERE, "paper_state.json");
const ALERTS_STATE = join(HERE, "paper_alerts_state.json");
const API_MODE = Boolean(API_KEY && API_SECRET);
const TELEGRAM_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TELEGRAM_CHAT = process.env.TELEGRAM_CHAT_ID || "";

async function telegramNotify(text) {
  if (!TELEGRAM_TOKEN || !TELEGRAM_CHAT) return;
  try {
    await fetch("https://api.telegram.org/bot" + TELEGRAM_TOKEN + "/sendMessage", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: TELEGRAM_CHAT, text, disable_web_page_preview: true }),
    });
  } catch (e) { console.log("telegram loi:", e.message); }
}

if (MODE === "live") {
  console.error("LIVE chua duoc cai dat cho Prediction (can xac minh API dat lenh/vi truoc khi dung tien that). Bot tu choi chay live.");
  process.exit(3);
}

let openPos = {};          // roundStart -> tin hieu da bao (chi de cham diem khi phien ket thuc)
let alerts = {};           // (ke thua cu, khong con dung de bao lenh)
let predictionByRound = new Map(); // roundStart -> PREDICTION dau tien (chot co dinh, khong ghi de)
let curRoundStats = null;  // tong hop theo phien de bao cao cuoi moi vong 5 phut

async function loadPredictionsIndex() {
  try {
    const txt = await readFile(PREDICTIONS, "utf-8");
    for (const line of txt.split("\n")) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        if (r.type === "PREDICTION" && r.roundStart != null && !predictionByRound.has(r.roundStart)) {
          predictionByRound.set(r.roundStart, r);
        }
      } catch (e) {}
    }
  } catch (e) {}
}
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
  console.log(`[CHAM DIEM TIN HIEU] round ${new Date(roundStart).toISOString()} bao=${pos.side} ketqua=${label} pnlTokens ${pnl >= 0 ? "+" : ""}${pnl.toFixed(3)} (${pos.mode})`);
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
  // Lean cua phien LUON la huong da chot +60s (khong dung pUp cuoi phien — do la nguyen nhan 1 phien 2 huong).
  const frozen = predictionByRound.get(stats.roundStart);
  const lean = frozen?.lean ?? stats.frozenLean ?? (stats.lastPUp == null ? null : (stats.lastPUp >= 0.5 ? "UP" : "DOWN"));
  const pUpFinal = frozen?.pUp ?? stats.frozenPUp ?? stats.lastPUp;
  const rec = {
    type: "ROUND_REPORT", roundStart: stats.roundStart, roundEnd: stats.roundStart + ROUND_MS,
    strike: stats.strike, evals: stats.evals,
    bestEdgeUp: stats.bestEdgeUp, bestEdgeDown: stats.bestEdgeDown,
    lean, pUpFinal, frozen: true,
    signalSide: frozen?.signalSide ?? null,
    actionTaken: frozen?.signalSide ? "SIGNAL_" + frozen.signalSide : "NO_TRADE",
    endPriceProxy: endPrice, outcomeProxy: outcome,
    correctLean: outcome && lean ? (lean === outcome) : null,
    reportedAt: Date.now(),
  };
  await logLine(ROUND_REPORTS, rec);
  console.log(`[ROUND REPORT] ${new Date(stats.roundStart).toISOString().slice(11, 16)} lean(chot+60s)=${lean || "—"} pUp=${pUpFinal != null ? pUpFinal.toFixed(3) : "—"} action=${rec.actionTaken} outcomeProxy=${outcome || "—"} correctLean=${rec.correctLean}`);
  if (process.env.TELEGRAM_ROUND_REPORTS === "1") {
    await telegramNotify(`5M-DP ROUND ${new Date(stats.roundStart).toISOString().slice(11, 16)} lean=${lean || "—"} pUp=${pUpFinal != null ? pUpFinal.toFixed(3) : "—"} action=${rec.actionTaken} outcome=${outcome || "—"} correctLean=${rec.correctLean}`);
  }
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
  const elapsedSec = Math.round((now - roundStart) / 1000);
  // MOT huong duy nhat cho moi phien: chot tai poll dau tien tu +60s, ghi vao predictionByRound
  // (va xuong file). Khoi dong lai giua phien se nap lai tu file nen KHONG bao gio chot lan 2.
  const existingPred = predictionByRound.get(roundStart);
  if (existingPred && !curRoundStats.frozenLean) {
    curRoundStats.frozenLean = existingPred.lean;
    curRoundStats.frozenPUp = existingPred.pUp;
  }
  const isEarlyCheckpoint = elapsedSec >= 60 && !existingPred && !curRoundStats.earlyLogged;
  await logLine(EVALUATIONS, {
    ts: now, roundStart, S, strike, pUp, upAsk, downAsk,
    edgeUp: decision.edgeUp, edgeDown: decision.edgeDown,
    action: decision.action, reasons: decision.reasons, warnings, mode,
    priceSource: und.source, chainlinkPrice: und.chainlinkPrice ?? null,
    elapsedSec, checkpoint: isEarlyCheckpoint ? "EARLY_" + elapsedSec + "S" : null,
    frozenLean: curRoundStats.frozenLean ?? (!!existingPred ? existingPred.lean : null),
    features: feats,
  });
  if (isEarlyCheckpoint) {
    curRoundStats.earlyLogged = true;
    const lean = pUp >= 0.5 ? "UP" : "DOWN";
    curRoundStats.frozenLean = lean;
    curRoundStats.frozenPUp = pUp;
    // Bao lenh chi khi edge cua DUNG phia lean vuot nguong. Edge phia nguoc lai -> NO TRADE,
    // tuyet doi khong bao lenh nguoc huong du doan da chot trong cung mot phien.
    const leanEdge = lean === "UP" ? decision.edgeUp : decision.edgeDown;
    const leanAsk = lean === "UP" ? upAsk : downAsk;
    const signalSide = (decision.action === lean && leanEdge != null && leanEdge >= EDGE_THR) ? lean : null;
    const signalReason = signalSide ? null
      : (decision.action === lean ? "edge_below_threshold"
        : decision.action === "NO_TRADE" ? "edge_below_threshold" : "edge_opposite_side_not_taken");
    const rec = {
      type: "PREDICTION", roundId: topicId || roundStart, topicId, roundStart,
      issuedAt: now, elapsedSec, lean, pUp,
      strike, S, upAsk, downAsk, edgeUp: decision.edgeUp, edgeDown: decision.edgeDown,
      actionAtIssue: decision.action, signalSide, signalAsk: signalSide ? leanAsk : null,
      signalEdge: signalSide ? leanEdge : null, signalReason,
      warnings, mode, priceSource: und.source,
      chainlinkPrice: und.chainlinkPrice ?? null, features: feats, frozen: true,
    };
    predictionByRound.set(roundStart, rec);
    await logLine(PREDICTIONS, rec);
    console.log(`[PREDICTION CHOT +${elapsedSec}s] ${lean} pUp=${pUp?.toFixed(3)} signal=${signalSide || "NO_TRADE"} (${signalReason || "edge dung nguong"})`);
    if (signalSide) {
      // Ghi dung MOT dong SIGNAL cho phien (khong ALERT/FILL/REVOKED nua) + giu de cham diem cuoi phien.
      const signalId = randomUUID();
      await logLine(SIGNALS, {
        type: "SIGNAL", roundStart, signalId, side: signalSide, ask: leanAsk, edge: leanEdge,
        pUp, issuedAt: now, elapsedSec, expiresAt: roundEnd, mode, priceSource: und.source,
      });
      openPos[roundStart] = {
        mode, topicId, side: signalSide, ask: leanAsk, feeRate, slipAllow: mode === "SIMULATED" ? 0 : SLIP_ALLOW,
        strike, endMs: roundEnd, entryTime: now, entryPriceAtSignal: S, lastUnderlying: S,
        pUp, edge: leanEdge, signalId,
      };
      curRoundStats.opened = true;
      await saveState();
      console.log(`[BAO LENH] ${signalSide} ask=${leanAsk?.toFixed(3)} edge=${leanEdge?.toFixed(3)} pUp=${pUp?.toFixed(3)} (${mode})`);
    }
    await telegramNotify(signalSide
      ? `5M-DP BAO LENH ${signalSide} | mua luc chot ${leanAsk?.toFixed(3)} | P(UP) ${pUp?.toFixed(3)} | edge ${leanEdge?.toFixed(3)} | round ${new Date(roundStart).toISOString().slice(11, 16)}`
      : `5M-DP DU DOAN ${lean} P(UP)=${pUp?.toFixed(3)} NO TRADE | round ${new Date(roundStart).toISOString().slice(11, 16)}`);
  }

  curRoundStats.evals += 1;
  curRoundStats.lastPUp = pUp;
  curRoundStats.strike = strike;
  if (decision.edgeUp != null) curRoundStats.bestEdgeUp = curRoundStats.bestEdgeUp == null ? decision.edgeUp : Math.max(curRoundStats.bestEdgeUp, decision.edgeUp);
  if (decision.edgeDown != null) curRoundStats.bestEdgeDown = curRoundStats.bestEdgeDown == null ? decision.edgeDown : Math.max(curRoundStats.bestEdgeDown, decision.edgeDown);
  if (openPos[roundStart]) curRoundStats.opened = true;
  // KHONG con vong doi ALERT->FILL/REVOKED: do chinh la co che tao ra nhieu huong trong mot phien.
  // Sau moc chot +60s, bot chi ghi evaluation noi bo (khong hien thi nhu tin hieu, khong doi huong).
  // cap nhat gia cuoi cung cho cac lenh dang mo (de settle TIME khi thieu endPrice)
  for (const rs of Object.keys(openPos)) openPos[rs].lastUnderlying = S;
}

async function main() {
  console.log(`5M-DP Signal Bot (chi bao lenh, khong mo lenh mo phong): MODE=${MODE} (live se bi tu choi), API=${API_MODE ? "co khoa (gia that)" : "SIMULATED (khong co khoa)"}`);
  // Nap cac phien DA CHOT tu file truoc: khoi dong lai giua phien khong duoc chot lai phien do.
  await loadPredictionsIndex();
  console.log("Phien da chot (tu file, se khong chot lai):", predictionByRound.size);
  try {
    const saved = JSON.parse(await readFile(STATEF, "utf-8"));
    if (saved && typeof saved === "object") { openPos = saved; console.log("Khoi phuc tin hieu dang cho cham diem:", Object.keys(openPos)); }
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
