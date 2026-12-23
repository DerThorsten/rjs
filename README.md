# rjs

R in a web page, with a two-way bridge between R and JavaScript: R code reaches the DOM (`js$document`), JavaScript calls R.

**Live demo: https://derthorsten.github.io/rjs/** (an editor for R code that draws on a canvas)

![the demo page](docs/screenshot.png)

```html
<canvas id="canvas" width="480" height="360"></canvas>
<script type="module">
  import { createRjs } from "./dist/rjs.js";
  const R = await createRjs({ env: "./env/r-env.tar.gz" });
  R.eval(`
    ctx <- js$document$getElementById("canvas")$getContext("2d")
    ctx$fillStyle <- "tomato"
    ctx$fillRect(10, 10, 100, 50)
    js$document$addEventListener("click", function(event) cat("click at", event$clientX, "\\n"))
  `);
  console.log(R.eval("mean(c(1, 2, 3))")); // 2
</script>
```

It is to R what [pyjs](https://github.com/emscripten-forge/pyjs) is to Python: a main module of its own
(`rjs-runtime.wasm`) that embeds the R of [emscripten-forge](https://github.com/emscripten-forge)
(`r-base`, channel `7x-experimental`) and loads R packages of that channel as side modules. No Jupyter, no
web worker: R runs on the page's main thread, so the DOM is there.

## How it is built

- `src/rjs.c`: the main module. It links against `libR.so` of `r-base`, starts R (`Rf_initialize_R`,
  `setup_Rmainloop`) and holds the bridge: plain C with `EM_JS`, no embind. JavaScript values that R holds
  are entries of a table on the JavaScript side (R has the index in an external pointer with a finalizer);
  R values that JavaScript holds are preserved `SEXP`s (released by a `FinalizationRegistry`).
- `src/rjs.R`: the R side (`js`, `$`, `js_new`, ...), about 50 lines, embedded in the wasm and sourced at
  start. The C routines are registered with the embedding (`.Call(..., PACKAGE = "(embedding)")`): no R
  package has to be compiled.
- `src/rjs.js`: the loader, an ES module (`createRjs`). It puts R's files into the virtual file system and
  wraps the bridge into the API below.
- R itself is not part of rjs: its files come from a conda environment with `r-base` (and any `r-*`
  packages), packed into one archive by `tools/pack_env.py` (base R: 9 MB compressed).

## JavaScript API

| | |
|---|---|
| `await createRjs({env, threads, pthreadPoolSize, stdout, stderr, environ})` | starts R. `env`: URL of the archive of the environment (in node: also the path of the unpacked environment) |
| `R.eval(code)` | evaluates in the global environment, returns the converted value of the last expression; an R error is thrown as an `Error` (name `RError`) with R's message |
| `await R.evalAsync(code)` | the same as a promise; the code may wait for promises with `js_await` |
| `R.global.get(name)`, `R.global.set(name, value)` | variables of the global environment (`set` turns arrays and plain objects into vectors and lists) |
| `R.interrupt()` | makes the `js_await` an `evalAsync` is waiting in fail with the R error "interrupted" |
| `R.isR(value)` | is this an R function / R value held by JavaScript? |
| `R.refCount()` | number of JavaScript values R holds |
| `R.jspi`, `R.threads`, `R.FS`, `R.module` | can R wait for promises; threaded build; emscripten's file system and module |

## R API

| | |
|---|---|
| `js` | JavaScript's global object: `js$document`, `js$console$log("hi")`, `js$Math$max(1, 2)` |
| `x$name`, `x[["name"]]`, `x[[0]]` | property (indices as in JavaScript, from 0) |
| `x$name <- value`, `x[["name"]] <- value` | set a property |
| `x$method(...)` | call with `x` as `this`; `f <- x$method; f(...)` keeps it |
| `js_new(f, ...)` | `new f(...)` |
| `as_js(x)` | R value to a JavaScript value that stays in JavaScript (a function made with it is the same function every time: `removeEventListener`) |
| `as_r(x)` | arrays and plain objects to vectors and lists, all the way down |
| `js_await(promise)` | waits for a promise, returns its value; a rejection is an R error |
| `js_can_await()`, `js_sleep(ms)` | can `js_await` wait here; a promise that resolves after `ms` |
| `print`, `format`, `as.character` | `<js [object HTMLCanvasElement]>` |

Conversion:

| R to JavaScript | | JavaScript to R | |
|---|---|---|---|
| `NULL` | `undefined` | `null`, `undefined` | `NULL` |
| `NA` | `null` | boolean, number, string | logical, double, character of length 1 |
| logical, numeric, character of length 1 without names | boolean, number, string | function | an R function that calls it (class `js_function`) |
| longer vector, unnamed list, `I(x)` | array | any other object, also arrays | a reference (class `js`); `as_r(x)` converts |
| named vector or list, data frame | object | an R value that went to JavaScript | that R value |
| function | function that calls it | | |
| a `js` reference | the JavaScript value | | |
| anything else (environment, call, ...) | an opaque object that becomes the same R value again | | |

Errors cross both ways: a JavaScript exception in something R called is an R error (`tryCatch` catches
it, the message is `String(exception)`); an R error in something JavaScript called is a JavaScript
exception with R's message.

## Threads

The channel has every package in two ABI flavors. `pixi run build-mt` builds the runtime with the
`emscripten-mt` compiler (`dist/rjs-runtime.mt.*`), `createRjs({threads: true, env: <archive of a
threads-flavor environment>})` loads it. A threaded runtime can only load threads-flavor R packages.

- R itself runs on one thread, the page's main thread; threads are for packages that use them inside
  (RcppThread, OpenMP-like code). The bridge works on R's thread only; a call from another thread prints
  a message and returns `NULL`.
- The page must be cross-origin isolated (`Cross-Origin-Opener-Policy: same-origin`,
  `Cross-Origin-Embedder-Policy: require-corp`); `createRjs` says so if it is not. `pixi run serve` sends
  the headers. GitHub Pages cannot: the demo registers a small service worker (`demo/coi.js`) that adds
  them, only when the threads build is chosen.
- 8 thread workers are created at start (`pthreadPoolSize` changes that). More threads at the same time
  fail ("Resource temporarily unavailable"), they do not hang: a new worker would only start when R
  returns to the browser's event loop.

## Async

`js_await` suspends R's stack with JSPI (WebAssembly JavaScript Promise Integration: Chrome/Edge 137+,
node 24+ behind a flag, not yet in Safari; Firefox behind a flag). Where there is no JSPI, `R.jspi` is
false, `js_await` fails with a clear R error and `promise$then(function(value) ...)` still works.

- `js_await` only works in R code started with `R.evalAsync`, and not inside a JavaScript callback (an
  event listener, a function passed to `Array.map`): the stack must be all wasm down to the entry.
- One `evalAsync` runs at a time; a second one waits for the first. While one waits in `js_await`,
  callbacks and `R.eval` run normally in between (R is entered on top of the suspended stack and left
  before it resumes).

## Limits

- R runs on the main thread: a long computation blocks the page. There is no interrupt for running R
  code (only for one that waits in `js_await`).
- `Sys.sleep` blocks, `readline()` returns "" (it could wait for the page with JSPI), no graphics device
  for the canvas (`png()` with cairo into the virtual file system should work with the fonts of
  `r-base`, not tested here).
- A JavaScript function made from an R function keeps that R function alive until the browser collects
  the JavaScript function.
- wasm32 only. The `emscripten-wasm64` build is untested: pointers cross the bridge as numbers.
- R packages are not installed at run time yet: they must be in the environment that is packed. With
  [mambajs](https://github.com/emscripten-forge/mambajs) the page could solve and download `r-base` and
  `r-*` packages itself; the loader only needs a `Map` of path to bytes (see `readEnv` in `src/rjs.js`).

## Build and test

Needs [pixi](https://pixi.sh).

```bash
pixi run build        # dist/rjs-runtime.js + .wasm, dist/rjs.js
pixi run build-mt     # dist/rjs-runtime.mt.js + .wasm
pixi run test         # both builds, node test, browser tests (headless chromium)
pixi run serve        # the demo: http://127.0.0.1:8123/
pixi run npm-pack     # what the npm package would hold
pixi run recipe       # the draft conda recipe (recipe/), built with rattler-build into output/
```

The tests: `tests/cases.js` (the bridge: values, calls, callbacks, errors both ways, references, async,
threads) runs in node and in a page, with both builds; `tests/test_browser.py` also drives the demo page
(types code, clicks Run and Stop, moves the mouse, reads the canvas back), once more on a server without
the isolation headers. `.github/workflows/pages.yaml` runs all of it and publishes the demo.

## License

MIT (`LICENSE`) for the source of rjs. R itself is GPL (2 or 3), and the built runtime links R's headers
and `libR.so`: a built runtime together with R is distributed under R's terms.

Two packagings, as pyjs has them, both not published yet: the npm package (`package.json`: the loader and
both runtimes in `dist/`, 1.4 MB packed) and the conda package (`recipe/`: `lib_js/rjs/` in the
environment, one build per R version and ABI flavor).
