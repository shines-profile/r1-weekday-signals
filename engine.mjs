// Engine R1 Weekday (chay nen boi GitHub Actions moi gio).
// Logic giong het ban khoa: first-touch funding SHORT, chi Thu Hai-Thu Tu UTC,
// entry tai close cua nen 1H chua moc funding, SL 2xATR14, TP 2R.
import { inflateRawSync } from "node:zlib";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const THR = 0.0001, SLIP = 0.0002, FEE = 0.0005, SL_MULT = 2.0, TP_R = 2.0, MAX_HOLD = 120;
export const HOUR = 3600000;
export const SYMBOLS = ["BTCUSDT", "XRPUSDT"];

// ---------- Binance Vision fallback (khi REST bi chan theo dia ly, vd GitHub runner My) ----------
const VISION_CACHE = process.env.VISION_CACHE_DIR || join(tmpdir(), "r1vision");

function unzipFirstText(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) { if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; } }
  if (eocd < 0) throw new Error("zip: khong thay EOCD");
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const sig = buf.readUInt32LE(cdOffset);
  if (sig !== 0x02014b50) throw new Error("zip: sai central directory");
  const method = buf.readUInt16LE(cdOffset + 10);
  const compSize = buf.readUInt32LE(cdOffset + 20);
  const nameLen = buf.readUInt16LE(cdOffset + 28);
  const extraLen = buf.readUInt16LE(cdOffset + 30);
  const commentLen = buf.readUInt16LE(cdOffset + 32);
  const localOffset = buf.readUInt32LE(cdOffset + 42);
  void nameLen; void extraLen; void commentLen;
  const lName = buf.readUInt16LE(localOffset + 26);
  const lExtra = buf.readUInt16LE(localOffset + 28);
  const dataStart = localOffset + 30 + lName + lExtra;
  const comp = buf.subarray(dataStart, dataStart + compSize);
  return (method === 8 ? inflateRawSync(comp) : comp).toString("utf-8");
}

async function fetchVisionText(url, cacheName) {
  mkdirSync(VISION_CACHE, { recursive: true });
  const file = join(VISION_CACHE, cacheName);
  let buf;
  if (existsSync(file)) {
    buf = readFileSync(file);
  } else {
    const res = await fetch(url);
    if (!res.ok) throw new Error("Vision HTTP " + res.status + " " + url);
    buf = Buffer.from(await res.arrayBuffer());
    writeFileSync(file, buf);
  }
  return unzipFirstText(buf);
}

function monthList(startMs, endMs) {
  const out = [];
  const d = new Date(startMs);
  let cur = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  while (cur <= endMs) {
    out.push(cur);
    const nd = new Date(cur);
    cur = Date.UTC(nd.getUTCFullYear(), nd.getUTCMonth() + 1, 1);
  }
  return out;
}

async function visionKlines(sym, startMs, endMs) {
  const map = new Map();
  const now = Date.now();
  const addText = (text) => {
    for (const line of text.split("\n")) {
      const p = line.split(",");
      if (!/^\d+$/.test(p[0] || "")) continue;
      const t = +p[0];
      if (t < startMs || t > endMs || t + HOUR > now) continue;
      map.set(t, { t, o: +p[1], h: +p[2], l: +p[3], c: +p[4], v: +p[5], tb: +(p[9] || 0) });
    }
  };
  for (const mStart of monthList(startMs, endMs)) {
    const md = new Date(mStart);
    const ym = md.getUTCFullYear() + "-" + String(md.getUTCMonth() + 1).padStart(2, "0");
    try {
      addText(await fetchVisionText(
        "https://data.binance.vision/data/futures/um/monthly/klines/" + sym + "/1h/" + sym + "-1h-" + ym + ".zip",
        sym + "-1h-" + ym + ".zip"));
      continue;
    } catch (e) { /* thu daily ben duoi */ }
    const daysInMonth = new Date(Date.UTC(md.getUTCFullYear(), md.getUTCMonth() + 1, 0)).getUTCDate();
    for (let day = 1; day <= daysInMonth; day++) {
      const dd = new Date(Date.UTC(md.getUTCFullYear(), md.getUTCMonth(), day));
      if (dd.getTime() > endMs) break;
      const ds = dd.toISOString().slice(0, 10);
      try {
        addText(await fetchVisionText(
          "https://data.binance.vision/data/futures/um/daily/klines/" + sym + "/1h/" + sym + "-1h-" + ds + ".zip",
          sym + "-1h-" + ds + ".zip"));
      } catch (e) {}
    }
  }
  return [...map.values()].sort((a, b) => a.t - b.t);
}

