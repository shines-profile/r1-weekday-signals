#!/usr/bin/env node
// -*- coding: utf-8 -*-
/**
 * R1 Weekday Bot — first-touch funding fade SHORT (BTC/XRP, Thu Hai-Thu Tu UTC).
 * Mac dinh PAPER (khong dung tien that, khong can API key).
 * LIVE chi chay khi dat BOT_MODE=live + BINANCE_API_KEY/SECRET + CONFIRM_LIVE=YES_I_UNDERSTAND_RISK.
 * Quy tac vao lenh giong backtest da khoa: vao tai close cua nen 1H chua moc funding,
 * SL = entry + 2*ATR14, TP = entry - 2*(SL-entry), toi da giu 120 nen.
 */
import { createHmac } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SYMBOLS, THR, HOUR, fetchKlines, fetchFunding, buildTrades, atrList } from "./engine.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const MODE = (process.env.BOT_MODE || "paper").toLowerCase();
const ENV = (process.env.BOT_ENV || "mainnet").toLowerCase();
const RISK_PCT = parseFloat(process.env.RISK_PCT || "0.01");
const LEVERAGE = parseInt(process.env.LEVERAGE || "3", 10);
const API_KEY = process.env.BINANCE_API_KEY || "";
const API_SECRET = process.env.BINANCE_API_SECRET || "";
const REST_BASE = ENV === "testnet" ? "https://testnet.binancefuture.com" : "https://fapi.binance.com";
const WS_BASE = ENV === "testnet" ? "wss://stream.binancefuture.com/stream?streams=" : "wss://fstream.binance.com/stream?streams=";
const SIGNALS_LOG = join(HERE, "bot_signals.jsonl");
const TRADES_LOG = join(HERE, "bot_trades.jsonl");
const STATE_FILE = join(HERE, "bot_state.json");

const live = MODE === "live";
if (live) {
  if (!API_KEY || !API_SECRET) { console.error("LIVE thieu BINANCE_API_KEY/SECRET. Dung lai."); process.exit(1); }
  if (process.env.CONFIRM_LIVE !== "YES_I_UNDERSTAND_RISK") {
    console.error("LIVE chua xac nhan. Dat CONFIRM_LIVE=YES_I_UNDERSTAND_RISK neu ban hieu rui ro mat tien.");
    process.exit(1);
  }
}

const data = {};        // sym -> {candles, funding}
const positions = {};   // sym -> pos (paper hoac live)
let filters = {};       // sym -> exchange info filters (live)

async function logLine(file, obj) {
  try { await appendFile(file, JSON.stringify(obj) + "\n", "utf-8"); } catch (e) {}
}
function nowStr() { return new Date().toISOString().slice(0, 19).replace("T", " "); }

