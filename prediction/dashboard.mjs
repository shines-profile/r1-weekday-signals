// Dashboard Rieng cho 5M-DP Paper Bot: doc nhat ky bot da ghi (paper_signals/paper_trades),
// khong tu tinh tin hieu, khong dat lenh. Chay: node dashboard.mjs (mac dinh cong 8790).
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 8790;

async function readJsonl(name) {
  try {
    const txt = await readFile(join(HERE, name), "utf-8");
    return txt.split("\n").filter(Boolean).map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
  } catch (e) { return []; }
}

async function buildState() {
  const [signals, trades, evaluations] = await Promise.all([readJsonl("paper_signals.jsonl"), readJsonl("paper_trades.jsonl"), readJsonl("paper_evaluations.jsonl")]);
  // Bao cao tung phien: gom cac lan danh gia theo roundStart (ke ca NO_TRADE)
  const byRound = new Map();
  for (const ev of evaluations) {
    if (!ev || ev.roundStart == null) continue;
    let g = byRound.get(ev.roundStart);
    if (!g) { g = { roundStart: ev.roundStart, evals: 0, bestEdgeUp: null, bestEdgeDown: null, finalAction: null, lastTs: 0, warnings: [] }; byRound.set(ev.roundStart, g); }
    g.evals += 1;
    if (ev.edgeUp != null) g.bestEdgeUp = g.bestEdgeUp == null ? ev.edgeUp : Math.max(g.bestEdgeUp, ev.edgeUp);
    if (ev.edgeDown != null) g.bestEdgeDown = g.bestEdgeDown == null ? ev.edgeDown : Math.max(g.bestEdgeDown, ev.edgeDown);
    if (ev.ts >= g.lastTs) { g.lastTs = ev.ts; g.finalAction = ev.action; g.warnings = ev.warnings || []; if (ev.pUp != null) g.lastPUp = ev.pUp; }
    if (g.earlyPUp == null && ev.checkpoint && ev.pUp != null) g.earlyPUp = ev.pUp;
    if (g.earlyPUp == null && ev.elapsedSec != null && ev.elapsedSec >= 60 && ev.pUp != null) g.earlyPUp = ev.pUp;
  }
  const tradeByRound = new Map(trades.map(t => [t.roundStart, t]));
  const rounds = [...byRound.values()]
    .sort((a, b) => b.roundStart - a.roundStart)
    .slice(0, 48)
    .map(g => {
      const tr = tradeByRound.get(g.roundStart);
      const ended = g.roundStart + 300000 <= Date.now();
      return {
        ...g,
        outcome: tr ? tr.label : (ended ? "NO_TRADE" : "LIVE"),
        pnlTokens: tr ? tr.pnlTokens : null,
      };
    });
  let open = {};
  try { open = JSON.parse(await readFile(join(HERE, "paper_state.json"), "utf-8")) || {}; } catch (e) {}
  let alertsState = {};
  try { alertsState = JSON.parse(await readFile(join(HERE, "paper_alerts_state.json"), "utf-8")) || {}; } catch (e) {}
  const activeAlerts = Object.values(alertsState).filter(a => a && a.status === "ACTIVE");
  const openList = Object.entries(open).map(([roundStart, p]) => ({ roundStart: +roundStart, ...p }));
  return {
    generatedAt: Date.now(),
    open: openList,
    lastSignal: [...signals].reverse().find(s => s.ask != null) || null,
    activeAlerts,
    rounds,
    lastEvaluation: evaluations.length ? evaluations[evaluations.length - 1] : null,
    evaluationsCount: evaluations.length,
    signalsCount: signals.length,
    signals: signals.slice(-50),
    trades: trades.slice().sort((a, b) => b.entryTime - a.entryTime),
    stats: {
      closed: trades.length,
      wins: trades.filter(t => t.pnlTokens > 0).length,
      netTokens: +trades.reduce((a, t) => a + t.pnlTokens, 0).toFixed(4),
    },
  };
}

const HTML = await readFile(join(HERE, "dashboard.html"), "utf-8").catch(() => "<h1>Thieu dashboard.html</h1>");

const server = createServer(async (req, res) => {
  try {
    if (req.url === "/" || req.url === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(HTML);
    } else if (req.url.startsWith("/api/state")) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(await buildState()));
    } else if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, bot: "5mdp-dashboard" }));
    } else { res.writeHead(404); res.end("not found"); }
  } catch (e) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: String(e) }));
  }
});
server.listen(PORT, () => console.log("5M-DP dashboard listening on", PORT));