async function visionFunding(sym, startMs, endMs) {
  const map = new Map();
  for (const mStart of monthList(startMs, endMs)) {
    const md = new Date(mStart);
    const ym = md.getUTCFullYear() + "-" + String(md.getUTCMonth() + 1).padStart(2, "0");
    try {
      const text = await fetchVisionText(
        "https://data.binance.vision/data/futures/um/monthly/fundingRate/" + sym + "/" + sym + "-fundingRate-" + ym + ".zip",
        sym + "-fundingRate-" + ym + ".zip");
      for (const line of text.split("\n")) {
        const p = line.split(",");
        if (!/^\d+$/.test(p[0] || "")) continue;
        const t = +p[0];
        if (t >= startMs && t <= endMs) map.set(t, +p[2]);
      }
    } catch (e) {}
  }
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([t, rate]) => ({ t, rate }));
}

export async function fetchKlines(sym, days = 380) {
  const end = Date.now(), start = end - days * 86400000;
  if (process.env.BINANCE_VISION_ONLY) return visionKlines(sym, start, end);
  const byT = new Map();
  let cur = start;
  while (cur < end) {
    const url = "https://fapi.binance.com/fapi/v1/klines?symbol=" + sym + "&interval=1h&startTime=" + cur + "&endTime=" + end + "&limit=1500";
    const rows = await (await fetch(url)).json();
    if (!Array.isArray(rows) || rows.length === 0) break;
    const now = Date.now();
    for (const r of rows) {
      const t = +r[0];
      if (t + HOUR <= now) byT.set(t, { t, o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] });
    }
    cur = +rows[rows.length - 1][0] + HOUR;
    if (rows.length < 1500) break;
  }
  if (byT.size < 1000) {
    // REST bi chan theo dia ly (vd runner GitHub My tra 451): fallback kho luu tru Vision
    const vis = await visionKlines(sym, start, end);
    for (const c of vis) byT.set(c.t, c);
    if (byT.size < 1000) throw new Error("fetchKlines ca REST lan Vision deu khong du du lieu cho " + sym);
  }
  return [...byT.values()].sort((a, b) => a.t - b.t);
}

export async function fetchFunding(sym, days = 380) {
  const end = Date.now();
  const startMs = end - days * 86400000;
  if (process.env.BINANCE_VISION_ONLY) return visionFunding(sym, startMs, end);
  let cur = startMs;
  const seen = new Map();
  for (let k = 0; k < 20; k++) {
    const url = "https://fapi.binance.com/fapi/v1/fundingRate?symbol=" + sym + "&startTime=" + cur + "&endTime=" + end + "&limit=1000";
    const rows = await (await fetch(url)).json();
    if (!Array.isArray(rows) || rows.length === 0) break;
    for (const r of rows) seen.set(+r.fundingTime, +r.fundingRate);
    const nxt = Math.max(...seen.keys()) + 1;
    if (nxt <= cur || rows.length < 1000) break;
    cur = nxt;
  }
  if (seen.size < 100) {
    const vis = await visionFunding(sym, startMs, end);
    for (const v of vis) if (!seen.has(v.t)) seen.set(v.t, v.rate);
    if (seen.size < 100) throw new Error("fetchFunding ca REST lan Vision deu khong du du lieu cho " + sym);
  }
  return [...seen.entries()].sort((a, b) => a[0] - b[0]).map(([t, rate]) => ({ t, rate }));
}

export async function fetchPremium(sym) {
  try {
    const r = await (await fetch("https://fapi.binance.com/fapi/v1/premiumIndex?symbol=" + sym)).json();
    return { lastFundingRate: parseFloat(r.lastFundingRate), nextFundingTime: +r.nextFundingTime };
  } catch (e) { return {}; }
}

export function atrList(candles) {
  const out = []; const trs = []; let prev = null;
  for (const c of candles) {
    const tr = prev === null ? c.h - c.l : Math.max(c.h - c.l, Math.abs(c.h - prev), Math.abs(c.l - prev));
    trs.push(tr);
    const w = trs.slice(-14);
    out.push(w.reduce((a, b) => a + b, 0) / w.length);
    prev = c.c;
  }
  return out;
}