// ---------------------- signed REST (chi dung khi live) ----------------------
export function signParams(params, secret) {
  const qs = new URLSearchParams(params).toString();
  return createHmac("sha256", secret).update(qs).digest("hex");
}
async function signed(method, path, params = {}) {
  params.timestamp = Date.now();
  params.recvWindow = 5000;
  const qs = new URLSearchParams(params).toString();
  const sig = createHmac("sha256", API_SECRET).update(qs).digest("hex");
  const res = await fetch(REST_BASE + path + "?" + qs + "&signature=" + sig, {
    method,
    headers: { "X-MBX-APIKEY": API_KEY },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error("Binance " + res.status + " " + JSON.stringify(body));
  return body;
}
async function publicGet(path, params = {}) {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(REST_BASE + path + "?" + qs);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error("Binance public " + res.status + " " + JSON.stringify(body));
  return body;
}

export function roundDown(value, step) {
  const ticks = Math.floor(value / step + 1e-9);
  return Number((ticks * step).toFixed(8));
}
export function computeQty(entry, sl, riskAmount, filt) {
  const dist = Math.abs(entry - sl);
  if (dist <= 0) return 0;
  const raw = riskAmount / dist;
  const qty = roundDown(raw, filt.stepSize);
  if (qty < filt.minQty || qty * entry < filt.minNotional) return 0;
  return qty;
}

async function loadFilters(sym) {
  const info = await publicGet("/fapi/v1/exchangeInfo", { symbol: sym });
  const s = info.symbols && info.symbols[0];
  const f = {};
  for (const flt of (s?.filters || [])) {
    if (flt.filterType === "LOT_SIZE") { f.stepSize = parseFloat(flt.stepSize); f.minQty = parseFloat(flt.minQty); }
    if (flt.filterType === "PRICE_FILTER") f.tickSize = parseFloat(flt.tickSize);
    if (flt.filterType === "MIN_NOTIONAL") f.minNotional = parseFloat(flt.notional);
  }
  if (f.minNotional == null) f.minNotional = 5;
  return f;
}

async function futuresBalance() {
  const acc = await signed("GET", "/fapi/v2/account");
  return parseFloat(acc.totalWalletBalance || "0");
}
async function exchangePosition(sym) {
  const rows = await signed("GET", "/fapi/v2/positionRisk", { symbol: sym });
  const r = (rows || []).find(x => parseFloat(x.positionAmt) !== 0);
  return r ? { qty: Math.abs(parseFloat(r.positionAmt)), entryPrice: parseFloat(r.entryPrice) } : null;
}
async function fetchRealizedPnl(sym, startMs, endMs) {
  const rows = await signed("GET", "/fapi/v1/income", { symbol: sym, startTime: startMs, endTime: endMs, limit: 1000 });
  let sum = 0;
  for (const r of rows || []) sum += parseFloat(r.income || "0");
  return sum;
}

// ---------------------- paper exit simulation ----------------------
function paperCheckExit(sym, candle) {
  const pos = positions[sym];
  if (!pos || pos.mode !== "paper") return;
  pos.bars += 1;
  let kind = null, exitRaw = null;
  if (candle.h >= pos.sl) { kind = "SL"; exitRaw = pos.sl; }
  else if (candle.l <= pos.tp) { kind = "TP"; exitRaw = pos.tp; }
  else if (pos.bars >= 120) { kind = "TIME"; exitRaw = candle.c; }
  if (!kind) return;
  const entry = pos.entryRaw * (1 - 0.0002);
  const risk = Math.abs(entry - pos.sl);
  const exitPx = exitRaw * (1 + 0.0002);
  const gross = (entry - exitPx) / risk;
  const fee = (entry * 0.0005 + exitPx * 0.0005) / risk;
  const net = gross - fee; // funding khi giu lenh chua tinh o paper log nay (ghi chu rieng)
  const rec = { sym, entryTime: pos.entryTime, exitTime: candle.t + HOUR, kind, netR: +net.toFixed(4), mode: "paper" };
  logLine(TRADES_LOG, rec);
  console.log(`[PAPER CLOSE] ${sym} ${kind} net ${net >= 0 ? "+" : ""}${net.toFixed(3)}R`);
  delete positions[sym];
  saveState().catch(() => {});
}

// ---------------------- live exit detection ----------------------
async function liveCheckExit(sym, candle) {
  const pos = positions[sym];
  if (!pos) return;
  if (pos.mode === "external") {
    const ex = await exchangePosition(sym).catch(() => null);
    if (!ex) { delete positions[sym]; console.log(`[INFO] ${sym}: lenh tren san da dong, bot duoc phep mo lenh moi.`); saveState().catch(() => {}); }
    return;
  }
  if (pos.mode !== "live") return;
  const ex = await exchangePosition(sym).catch(() => null);
  if (ex) return; // lenh van con mo tren san (SL/TP orders tu lam viec)
  const kind = candle.c <= pos.tp ? "TP" : (candle.h >= pos.sl ? "SL" : "CLOSED");
  const pnlUsdt = await fetchRealizedPnl(sym, pos.entryTime, Date.now()).catch(() => 0);
  const netR = pos.riskAmount > 0 ? pnlUsdt / pos.riskAmount : 0;
  const rec = { sym, entryTime: pos.entryTime, exitTime: candle.t + HOUR, kind, netR: +netR.toFixed(4), pnlUsdt, mode: "live" };
  logLine(TRADES_LOG, rec);
  console.log(`[LIVE CLOSE] ${sym} ${kind} net ${netR >= 0 ? "+" : ""}${netR.toFixed(3)}R (${pnlUsdt.toFixed(2)} USDT)`);
  delete positions[sym];
  saveState().catch(() => {});
}

async function saveState() {
  try { await writeFile(STATE_FILE, JSON.stringify(positions, null, 1), "utf-8"); } catch (e) {}
}

// ---------------------- signal ----------------------
async function fundingInCandle(sym, openT) {
  const rows = await publicGet("/fapi/v1/fundingRate", { symbol: sym, startTime: openT, endTime: openT + HOUR - 1, limit: 10 });
  return (rows || []).filter(r => +r.fundingTime >= openT && +r.fundingTime < openT + HOUR)
    .map(r => ({ t: +r.fundingTime, rate: +r.fundingRate }));
}

async function trySignal(sym, candle) {
  if (positions[sym]) return;
  const hits = await fundingInCandle(sym, candle.t).catch(() => []);
  for (const hit of hits) {
    if (hit.rate < THR) continue;
    const list = data[sym].funding;
    const idx = list.findIndex(f => f.t === hit.t);
    const prev = idx > 0 ? list[idx - 1].rate : (list.length ? list[list.length - 1].rate : null);
    if (prev === null || prev >= THR) continue; // first-touch only
    const wd = new Date(candle.t).getUTCDay();
    if (wd < 1 || wd > 3) continue; // chi Thu Hai-Thu Tu UTC
    const atrs = atrList(data[sym].candles);
    const atr = atrs[atrs.length - 1];
    if (!atr || atr <= 0) continue;
    const entry = candle.c;
    const sl = entry + 2 * atr;
    const tp = entry - 2 * (sl - entry);
    const ev = { sym, fundingTime: hit.t, fr: hit.rate, prevFr: prev, entryTime: candle.t + HOUR, entry, sl, tp, mode: MODE };
    await logLine(SIGNALS_LOG, ev);
    if (!live) {
      positions[sym] = { mode: "paper", entryRaw: entry, sl, tp, entryTime: candle.t + HOUR, bars: 0 };
      console.log(`[PAPER SIGNAL] ${sym} SHORT entry ${entry} SL ${sl.toFixed(4)} TP ${tp.toFixed(4)}`);
      saveState().catch(() => {});
      return;
    }
    // LIVE: dinh luong theo rui ro % tai khoan, dat lenh thi truong + SL/TP tren san
    try {
      const bal = await futuresBalance();
      const riskAmount = bal * RISK_PCT;
      const qty = computeQty(entry, sl, riskAmount, filters[sym]);
      if (!qty) { console.log(`[LIVE SKIP] ${sym} qty qua nho so voi min cua san (balance ${bal})`); return; }
      await signed("POST", "/fapi/v1/leverage", { symbol: sym, leverage: LEVERAGE });
      const order = await signed("POST", "/fapi/v1/order", { symbol: sym, side: "SELL", type: "MARKET", quantity: qty });
      const fill = parseFloat(order.avgPrice || entry);
      await signed("POST", "/fapi/v1/order", { symbol: sym, side: "BUY", type: "STOP_MARKET", stopPrice: sl, closePosition: "true" });
      await signed("POST", "/fapi/v1/order", { symbol: sym, side: "BUY", type: "TAKE_PROFIT_MARKET", stopPrice: tp, closePosition: "true" });
      positions[sym] = { mode: "live", entryRaw: fill, sl, tp, entryTime: candle.t + HOUR, qty, riskAmount };
      console.log(`[LIVE OPEN] ${sym} SHORT qty ${qty} @ ${fill} SL ${sl} TP ${tp}`);
      saveState().catch(() => {});
    } catch (e) {
      console.error(`[LIVE ERROR] ${sym}:`, e.message);
      // Neu da vao lenh ma dat SL/TP loi, dong lenh ngay de dam bao an toan
      try { await signed("POST", "/fapi/v1/order", { symbol: sym, side: "BUY", type: "MARKET", closePosition: "true" }); } catch (e2) {}
    }
    return;
  }
}

async function onClosedCandle(sym, candle) {
  const arr = data[sym].candles;
  const ix = arr.findIndex(c => c.t === candle.t);
  if (ix >= 0) arr[ix] = candle; else arr.push(candle);
  arr.sort((a, b) => a.t - b.t);
  if (positions[sym]) {
    if (positions[sym].mode === "paper") paperCheckExit(sym, candle);
    else await liveCheckExit(sym, candle);
  }
  await trySignal(sym, candle);
  console.log(`[${nowStr()}] ${sym} close ${candle.c} | pos: ${positions[sym] ? "OPEN" : "none"}`);
}

function connectWS() {
  const streams = SYMBOLS.map(s => s.toLowerCase() + "@kline_1h").join("/");
  const ws = new WebSocket(WS_BASE + streams);
  ws.onopen = () => console.log("WS connected:", WS_BASE);
  ws.onclose = () => { console.log("WS closed, reconnect 3s"); setTimeout(connectWS, 3000); };
  ws.onerror = () => { try { ws.close(); } catch (e) {} };
  ws.onmessage = (ev) => {
    try {
      const k = JSON.parse(ev.data)?.data?.k;
      if (!k || !k.x) return;
      const candle = { t: +k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v, tb: +k.V || 0 };
      onClosedCandle(k.s, candle).catch(e => console.error("onClosed loi:", e.message));
    } catch (e) {}
  };
}

async function main() {
  console.log(`R1 Weekday Bot khoi dong: MODE=${MODE} ENV=${ENV} RISK_PCT=${RISK_PCT} LEVERAGE=${LEVERAGE}`);
  if (!live) console.log("PAPER mode: khong dung tien that, khong can API key.");
  for (const sym of SYMBOLS) {
    // Bot chi can du lieu gan day de ra quyet dinh (ATR14 + moc funding truoc do + lenh mo toi da giu 120h).
    // 45 ngay la du an toan; 380 ngay chi can cho web hien thi lich su/thong ke, khong lam bot tot hon.
    const [candles, funding] = await Promise.all([fetchKlines(sym, 45), fetchFunding(sym, 45)]);
    data[sym] = { candles, funding };
    if (live) filters[sym] = await loadFilters(sym);
    // Khong nhan lenh lich su: paper khoi dong sach, chi ghi nhan tin hieu tu luc chay.
    // Rieng LIVE: neu san dang co lenh (do nguoi dung dat tay), chan mo lenh moi cho coin do cho toi khi lenh do dong.
    if (live) {
      try {
        const ex = await exchangePosition(sym);
        if (ex) {
          positions[sym] = { mode: "external", entryRaw: ex.entryPrice, sl: ex.entryPrice, tp: ex.entryPrice, entryTime: Date.now(), bars: 0 };
          console.log(`[WARN] ${sym} da co lenh tren san (khong do bot dat) - bot se khong mo them lenh moi cho coin nay.`);
        }
      } catch (e) { console.log("Khong kiem tra duoc lenh tren san:", sym, e.message); }
    } else {
      console.log(`Paper khoi dong sach cho ${sym}: chi ghi nhan tin hieu tu bay gio.`);
    }
    console.log("Loaded", sym, candles.length, "candles,", funding.length, "funding points");
  }
  connectWS();
  console.log("Bot dang chay... Ctrl+C de dung.");
  process.on("SIGINT", async () => { await saveState(); process.exit(0); });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main().catch(e => { console.error(e); process.exit(1); });
