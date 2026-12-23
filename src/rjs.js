// rjs: R with an R <-> JavaScript bridge, for a web page (or node).
//
//   import { createRjs } from "./rjs.js";
//   const R = await createRjs({ env: "r-env.tar.gz" });
//   R.eval('js$document$title <- "hello from R"');
//
// The runtime (rjs-runtime[.mt].js + .wasm) is next to this file. R itself
// (libR.so, the base packages, further R packages) is not: it comes from a
// conda environment with `r-base`, given as `env`.

import { createInstall, loadLibraries } from "./install.js";

const isNode = typeof process === "object" && !!process.versions?.node && typeof document === "undefined";

// which files of a conda environment R needs (conda-meta: which packages it has, for `install`)
const wanted = (path) =>
  /^lib\/R\/(etc|lib|library|modules|share)\//.test(path) || /^lib\/[^/]+\.so$/.test(path) || path.startsWith("fonts/") || /^conda-meta\/[^/]+\.json$/.test(path);

const text = new TextDecoder();
const field = (block, start, length) => text.decode(block.subarray(start, start + length)).replace(/\0.*$/, "");

// tar archive (ustar or GNU long names) -> Map(path -> bytes)
function untar(bytes) {
  const files = new Map();
  let longName = null;
  for (let pos = 0; pos + 512 <= bytes.length; ) {
    const header = bytes.subarray(pos, pos + 512);
    if (header[0] === 0) break;
    const size = parseInt(field(header, 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(header[156]);
    const data = bytes.subarray(pos + 512, pos + 512 + size);
    const prefix = field(header, 345, 155);
    const name = longName ?? (prefix ? prefix + "/" : "") + field(header, 0, 100);
    longName = type === "L" ? field(data, 0, size) : null;
    if (type === "0" || type === "\0") files.set(name.replace(/^\.\//, ""), data);
    pos += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

async function gunzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// node: an unpacked environment -> Map(path -> bytes)
function readDir(fs, root) {
  const files = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(`${root}/${dir}`, { withFileTypes: true })) {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && wanted(path)) files.set(path, fs.readFileSync(`${root}/${path}`));
    }
  };
  walk("lib");
  walk("conda-meta");
  return files;
}

// env: the URL of a tar or tar.gz of the environment (see tools/pack_env.py),
// its bytes, or in node the path of the archive or of the unpacked environment
async function readEnv(env) {
  let bytes = env;
  if (typeof env === "string" && isNode && !/^https?:/.test(env)) {
    const fs = await import("node:fs");
    if (fs.statSync(env).isDirectory()) return readDir(fs, env);
    bytes = fs.readFileSync(env);
  } else if (typeof env === "string" || env instanceof URL) {
    const response = await fetch(env);
    if (!response.ok) throw new Error(`rjs: cannot load the R environment ${env}: ${response.status}`);
    bytes = new Uint8Array(await response.arrayBuffer());
  }
  if (!(bytes instanceof Uint8Array)) throw new Error("rjs: the option `env` (the conda environment with r-base) is missing");
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = await gunzip(bytes);
  return untar(bytes);
}

/**
 * Starts R.
 * - env: where R's files come from (see readEnv); with `threads` it must be
 *   an environment of the threaded flavor
 * - threads: use the runtime built with threads (needs a cross-origin
 *   isolated page)
 * - pthreadPoolSize: thread workers created at start (threads only, default 8)
 * - stdout, stderr: functions that get a line of R's output
 * - environ: environment variables for R
 */
export async function createRjs({ env, threads = false, pthreadPoolSize, stdout, stderr, environ = {} } = {}) {
  if (threads && !isNode && !globalThis.crossOriginIsolated) {
    throw new Error(
      "rjs: threads need a cross-origin isolated page (no SharedArrayBuffer here). The server must send " +
        "the headers Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp"
    );
  }
  const [files, runtime] = await Promise.all([readEnv(env), threads ? import("./rjs-runtime.mt.js") : import("./rjs-runtime.js")]);
  if (!files.has("lib/R/lib/libR.so")) throw new Error("rjs: the environment has no lib/R/lib/libR.so (is r-base installed in it?)");

  // libR.so and libRblas.so are loaded with the main module, before there is
  // a file system: emscripten asks for their location.
  // They must not be in the file system after that: a library that needs
  // "libR.so" would find the file and load a second copy (which also fails
  // on a browser's main thread, where a module of that size cannot be
  // compiled synchronously).
  const libUrls = {};
  const loaded = new Set();
  const locateFile = (name, dir) => {
    if (!files.has(`lib/R/lib/${name}`)) return dir + name;
    loaded.add(`lib/R/lib/${name}`);
    if (isNode && typeof env === "string") return `${env}/lib/R/lib/${name}`;
    return (libUrls[name] ??= URL.createObjectURL(new Blob([files.get(`lib/R/lib/${name}`)], { type: "application/wasm" })));
  };

  // JSPI: the import `rjs_js_await` suspends R until its promise is settled
  const jspi = typeof WebAssembly.Suspending === "function" && typeof WebAssembly.promising === "function";
  const wasmUrl = new URL(threads ? "rjs-runtime.mt.wasm" : "rjs-runtime.wasm", import.meta.url);
  let exports, module;
  const instantiateWasm = (imports, done) => {
    if (jspi) imports.env.rjs_js_await = new WebAssembly.Suspending(imports.env.rjs_js_await);    (async () => {
      const bytes = isNode ? (await import("node:fs")).readFileSync(wasmUrl) : await (await fetch(wasmUrl)).arrayBuffer();
      const { instance, module } = await WebAssembly.instantiate(bytes, imports);
      exports = instance.exports;
      done(instance, module);
    })();
    return {};
  };

  module = await runtime.default({ locateFile, instantiateWasm, pthreadPoolSize, print: stdout, printErr: stderr });
  Object.values(libUrls).forEach((url) => URL.revokeObjectURL(url));

  const installed = []; // the conda packages of the environment
  for (const [path, data] of files) {
    if (loaded.has(path)) continue;
    if (path.startsWith("conda-meta/")) {
      const { name, version, build } = JSON.parse(text.decode(data));
      installed.push({ name, version, build });
      continue;
    }
    module.FS.mkdirTree("/" + path.slice(0, path.lastIndexOf("/")));
    module.FS.writeFile("/" + path, data);
  }
  const variables = { R_HOME: "/lib/R", LD_LIBRARY_PATH: "/lib/R/lib:/lib", TZ: "UTC", ...environ };
  for (const [name, value] of Object.entries(variables)) {
    const n = module.stringToNewUTF8(name);
    const v = module.stringToNewUTF8(String(value));
    exports.setenv(n, v, 1);
    exports.free(n);
    exports.free(v);
  }
  if (!module._rjs_init()) throw new Error("rjs: R did not start");

  const rjs = module.rjs;
  // What dyn.load waits for in evalAsync (see rjs.R). It never rejects:
  // dyn.load itself reports what is wrong. rjs.preloaded counts.
  rjs.preloaded = 0;
  rjs.preload = async (path) => void (rjs.preloaded += await loadLibraries(module, [path]).catch(() => 0));
  const install = createInstall({ module, threads, installed, mambajs: new URL("./mambajs.js", import.meta.url).href });
  // rjs_install of R (see rjs.R): the progress goes where R's output goes
  rjs.install = async (specs, load) => (await install(specs, { load, log: stdout ?? console.log })).length;
  const evalR = rjs.eval; // an R function: parse and evaluate in the global environment
  const get = evalR("function(name) get(name, envir = globalenv())");
  const set = evalR("function(name, value) invisible(assign(name, as_r(value), envir = globalenv()))");

  // One evalAsync at a time: a second suspended R stack would share the C
  // stack and R's context stack with the first.
  const promising = jspi ? WebAssembly.promising(exports.rjs_call) : null;
  let queue = Promise.resolve();
  let interrupt = () => {};
  const evalAsync = (code) => {
    const run = async () => {
      if (!promising) return evalR(String(code));
      const args = rjs.add([String(code)]);
      rjs.interrupted = new Promise((_, reject) => (interrupt = () => reject(new Error("interrupted"))));
      rjs.interrupted.catch(() => {});
      rjs.canSuspend = true;
      try {
        return rjs.take(await promising(evalR[rjs.RPTR], args));
      } finally {
        rjs.canSuspend = false;
        rjs.free(args);
      }
    };
    const result = queue.then(run);
    queue = result.catch(() => {});
    return result;
  };

  return {
    /** evaluates R code in the global environment, returns the (converted) value of the last expression */
    eval: (code) => evalR(String(code)),
    /** the same as a promise; the R code may wait for promises with js_await() (if `jspi`) */
    evalAsync,
    /** variables of R's global environment; `set` turns arrays and plain objects into vectors and lists */
    global: { get, set: (name, value) => void set(name, value) },
    /** makes the js_await that an evalAsync is waiting in (or its next one) fail with the R error "interrupted" */
    interrupt: () => interrupt(),
    /**
     * installs conda packages (`["r-dplyr"]`) with what they need into the running R: `library(dplyr)` works
     * after it. Options: `channels`, `log` (a function that gets lines of progress). See install.js.
     */
    install,
    /** the conda packages R has: those of the environment and the installed ones */
    installed,
    /** true for an R function or R value that JavaScript holds */
    isR: (value) => (typeof value === "function" || typeof value === "object") && value !== null && value[rjs.RPTR] !== undefined,
    /** JavaScript values that R holds at the moment */
    refCount: () => rjs.count(),
    /** true if R code can wait for promises (the browser has JSPI) */
    jspi,
    threads,
    /** emscripten's file system and module */
    FS: module.FS,
    module,
  };
}
