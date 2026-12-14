#!/usr/bin/env node
// -*- coding: utf-8 -*-
/**
 * 5M-DP DP1 collector: thu thap snapshot thi truong Binance Prediction BTC 5 phut.
 * Bao mat: chi dung khoa chi-doc dat trong bien moi truong cua may nay;
 * khong bao gio dua key/secret vao chat, git hay log. Collector khong in khoa ra man hinh.
 * Can API key chi-doc dat trong bien moi truong local (khong dua vao chat/git):
 *   BINANCE_API_KEY=... BINANCE_API_SECRET=... node collector.mjs
 * Ghi prediction_snapshots.jsonl: gia token UP/DOWN thoi gian thuc, priceFeedProvider,
 * startPrice, phi, va xac suat mo hinh P(UP) theo bien dong thuc te con lai cua vong.
 * Day la thu thap du lieu forward (DP7) + phan tich gia (DP5); khong dat lenh that.
 */
import { createHmac } from "node:crypto";
import { computeFeatures, modelProbUp } from "./model.mjs";
export { modelProbUp };
import { appendFile, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, "prediction_snapshots.jsonl");
const API_KEY = process.env.BINANCE_API_KEY || "";
const API_SECRET = process.env.BINANCE_API_SECRET || "";
const POLL_MS = parseInt(process.env.POLL_MS || "5000", 10);
const RUN_MINUTES = parseFloat(process.env.COLLECT_MINUTES || "65");
const SLIP_ALLOW = parseFloat(process.env.SLIP_ALLOW || "0.01");
const BASE = "https://api.binance.com";
const BSC_RPC = process.env.BSC_RPC || "https://bsc-rpc.publicnode.com";
const CHAINLINK_FEED = process.env.CHAINLINK_BSC_FEED || "0x264990fbd0A4796A3E3d8E37C4d5F87a3aCa5Ebf";
const RESOLUTIONS = join(HERE, "prediction_resolutions.jsonl");
const GAPS = join(HERE, "prediction_gaps.jsonl");
const seenTopics = new Map();
const resolvedRecorded = new Set();

async function ethCall(dataHex) {
  const res = await fetch(BSC_RPC, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: CHAINLINK_FEED, data: dataHex }, "latest"] }),
  });
  const body = await res.json();
  if (!body.result) throw new Error("eth_call loi: " + JSON.stringify(body).slice(0, 200));
  return body.result;
}

let lastChainlinkRound = null;

export async function fetchChainlinkBtc() {
  // latestRoundData() selector 0xfeaf968c; decimals() selector 0x313ce567.
  // Chi dung de doi chieu/du bao hien tai - KHONG thay the gia quyet toan chinh thuc cua hop dong.
  const raw = await ethCall("0xfeaf968c");
  const hex = raw.slice(2);
  const word = (i) => hex.slice(i * 64, i * 64 + 64);
  const u = (i) => BigInt("0x" + word(i));
  let answer = u(1);
  if (answer >= (1n << 255n)) answer -= (1n << 256n);
  let decimals = 8;
  try { decimals = Number(BigInt(await ethCall("0x313ce567"))); } catch (e) {}
  const updatedAtMs = Number(u(3)) * 1000;
  const out = {
    price: Number(answer) / 10 ** decimals,
    answerRaw: answer.toString(),
    roundId: u(0).toString(),
    startedAtMs: Number(u(2)) * 1000,
    updatedAtMs,
    answeredInRound: u(4).toString(),
    decimals,
    ageMs: Date.now() - updatedAtMs,
    source: "CHAINLINK_BSC_ONCHAIN",
    continuityOk: true,
  };
  if (lastChainlinkRound) {
    if (u(0) < lastChainlinkRound.roundIdBig || updatedAtMs < lastChainlinkRound.updatedAtMs) out.continuityOk = false;
  }
  lastChainlinkRound = { roundIdBig: u(0), updatedAtMs };
  return out;
}

async function fetchSpotPrice() {
  const r = await (await fetch("https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT")).json();
  const p = parseFloat(r.price);
  if (!isFinite(p)) throw new Error("spot price loi");
  return { price: p, updatedAtMs: Date.now(), source: "BINANCE_SPOT_PROXY" };
}

