// Server dong 24/7 dung cho R1 Weekday.
// - Khoi dong: tai 380 ngay nens + funding, tinh toan bo lich su.
// - Nối WebSocket Binance 1H: tai moi nen DONG cua, kiem tra thoat lenh dang mo
//   va tin hieu funding (entry ngay tai close cua nen chua moc funding - dung thoi diem backtest).
// - Ghi data.json sau moi nen dong (web doc file nay de hien thi, ke ca khi khong co trinh duyet nao mo).
// - HTTP: phuc vu index.html tinh + /api/state (JSON) + /health.
import { createServer } from "node:http";
import { readFile, writeFile, appendFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SYMBOLS, THR, HOUR, fetchKlines, fetchFunding, fetchPremium,
  buildStateFromData, buildTrades, atrList,
} from "./engine.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 8787;
const DATA = {};   // sym -> {candles, funding, premium}
let LIVE_START = 0; // chi ghi nhan lenh do server thuc su tao ra ke tu thoi diem nay
const LOG = join(HERE, "server_log.jsonl");

async function logLine(obj) {
  try { await appendFile(LOG, JSON.stringify(obj) + "\n", "utf-8"); } catch (e) {}
}

async function persist() {
  const state = buildStateFromData(DATA, LIVE_START);
  await writeFile(join(HERE, "data.json"), JSON.stringify(state, null, 1), "utf-8");
  return state;
}

function atrOf(sym, idx) {
  const atrs = atrList(DATA[sym].candles);
  return atrs[idx];
}

async function fetchFundingIn(sym, openT) {
  const url = "https://fapi.binance.com/fapi/v1/fundingRate?symbol=" + sym +
    "&startTime=" + openT + "&endTime=" + (openT + HOUR - 1) + "&limit=10";
  const rows = await (await fetch(url)).json();
  if (!Array.isArray(rows)) return [];
  return rows.map(r => ({ t: +r.fundingTime, rate: +r.fundingRate }))
    .filter(x => x.t >= openT && x.t < openT + HOUR);
}

function upsertFunding(sym, items) {
  const map = new Map(DATA[sym].funding.map(f => [f.t, f.rate]));
  for (const it of items) map.set(it.t, it.rate);
  DATA[sym].funding = [...map.entries()].sort((a, b) => a[0] - b[0]).map(([t, rate]) => ({ t, rate }));
}

let state = null;
let ws = null;
let reconnectTimer = null;

const sseClients = new Set();
function broadcast(obj) {
  const line = "data: " + JSON.stringify(obj) + "\n\n";
  for (const res of sseClients) { try { res.write(line); } catch (e) {} }
}

async function prefetchAt(sym, whenMs) {
  const delay = Math.max(0, whenMs - Date.now() + 50);
  setTimeout(async () => {
    try {
      const openT = Math.floor(whenMs / HOUR) * HOUR;
      const hits = await fetchFundingIn(sym, openT);
      if (hits.length) upsertFunding(sym, hits);
    } catch (e) {}
    prefetchAt(sym, whenMs + 8 * HOUR);
  }, delay);
}
function schedulePrefetch(sym) {
  const pm = DATA[sym].premium;
  const last = DATA[sym].funding[DATA[sym].funding.length - 1];
  const next = pm?.nextFundingTime || (last ? last.t + 8 * HOUR : Date.now() + 8 * HOUR);
  prefetchAt(sym, next);
}

async function onCandleClosed(sym, candle) {
  const arr = DATA[sym].candles;
  const ix = arr.findIndex(c => c.t === candle.t);
  if (ix >= 0) arr[ix] = candle; else arr.push(candle);
  arr.sort((a, b) => a.t - b.t);
  // Funding thuong da duoc prefetch tai thoi diem settlement (+50ms) nen khong doi mang tai day.
  // Chi fetch bu khi chua co trong cache (fallback, van chi phai ~200ms).
  const cached = DATA[sym].funding.some(f => f.t >= candle.t && f.t < candle.t + HOUR);
  if (!cached) {
    try {
      const hits = await fetchFundingIn(sym, candle.t);
      if (hits.length) upsertFunding(sym, hits);
    } catch (e) {}
  }
  // Tinh lai toan bo trade tu du lieu hien co (chi it ten ngan giay tren 9k nen)
  const prevOpen = (state?.coins || []).find(c => c.symbol === sym)?.openTrade;
  state = buildStateFromData(DATA, LIVE_START);
  await writeFile(join(HERE, "data.json"), JSON.stringify(state, null, 1), "utf-8");
  broadcast({ type: "state", state });
  const coin = state.coins.find(c => c.symbol === sym);
  const nowOpen = coin?.openTrade || null;
  if (!prevOpen && nowOpen) {
    await logLine({ type: "SIGNAL_OPEN", at: Date.now(), sym, entry: nowOpen.entry, sl: nowOpen.sl, tp: nowOpen.tp });
    console.log(`[SIGNAL] ${sym} SHORT entry ${nowOpen.entry} SL ${nowOpen.sl} TP ${nowOpen.tp}`);
  }
  if (prevOpen && !nowOpen) {
    await logLine({ type: "TRADE_CLOSED", at: Date.now(), sym });
    console.log(`[CLOSED] ${sym} position closed`);
  }
}

