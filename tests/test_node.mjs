// The bridge tests in node, on the unpacked environment (no threads: node
// has no web workers of the kind the threaded runtime starts).
//   node tests/test_node.mjs [environment]
import { fileURLToPath } from "node:url";
import { createRjs } from "../dist/rjs.js";
import { runCases } from "./cases.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const lines = [];
const out = (line) => (lines.push(line), console.log(line));
const R = await createRjs({ env: process.argv[2] ?? `${root}.pixi/envs/host`, stdout: out, stderr: out });
const results = await runCases(R, { lines });
for (const r of results) console.log(`${r.ok ? "ok  " : "FAIL"} ${r.name}${r.note ? ` (${r.note})` : ""}${r.ok ? "" : "\n" + r.error}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`node: ${results.length - failed} passed, ${failed} failed (jspi: ${R.jspi})`);
process.exit(failed ? 1 : 0);