async function currentUnderlying() {
  try { return await fetchChainlinkBtc(); } catch (e) {}
  try { return await fetchSpotPrice(); } catch (e) {}
  const fp = await futuresMarkPrice();
  return fp ? { price: fp, updatedAtMs: Date.now(), source: "FUTURES_MARK_PROXY" } : { price: null, source: null, updatedAtMs: null };
}

function assessSnapshotQuality(rec) {
  const reasons = [];
  if (!rec.priceFeedProvider) reasons.push("missing_provider");
  if (!rec.priceSource) reasons.push("missing_price_source");
  if (rec.priceSource === "CHAINLINK_BSC_ONCHAIN") {
    if (!rec.chainlink || rec.chainlink.continuityOk === false) reasons.push("chainlink_round_discontinuity");
    if (rec.chainlink && rec.chainlink.ageMs > 120000) reasons.push("chainlink_stale_gt120s");
    if (rec.chainlink && rec.chainlink.ageMs < -60000) reasons.push("chainlink_timestamp_future");
  }
  if (rec.upPrice == null || rec.downPrice == null) reasons.push("missing_token_prices");
  if (rec.upAsk == null || rec.downAsk == null) reasons.push("missing_best_ask");
  if (!rec.features) reasons.push("missing_features");
  if (rec.featureAsOf != null && rec.ts != null && rec.featureAsOf > rec.ts + 1000) reasons.push("feature_after_decision");
  if (rec.startPrice == null) reasons.push("missing_start_price");
  if (reasons.some(r => r.includes("discontinuity") || r.includes("missing_provider") || r.includes("future") || r.includes("after_decision"))) {
    return { quality: "INVALID", reasons };
  }
  if (reasons.length) return { quality: "INCOMPLETE", reasons };
  return { quality: "VERIFIED", reasons };
}

// modelProbUp duoc import tu model.mjs (M5) va re-export o doan import phia tren.