export function buildTrades(sym, candles, funding, startMs = 0) {
  const atrs = atrList(candles);
  const idxOf = new Map(candles.map((c, i) => [c.t, i]));
  const trades = [];
  let busyUntil = -1;
  for (let j = 0; j < funding.length; j++) {
    const f = funding[j];
    if (f.rate < THR) continue;
    const prevRate = j > 0 ? funding[j - 1].rate : 0;
    if (prevRate >= THR) continue;
    const openT = Math.floor(f.t / HOUR) * HOUR;
    const i = idxOf.get(openT);
    if (i === undefined) continue;
    const wd = new Date(openT).getUTCDay();
    if (wd < 1 || wd > 3) continue;
    const cd = candles[i];
    const entryMoment = cd.t + HOUR;
    if (entryMoment < startMs) continue; // chi tinh lenh do he thong thuc su tao ra sau thoi diem khoi dong
    if (entryMoment <= busyUntil) continue;
    const atr = atrs[i];
    if (!atr || atr <= 0) continue;
    const sl = cd.c + SL_MULT * atr;
    const tp = cd.c - TP_R * (sl - cd.c);
    const entry = cd.c * (1 - SLIP);
    const risk = Math.abs(entry - sl) || 1e-9;
    let ep = cd.c, kind = "TIME", et = cd.t + HOUR, hit = false;
    for (let k = i + 1; k < candles.length && k - i <= MAX_HOLD; k++) {
      const c2 = candles[k];
      if (c2.h >= sl) { ep = sl; kind = "SL"; et = c2.t + HOUR; hit = true; break; }
      if (c2.l <= tp) { ep = tp; kind = "TP"; et = c2.t + HOUR; hit = true; break; }
      ep = c2.c; et = c2.t + HOUR;
    }
    if (!hit && (candles.length - 1 - i) < MAX_HOLD) kind = "OPEN";
    const exitPx = ep * (1 + SLIP);
    const gross = (entry - exitPx) / risk;
    const fee = (entry * FEE + exitPx * FEE) / risk;
    let fundSum = 0;
    for (const g of funding) { if (g.t > entryMoment && g.t <= et) fundSum += g.rate; }
    const fundR = fundSum * cd.c / risk;
    busyUntil = et;
    trades.push({ sym, entryTime: entryMoment, exitTime: et, fundingTime: f.t, fr: f.rate,
                  entry: cd.c, sl, tp, exitPrice: ep, kind,
                  gross: +gross.toFixed(4), fee: +fee.toFixed(4), fundingR: +fundR.toFixed(4),
                  net: +(gross - fee + fundR).toFixed(4) });
  }
  return trades;
}

export function buildStateFromData(dataBySym, liveStartMs = 0) {
  const coins = [];
  const allTrades = [];
  for (const sym of SYMBOLS) {
    const { candles, funding, premium = {} } = dataBySym[sym];
    const trades = buildTrades(sym, candles, funding, liveStartMs);
    const closed = trades.filter(t => t.kind !== "OPEN");
    const open = trades.find(t => t.kind === "OPEN") || null;
    const lastFunding = funding.length ? funding[funding.length - 1] : null;
    coins.push({
      symbol: sym,
      price: candles.length ? candles[candles.length - 1].c : null,
      openTrade: open,
      lastTrade: closed.length ? closed[closed.length - 1] : null,
      lastFundingRate: lastFunding ? lastFunding.rate : (premium.lastFundingRate ?? null),
      lastFundingTime: lastFunding ? lastFunding.t : null,
      nextFundingTime: premium.nextFundingTime || (lastFunding ? lastFunding.t + 8 * HOUR : null),
    });
    allTrades.push(...trades);
  }
  const closedAll = allTrades.filter(t => t.kind !== "OPEN").sort((a, b) => a.exitTime - b.exitTime);
  const nets = closedAll.map(t => t.net);
  const wins = nets.filter(x => x > 0);
  const gp = wins.reduce((a, b) => a + b, 0), gl = -nets.filter(x => x < 0).reduce((a, b) => a + b, 0);
  let eq = 0, peak = 0, dd = 0;
  for (const x of nets) { eq += x; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); }
  return {
    generatedAt: Date.now(),
    liveStart: liveStartMs,
    strategy: "R1 Weekday first-touch funding fade SHORT (Mon-Wed UTC), SL2ATR TP2R",
    stats: {
      closed: closedAll.length,
      winRate: closedAll.length ? +(wins.length / closedAll.length * 100).toFixed(1) : 0,
      netR: +nets.reduce((a, b) => a + b, 0).toFixed(2),
      pf: gl > 0 ? +(gp / gl).toFixed(2) : null,
      avgR: closedAll.length ? +(nets.reduce((a, b) => a + b, 0) / closedAll.length).toFixed(3) : 0,
      maxDDR: +dd.toFixed(1),
    },
    coins,
    trades: allTrades.sort((a, b) => b.entryTime - a.entryTime),
  };
}

export async function computeState(liveStartMs = 0) {
  const dataBySym = {};
  for (const sym of SYMBOLS) {
    const [candles, funding, premium] = await Promise.all([fetchKlines(sym), fetchFunding(sym), fetchPremium(sym)]);
    dataBySym[sym] = { candles, funding, premium };
  }
  return buildStateFromData(dataBySym, liveStartMs);
}
