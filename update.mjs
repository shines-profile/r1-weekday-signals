import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { computeState } from "./engine.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const state = await computeState();
await writeFile(join(here, "data.json"), JSON.stringify(state, null, 1), "utf-8");
console.log("data.json updated:", new Date(state.generatedAt).toISOString(), JSON.stringify(state.stats));
