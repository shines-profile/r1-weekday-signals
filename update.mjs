import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { computeState } from "./engine.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, "data.json");

let existing = null;
try { existing = JSON.parse(await readFile(outPath, "utf-8")); } catch (e) {}

// Chi tinh cac lenh do he thong thuc su tao ra ke tu thoi diem bat dau ghi (liveStart).
// Lan dau chay: dat liveStart = bay gio, lich su backtest khong con duoc gan vao web nua.
const liveStart = (existing && existing.liveStart) || Date.now();
const state = await computeState(liveStart);

function canonical(s) {
  const c = { ...s };
  delete c.generatedAt;
  return JSON.stringify(c);
}

// Chot chan an toan: khong bao gio ghi de du lieu tot bang du lieu rong.
if (existing && existing.liveStart && state.stats.closed === 0 && existing.stats && existing.stats.closed > 0) {
  // Chi bao ve khi file cu la du lieu live that (da co liveStart). Lan migrate dau tien thi cho phep reset ve 0.
  console.error("ABORT: du lieu live moi co 0 lenh trong khi file cu co " + existing.stats.closed + " lenh - giu nguyen file cu.");
  process.exit(1);
}
if (state.coins.some(c => c.price == null)) {
  console.error("ABORT: thieu gia mot coin - giu nguyen file cu.");
  process.exit(1);
}

if (existing && existing.liveStart && canonical(existing) === canonical(state)) {
  console.log("data.json unchanged (bo qua ghi/commit):", JSON.stringify(state.stats));
} else {
  await writeFile(outPath, JSON.stringify(state, null, 1), "utf-8");
  console.log("data.json updated (liveStart=" + liveStart + "):", new Date(state.generatedAt).toISOString(), JSON.stringify(state.stats));
}
