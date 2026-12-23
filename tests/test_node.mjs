// The bridge tests in node, on an unpacked environment.
//   node tests/test_node.mjs [--threads] [--install] [-v] [environment]
// RJS_DIST: the folder with rjs.js and the runtime (default: ../dist).
import { fileURLToPath, pathToFileURL } from "node:url";
import { runCases } from "./cases.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const threads = args.includes("--threads");
const env = args.find((a) => !a.startsWith("-")) ?? `${root}.pixi/envs/${threads ? "host-mt" : "host"}`;
const dist = pathToFileURL(process.env.RJS_DIST ?? `${root}dist`).href;
const { createRjs } = await import(`${dist}/rjs.js`);

const lines = [];
const out = (line) => (lines.push(line), console.log(line));
const R = await createRjs({ env, threads, stdout: out, stderr: out });
// --install: the test of R.install instead (it downloads packages)
const results = args.includes("--install") ? await (await import("./install.js")).runInstall(R, console.log) : await runCases(R, { lines });
for (const r of results) {
  if (!r.ok || args.includes("-v")) console.log(`${r.ok ? "ok  " : "FAIL"} ${r.name}${r.note ? ` (${r.note})` : ""}${r.ok ? "" : ": " + r.error}`);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`node (${threads ? "threads" : "no threads"}): ${results.length - failed} passed, ${failed} failed (jspi: ${R.jspi})`);
process.exit(failed ? 1 : 0);