async function signedGet(path, params = {}) {
  params.timestamp = Date.now();
  const qs = new URLSearchParams(params).toString();
  const sig = createHmac("sha256", API_SECRET).update(qs).digest("hex");
  const res = await fetch(BASE + path + "?" + qs + "&signature=" + sig, {
    headers: { "X-MBX-APIKEY": API_KEY },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error("Binance " + res.status + " " + JSON.stringify(body).slice(0, 300));
  return body;
}

let sigma1mCache = { at: 0, value: null };
async function sigma1m() {
  if (sigma1mCache.value && Date.now() - sigma1mCache.at < 60000) return sigma1mCache.value;
  let rows = null;
  try {
    rows = await (await fetch(
      "https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=120")).json();
  } catch (e) {}
  if (!Array.isArray(rows) || rows.length < 30) {
    rows = await (await fetch(
      "https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1m&limit=120")).json();
  }
  if (!Array.isArray(rows) || rows.length < 30) return null;
  const closes = rows.map(r => +r[4]);
  const rets = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  sigma1mCache = { at: Date.now(), value: sd };
  return sd;
}

async function futuresMarkPrice() {
  try {
    const r = await (await fetch("https://fapi.binance.com/fapi/v1/premiumIndex?symbol=BTCUSDT")).json();
    return parseFloat(r.markPrice);
  } catch (e) { return null; }
}

function normalizeOutcomes(outcomes) {
  if (!Array.isArray(outcomes)) return [];
  const num = (v) => { const x = parseFloat(v); return isFinite(x) ? x : null; };
  return outcomes.map(o => {
    const name = String(o.name || o.outcome || o.label || "").toUpperCase();
    const side = (name.includes("UP") || name.includes("YES") || name.includes("HIGH")) ? "UP"
      : ((name.includes("DOWN") || name.includes("NO") || name.includes("LOW")) ? "DOWN" : null);
    let bid = num(o.bestBid ?? o.bidPrice ?? o.bid);
    let ask = num(o.bestAsk ?? o.askPrice ?? o.ask);
    let depth = null;
    const lvlPrice = (x) => num(Array.isArray(x) ? x[0] : (x.price ?? x[0]));
    const lvlSize = (x) => num(Array.isArray(x) ? x[1] : (x.size ?? x.quantity ?? x[1])) || 0;
    if (Array.isArray(o.bids) && o.bids.length) {
      bid = Math.max(...o.bids.map(lvlPrice).filter(v => v != null));
      depth = o.bids.reduce((a, x) => a + lvlSize(x), 0);
    }
    if (Array.isArray(o.asks) && o.asks.length) {
      ask = Math.min(...o.asks.map(lvlPrice).filter(v => v != null));
      depth = (depth || 0) + o.asks.reduce((a, x) => a + lvlSize(x), 0);
    }
    return {
      side, name,
      marketId: o.marketId ?? o.id ?? null,
      tokenId: o.tokenId ?? null,
      price: num(o.price ?? o.chance ?? o.value),
      bid, ask, depth,
    };
  }).filter(x => x.side);
}

async function fetchOrderBook(vendor, marketId, tokenId) {
  if (!vendor || marketId == null || tokenId == null) return null;
  const resp = await signedGet("/sapi/v1/w3w/wallet/prediction/order-book", { vendor, marketId, tokenId });
  const book = resp?.data || resp || {};
  const bids = Array.isArray(book.bids) ? book.bids : [];
  const asks = Array.isArray(book.asks) ? book.asks : [];
  const lvlP = (x) => { const v = parseFloat(Array.isArray(x) ? x[0] : x.price); return isFinite(v) ? v : null; };
  const lvlS = (x) => { const v = parseFloat(Array.isArray(x) ? x[1] : (x.size ?? x.quantity)); return isFinite(v) ? v : 0; };
  const bidVals = bids.map(lvlP).filter(v => v != null);
  const askVals = asks.map(lvlP).filter(v => v != null);
  return {
    bestBid: bidVals.length ? Math.max(...bidVals) : null,
    bestAsk: askVals.length ? Math.min(...askVals) : null,
    depth: bids.reduce((a, x) => a + lvlS(x), 0) + asks.reduce((a, x) => a + lvlS(x), 0),
    levels: bids.length + asks.length,
  };
}

function pickOutcomePrice(outcomes, keys) {
  if (!Array.isArray(outcomes)) return null;
  for (const o of outcomes) {
    const name = String(o.name || o.outcome || o.label || "").toUpperCase();
    if (keys.some(k => name.includes(k))) {
      const p = parseFloat(o.price ?? o.chance ?? o.value);
      return isFinite(p) ? p : null;
    }
  }
  return null;
}

let featureCache = { at: 0, value: null };
async function fetchFeaturesCached() {
  if (featureCache.value && Date.now() - featureCache.at < 60000) return featureCache.value;
  const mapRows = (rows) => Array.isArray(rows) ? rows.map(r => ({ t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5], tb: +(r[9] || 0) })) : [];
  let spot = [], fut = [];
  try { spot = mapRows(await (await fetch("https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=300")).json()); } catch (e) {}
  try { fut = mapRows(await (await fetch("https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1m&limit=300")).json()); } catch (e) {}
  const feats = computeFeatures({ spotCandles: spot, futuresCandles: fut, nowMs: Date.now() });
  featureCache = { at: Date.now(), value: feats };
  return feats;
}

async function pollOnce() {
  const listResp = await signedGet("/sapi/v1/w3w/wallet/prediction/market/list", { limit: 100, offset: 0 });
  const topics = listResp?.data?.marketTopics || listResp?.marketTopics || listResp?.data || [];
  if (!Array.isArray(topics)) return 0;
  let written = 0;
  const spotInfo = await fetchSpotPrice().catch(() => null);
  const chainInfo = await fetchChainlinkBtc().catch(() => null);
  const s1 = await sigma1m();
  const feats = await fetchFeaturesCached();
  for (const topic of topics) {
    const title = String(topic.title || topic.question || "");
    const symbol = String(topic.symbol || "");
    if (!/BTC/i.test(symbol + " " + title)) continue;
    const topicId = topic.marketTopicId;
    let detail = topic;
    if (topicId) {
      try { detail = await signedGet("/sapi/v1/w3w/wallet/prediction/market/detail", { marketTopicId: topicId }); } catch (e) {}
    }
    const d = detail?.data || detail || {};
    const vd = d.variantData || topic.variantData || {};
    const outcomes = d.markets || d.outcomes || topic.markets || topic.outcomes || [];
    const norm = normalizeOutcomes(outcomes);
    const upO = norm.find(x => x.side === "UP") || null;
    const downO = norm.find(x => x.side === "DOWN") || null;
    const vendor = topic.vendor || d.vendor || null;
    let upBook = null, downBook = null;
    if (upO) { try { upBook = await fetchOrderBook(vendor, upO.marketId, upO.tokenId); } catch (e) {} }
    if (downO) { try { downBook = await fetchOrderBook(vendor, downO.marketId, downO.tokenId); } catch (e) {} }
    const upPrice = upO ? upO.price : null;
    const downPrice = downO ? downO.price : null;
    const upAsk = (upBook && upBook.bestAsk != null) ? upBook.bestAsk : (upO ? upO.ask : null);
    const downAsk = (downBook && downBook.bestAsk != null) ? downBook.bestAsk : (downO ? downO.ask : null);
    const upBid = (upBook && upBook.bestBid != null) ? upBook.bestBid : (upO ? upO.bid : null);
    const downBid = (downBook && downBook.bestBid != null) ? downBook.bestBid : (downO ? downO.bid : null);
    const K = parseFloat(vd.startPrice);
    const endMs = +((vd.endDate || d.endDate || topic.endDate) || 0);
    const feeRate = (topic.feeRateBps ?? d.feeRateBps ?? 200) / 10000;
    const tauSec = endMs > Date.now() ? (endMs - Date.now()) / 1000 : null;
    // Gia cho mo hinh theo dung nguon quyet toan cua hop dong: CHAINLINK -> Chainlink, BINANCE -> Spot.
    const provider = vd.priceFeedProvider || null;
    const S = provider === "BINANCE" ? (spotInfo?.price ?? chainInfo?.price)
      : (chainInfo?.price ?? spotInfo?.price);
    const SSource = provider === "BINANCE" ? "BINANCE_SPOT" : (chainInfo ? "CHAINLINK_BSC_ONCHAIN" : "BINANCE_SPOT_PROXY");
    let pUp = null;
    if (S && K && tauSec && s1) {
      const sigmaTau = s1 * Math.sqrt(Math.max(tauSec, 1) / 60);
      pUp = modelProbUp(S, K, sigmaTau);
    }
    const rec = {
      ts: Date.now(), topicId, title, symbol,
      priceFeedProvider: vd.priceFeedProvider || null,
      priceFeedSymbol: vd.priceFeedSymbol || null,
      startPrice: isFinite(K) ? K : null,
      endPrice: vd.endPrice != null ? parseFloat(vd.endPrice) : null,
      feeRateBps: topic.feeRateBps ?? d.feeRateBps ?? null,
      upPrice, downPrice, upAsk, downAsk, upBid, downBid,
      upSpread: (upAsk != null && upBid != null) ? +(upAsk - upBid).toFixed(6) : null,
      downSpread: (downAsk != null && downBid != null) ? +(downAsk - downBid).toFixed(6) : null,
      upDepth: upBook ? upBook.depth : (upO ? upO.depth : null),
      downDepth: downBook ? downBook.depth : (downO ? downO.depth : null),
      upMarketId: upO ? upO.marketId : null, downMarketId: downO ? downO.marketId : null,
      upTokenId: upO ? upO.tokenId : null, downTokenId: downO ? downO.tokenId : null,
      vendor, slippageBps: topic.slippageBps ?? d.slippageBps ?? null,
      underlyingPrice: S, priceSource: SSource,
      spotPrice: spotInfo?.price ?? null,
      chainlinkPrice: chainInfo?.price ?? null,
      chainlinkUpdatedAt: chainInfo?.updatedAtMs ?? null,
      features: feats,
      featureAsOf: (feats && feats.asOf) || chainInfo?.updatedAtMs || Date.now(),
      chainlink: chainInfo ? {
        roundId: chainInfo.roundId, answerRaw: chainInfo.answerRaw, startedAtMs: chainInfo.startedAtMs,
        updatedAtMs: chainInfo.updatedAtMs, answeredInRound: chainInfo.answeredInRound,
        decimals: chainInfo.decimals, ageMs: chainInfo.ageMs, continuityOk: chainInfo.continuityOk,
      } : null,
      tauSec, sigma1m: s1, modelProbUp: pUp,
      edgeUp: pUp != null && upAsk != null ? +(pUp - upAsk - feeRate - SLIP_ALLOW).toFixed(4) : null,
      edgeDown: pUp != null && downAsk != null ? +((1 - pUp) - downAsk - feeRate - SLIP_ALLOW).toFixed(4) : null,
      rawKeys: Object.keys(d).slice(0, 30), rawDetail: d,
    };
    const q = assessSnapshotQuality(rec);
    rec.dataQuality = q.quality; rec.qualityReasons = q.reasons;
    await appendFile(OUT, JSON.stringify(rec) + "\n", "utf-8");
    written += 1;
    if (topicId) seenTopics.set(topicId, { endMs, startPrice: isFinite(K) ? K : null, provider: vd.priceFeedProvider || null });
  }
  // Ghi quyet toan cho cac vong vua ket thuc: chi dung startPrice/endPrice cua chinh hop dong.
  // Nhãn theo dau (UP/DOWN/TIE) - chua khang dinh luat hoa cho toi khi doi chieu tai lieu chinh thuc.
  const now = Date.now();
  for (const [tid, info] of seenTopics) {
    if (resolvedRecorded.has(tid) || !info.endMs || info.endMs > now) continue;
    try {
      const det = await signedGet("/sapi/v1/w3w/wallet/prediction/market/detail", { marketTopicId: tid });
      const dd = det?.data || det || {};
      const vd2 = dd.variantData || {};
      const sp = parseFloat(vd2.startPrice ?? info.startPrice);
      const ep = parseFloat(vd2.endPrice);
      if (!isFinite(sp) || !isFinite(ep)) continue;
      const outcomeBySign = ep > sp ? "UP" : (ep < sp ? "DOWN" : "TIE");
      const provider = vd2.priceFeedProvider || info.provider || null;
      const rec = {
        topicId: tid, provider,
        priceFeedSymbol: vd2.priceFeedSymbol || null,
        startPrice: sp, endPrice: ep,
        label: outcomeBySign === "TIE" ? null : outcomeBySign,
        outcomeBySign,
        settlementSource: "CONTRACT_API",
        dataQuality: !provider ? "INVALID" : (outcomeBySign === "TIE" ? "INCOMPLETE" : "VERIFIED"),
        tieRuleVerified: false, recordedAt: now,
      };
      await appendFile(RESOLUTIONS, JSON.stringify(rec) + "\n", "utf-8");
      resolvedRecorded.add(tid);
      console.log("RESOLVED", tid, rec.outcomeBySign, sp, "->", ep, "provider", rec.provider);
    } catch (e) {}
  }
  return written;
}

async function main() {
  if (!API_KEY || !API_SECRET) {
    console.error("Thieu BINANCE_API_KEY/SECRET trong bien moi truong. Collector can khoa chi-doc dat tren may nay (khong dua vao chat). Dung lai.");
    process.exit(2);
  }
  try {
    const txt = await readFile(RESOLUTIONS, "utf-8");
    for (const line of txt.split("\n")) { try { resolvedRecorded.add(JSON.parse(line).topicId); } catch (e) {} }
  } catch (e) {}
  const deadline = Date.now() + RUN_MINUTES * 60000;
  console.log(`5M-DP collector chay ${RUN_MINUTES} phut, poll moi ${POLL_MS}ms -> ${OUT}`);
  let lastPollAt = 0;
  while (Date.now() < deadline) {
    const started = Date.now();
    if (lastPollAt && started - lastPollAt > POLL_MS * 3) {
      await appendFile(GAPS, JSON.stringify({ type: "poll_gap", at: started, gapMs: started - lastPollAt }) + "\n", "utf-8").catch(() => {});
    }
    lastPollAt = started;
    try {
      const n = await pollOnce();
      console.log(new Date().toISOString(), "topics BTC ghi:", n);
    } catch (e) {
      console.error("poll loi:", e.message);
      await appendFile(GAPS, JSON.stringify({ type: "api_error", at: Date.now(), error: String(e.message).slice(0, 300) }) + "\n", "utf-8").catch(() => {});
    }
    await new Promise(r => setTimeout(r, POLL_MS));
  }
  console.log("Hoan tat thu thap.");
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main().catch(e => { console.error(e); process.exit(1); });
