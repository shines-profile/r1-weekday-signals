import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { computeState } from "./engine.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, "data.json");
const state = await computeState();

function canonical(s) {
  const c = { ...s };
  delete c.generatedAt;
  return JSON.stringify(c);
}

let existing = null;
try { existing = JSON.parse(await readFile(outPath, "utf-8")); } catch (e) {}
if (existing && canonical(existing) === canonical(state)) {
  console.log("data.json unchanged (bo qua ghi/commit):", JSON.stringify(state.stats));
} else {
  await writeFile(outPath, JSON.stringify(state, null, 1), "utf-8");
  console.log("data.json updated:", new Date(state.generatedAt).toISOString(), JSON.stringify(state.stats));
}