function connectWS() {
  const streams = SYMBOLS.map(s => s.toLowerCase() + "@kline_1h").join("/");
  ws = new WebSocket("wss://fstream.binance.com/stream?streams=" + streams);
  ws.onopen = () => console.log("WS connected");
  ws.onclose = () => { console.log("WS closed, reconnect in 3s"); reconnectTimer = setTimeout(connectWS, 3000); };
  ws.onerror = () => { try { ws.close(); } catch (e) {} };
  ws.onmessage = (ev) => {
    try {
      const k = JSON.parse(ev.data)?.data?.k;
      if (!k) return;
      const sym = k.s;
      if (!DATA[sym]) return;
      const candle = { t: +k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v };
      if (k.x) {
        onCandleClosed(sym, candle).catch(e => console.error("onCandleClosed loi:", e));
      } else {
        // cap nhat gia moi nhat cho data.json khi co tin hieu thoat trong nen (chi ghi khi co lenh mo)
        const arr = DATA[sym].candles;
        if (arr.length && arr[arr.length - 1].t === candle.t) arr[arr.length - 1] = candle;
      }
    } catch (e) {}
  };
}

async function main() {
  try {
    const prev = JSON.parse(await readFile(join(HERE, "data.json"), "utf-8"));
    if (prev && prev.liveStart) LIVE_START = prev.liveStart;
  } catch (e) {}
  if (!LIVE_START) LIVE_START = Date.now();
  console.log("LIVE_START =", LIVE_START, new Date(LIVE_START).toISOString(), "(chi ghi nhan lenh tu thoi diem nay)");
  for (const sym of SYMBOLS) {
    const [candles, funding, premium] = await Promise.all([fetchKlines(sym), fetchFunding(sym), fetchPremium(sym)]);
    DATA[sym] = { candles, funding, premium };
    console.log("Loaded", sym, candles.length, "candles,", funding.length, "funding points");
  }
  state = await persist();
  for (const sym of SYMBOLS) schedulePrefetch(sym);
  console.log("Initial state:", JSON.stringify(state.stats));

  const server = createServer(async (req, res) => {
    try {
      if (req.url === "/" || req.url === "/index.html") {
        const html = await readFile(join(HERE, "index.html"), "utf-8");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(html);
      } else if (req.url === "/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        res.write("data: " + JSON.stringify({ type: "state", state }) + "\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
      } else if (req.url.startsWith("/api/state")) {
        // lam tuoi premium (funding ke tiep) truoc khi tra
        for (const sym of SYMBOLS) DATA[sym].premium = await fetchPremium(sym);
        const s = buildStateFromData(DATA, LIVE_START);
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify(s));
      } else if (req.url.startsWith("/data.json")) {
        const txt = await readFile(join(HERE, "data.json"), "utf-8");
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(txt);
      } else if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, generatedAt: state?.generatedAt ?? null }));
      } else {
        res.writeHead(404); res.end("not found");
      }
    } catch (e) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e) }));
    }
  });
  server.listen(PORT, () => console.log("R1 server listening on", PORT));
  connectWS();
  // Lam tuoi premium dinh ky de countdown dung, va ghi lai data.json moi gio
  setInterval(async () => {
    try {
      for (const sym of SYMBOLS) DATA[sym].premium = await fetchPremium(sym);
      state = await persist();
    } catch (e) {}
  }, 3600000);
}

main().catch(e => { console.error(e); process.exit(1); });
