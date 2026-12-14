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
  const [signals, trades, evaluations, predictionsRaw, roundReports] = await Promise.all([readJsonl("paper_signals.jsonl"), readJsonl("paper_trades.jsonl"), readJsonl("paper_evaluations.jsonl"), readJsonl("paper_predictions.jsonl"), readJsonl("paper_round_reports.jsonl")]);
  // MOT huong duy nhat/phien: PREDICTION dau tien cua moi phien la ban chot; ban ghi trung (do bot cu)
  // bi bo qua hoan toan de khong bao gio hien thi 2 huong trong cung mot phien.
  const predByRound = new Map();
  for (const p of predictionsRaw) {
    if (p && p.type === "PREDICTION" && p.roundStart != null && !predByRound.has(p.roundStart)) predByRound.set(p.roundStart, p);
  }
  const predictions = [...predByRound.values()].sort((a, b) => b.roundStart - a.roundStart);
  const reportByRound = new Map();
  for (const r of roundReports) if (r && r.roundStart != null) reportByRound.set(r.roundStart, r);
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
  // Hop nhat cac phien co PREDICTION chot ke ca khi chua co evaluation trong bo nho lich su gan day.
  for (const p of predictions) {
    if (!byRound.has(p.roundStart)) {
      byRound.set(p.roundStart, { roundStart: p.roundStart, evals: 0, bestEdgeUp: p.edgeUp ?? null, bestEdgeDown: p.edgeDown ?? null, finalAction: null, lastTs: p.issuedAt || 0, warnings: p.warnings || [] });
    }
  }
  const rounds = [...byRound.values()]
    .sort((a, b) => b.roundStart - a.roundStart)
    .slice(0, 48)
    .map(g => {
      const tr = tradeByRound.get(g.roundStart);
      const frozen = predByRound.get(g.roundStart) || null;
      const rep = reportByRound.get(g.roundStart) || null;
      const ended = g.roundStart + 300000 <= Date.now();
      const roundOutcome = tr ? tr.label : (rep?.outcomeProxy || null);
      const leanFrozen = frozen?.lean ?? null;
      return {
        ...g,
        frozen,
        leanFrozen,
        pUpFrozen: frozen?.pUp ?? null,
        signalSide: frozen?.signalSide ?? null,
        signalAsk: frozen?.signalAsk ?? null,
        signalEdge: frozen?.signalEdge ?? null,
        roundOutcome,
        correctLean: roundOutcome && leanFrozen ? (leanFrozen === roundOutcome) : null,
        outcome: !ended && !tr ? "LIVE" : (tr ? tr.label : (roundOutcome || (frozen ? "CHUA_KET_QUA" : "NO_TRADE"))),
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
    predictions,
    lastPrediction: predictions.length ? predictions[0] : null,
    predictionsCount: predictions.length,
    evaluationsCount: evaluations.length,
    signalsCount: signals.length,
    signals: signals.slice(-50),
    trades: trades.slice().sort((a, b) => b.entryTime - a.entryTime),
    stats: {
      closed: trades.length,
      wins: trades.filter(t => t.pnlTokens > 0).length,
      netTokens: +trades.reduce((a, t) => a + t.pnlTokens, 0).toFixed(4),
    },
    // So theo doi noi bo (API, khong hien thi tren giao dien): ti le du doan dung/sai theo phien da chot.
    scoreboard: (() => {
      let scored = 0, correct = 0;
      for (const [rs, p] of predByRound) {
        const out = reportByRound.get(rs)?.outcomeProxy || tradeByRound.get(rs)?.label || null;
        if (out && p.lean) { scored++; if (p.lean === out) correct++; }
      }
      return {
        predictedRounds: predictions.length,
        scored,
        correct,
        wrong: scored - correct,
        accuracy: scored ? +(correct / scored).toFixed(4) : null,
      };
    })(),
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
