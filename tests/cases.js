// The tests of the bridge. They run in node (test_node.mjs) and in a page
// (page.html, driven by test_browser.py), with and without threads.
//   runCases(R, {url, lines}) -> [{name, ok, note, error}]

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function expect(value, wanted) {
  if (!same(value, wanted)) throw new Error(`got ${JSON.stringify(value)}, expected ${JSON.stringify(wanted)}`);
}

function expectThrows(f, pattern) {
  let error = null;
  try {
    f();
  } catch (e) {
    error = e;
  }
  if (!error) throw new Error("no exception");
  if (!pattern.test(String(error.message))) throw new Error(`message was: ${error.message}`);
  return error;
}

async function expectRejects(promise, pattern) {
  let error = null;
  await promise.catch((e) => (error = e));
  if (!error) throw new Error("not rejected");
  if (!pattern.test(String(error.message))) throw new Error(`message was: ${error.message}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const cases = {
  // ---- JavaScript -> R --------------------------------------------------
  "eval: scalars"(R) {
    expect(R.eval("1 + 1"), 2);
    expect(R.eval("'a\u00e4\u20ac'"), "a\u00e4\u20ac");
    expect(R.eval("TRUE"), true);
    expect(R.eval("3L"), 3);
    expect(R.eval("NULL"), undefined);
    expect(R.eval("NA"), null);
    expect(R.eval("x <- 5; x * 2"), 10);
  },
  "eval: vectors and lists"(R) {
    expect(R.eval("c(1, 2, 3)"), [1, 2, 3]);
    expect(R.eval("c('a', NA)"), ["a", null]);
    expect(R.eval("c(a = 1, b = 2)"), { a: 1, b: 2 });
    expect(R.eval("list(1, 'a', list(x = TRUE))"), [1, "a", { x: true }]);
    expect(R.eval("I(1)"), [1]);
    expect(R.eval("numeric(0)"), []);
    expect(R.eval("data.frame(x = 1:2, y = c('a', 'b'))"), { x: [1, 2], y: ["a", "b"] });
  },
  "global get and set"(R) {
    R.global.set("fromJs", [1, 2, 3]);
    expect(R.eval("sum(fromJs)"), 6);
    expect(R.eval("class(fromJs)"), "numeric");
    R.global.set("cfg", { name: "x", sizes: [1, 2], nested: { ok: true } });
    expect(R.eval("cfg$nested$ok && cfg$name == 'x' && length(cfg$sizes) == 2"), true);
    R.eval("fromR <- c(u = 1)");
    expect(R.global.get("fromR"), { u: 1 });
  },
  "R functions are JavaScript functions"(R) {
    const add = R.eval("function(a, b) a + b");
    expect(typeof add, "function");
    expect(add(2, 3), 5);
    expect(R.eval("paste")("a", "b"), "a b");
    expect(R.isR(add) && !R.isR(() => 1) && !R.isR(null), true);
  },
  "R values without a JavaScript form come back unchanged"(R) {
    const env = R.eval("e <- new.env(); assign('v', 42, e); e");
    expect(R.eval("function(e) get('v', e)")(env), 42);
    const quoted = R.eval("quote(a + b)");
    expect(R.eval("function(q) class(q)")(quoted), "call");
  },
  "R errors are JavaScript exceptions"(R) {
    const e = expectThrows(() => R.eval("stop('boom from R')"), /boom from R/);
    expect(e.name, "RError");
    expectThrows(() => R.eval("1 +"), /unexpected end of input/);
    expectThrows(() => R.eval("undefined_function_xyz()"), /could not find function/);
    expectThrows(() => R.eval("function(x) stop('in call: ', x)")("arg"), /in call: arg/);
    expect(R.eval("1 + 1"), 2); // R still works
  },
  // ---- R -> JavaScript --------------------------------------------------
  "js: properties"(R) {
    globalThis.rjsTest = { n: 1, s: "str", b: true, nothing: null, list: [10, 20, 30], inner: { deep: "yes" } };
    expect(R.eval("js$rjsTest$n + 1"), 2);
    expect(R.eval("js$rjsTest$s"), "str");
    expect(R.eval("js$rjsTest$b"), true);
    expect(R.eval("is.null(js$rjsTest$nothing) && is.null(js$rjsTest$missing)"), true);
    expect(R.eval("js$rjsTest$inner$deep"), "yes");
    expect(R.eval("js$rjsTest[['inner']][['deep']]"), "yes");
    expect(R.eval("js$rjsTest$list[[1]]"), 20); // JavaScript indices: from 0
    expect(R.eval("js$rjsTest$list$length"), 3);
    expect(R.eval("class(js$rjsTest)"), "js");
    R.eval("o <- js$rjsTest; o$n <- 7; o[['added']] <- c(1, 2); o$inner$deep <- 'changed'");
    expect(globalThis.rjsTest.n, 7);
    expect(globalThis.rjsTest.added, [1, 2]);
    expect(globalThis.rjsTest.inner.deep, "changed");
  },
  "js: calls, this, new"(R) {
    globalThis.rjsTest = {
      factor: 3,
      times(x) {
        return this.factor * x;
      },
      Point: class {
        constructor(x, y) {
          this.x = x;
          this.y = y;
        }
        norm() {
          return Math.hypot(this.x, this.y);
        }
      },
    };
    expect(R.eval("js$rjsTest$times(5)"), 15);
    expect(R.eval("f <- js$rjsTest$times; f(2)"), 6); // `this` is remembered
    expect(R.eval("js$Math$max(1, 7, 3)"), 7);
    expect(R.eval("js$JSON$stringify(list(a = 1, b = c(1, 2)))"), '{"a":1,"b":[1,2]}');
    expect(R.eval("p <- js_new(js$rjsTest$Point, 3, 4); p$norm()"), 5);
    expect(R.eval("js$String$fromCharCode$call(NULL, 65)"), "A"); // functions have properties
    expect(R.eval("a <- js_new(js$Array); a$push(1); a$push('x'); a$length"), 2);
    expect(R.eval("js$Array$isArray(as_js(c(1, 2)))"), true);
  },
  "js: conversion on request"(R) {
    globalThis.rjsTest = { nums: [1, 2, 3], strs: ["a", "b"], mixed: [1, "a", null], obj: { a: 1, b: [true, false] }, typed: new Float64Array([1.5, 2.5]) };
    expect(R.eval("x <- as_r(js$rjsTest$nums); is.numeric(x) && identical(x, c(1, 2, 3))"), true);
    expect(R.eval("identical(as_r(js$rjsTest$strs), c('a', 'b'))"), true);
    expect(R.eval("x <- as_r(js$rjsTest$mixed); is.list(x) && length(x) == 3 && is.null(x[[3]])"), true);
    expect(R.eval("x <- as_r(js$rjsTest$obj); identical(names(x), c('a', 'b')) && identical(x$b, c(TRUE, FALSE))"), true);
    expect(R.eval("sum(as_r(js$rjsTest$typed))"), 4);
    expect(R.eval("class(as_js(list(a = 1)))"), "js");
    expect(R.eval("as_js(list(a = 1))$a"), 1);
  },
  "js: print and format"(R) {
    globalThis.rjsTest = { toString: () => "I am a test" };
    expect(R.eval("format(js$rjsTest)"), "I am a test");
    expect(R.eval("capture.output(print(js$rjsTest))"), "<js I am a test>");
    expect(R.eval("capture.output(print(js$Math$max))"), "<js function max>");
  },
  "callbacks: R functions called by JavaScript"(R) {
    globalThis.rjsTest = { apply: (f, ...args) => f(...args), items: [1, 2, 3] };
    expect(R.eval("js$rjsTest$apply(function(a, b) a * b, 6, 7)"), 42);
    expect(R.eval("as_r(js$rjsTest$items$map(function(v, i, all) v * 10))"), [10, 20, 30]);
    // an object as argument is a `js` reference, a function is callable
    expect(R.eval("js$rjsTest$apply(function(o, f) f(o$k), list(k = 4), function(v) v + 1)"), 5);
    // the same JavaScript function both times: it can be removed again
    R.eval("counter <- 0; h <- as_js(function(...) counter <<- counter + 1)");
    const target = new EventTarget();
    globalThis.rjsTest = { target };
    R.eval("js$rjsTest$target$addEventListener('ping', h)");
    target.dispatchEvent(new Event("ping"));
    target.dispatchEvent(new Event("ping"));
    R.eval("js$rjsTest$target$removeEventListener('ping', h)");
    target.dispatchEvent(new Event("ping"));
    expect(R.eval("counter"), 2);
  },
  async "callbacks: called later, while R is idle"(R) {
    R.eval("later <- 0; js$setTimeout(function() later <<- later + 1, 10)");
    R.eval("js$Promise$resolve(5)$then(function(v) later <<- later + v)");
    await sleep(50);
    expect(R.eval("later"), 6);
  },
  "JavaScript exceptions are R errors"(R) {
    globalThis.rjsTest = {
      fail() {
        throw new TypeError("thrown in JavaScript");
      },
    };
    expect(R.eval("tryCatch(js$rjsTest$fail(), error = function(e) conditionMessage(e))"), "TypeError: thrown in JavaScript");
    expect(R.eval("tryCatch(js$rjsTest$nope(), error = function(e) 'caught')"), "caught");
    expect(R.eval("tryCatch(js_new(js$rjsTest), error = function(e) 'caught')"), "caught");
    // not caught in R: back in JavaScript as an exception
    expectThrows(() => R.eval("js$rjsTest$fail()"), /thrown in JavaScript/);
    // through several layers: JavaScript -> R -> JavaScript -> R -> error
    globalThis.rjsTest.callIt = (f) => f();
    expectThrows(() => R.eval("js$rjsTest$callIt(function() stop('deep R error'))"), /deep R error/);
    expect(R.eval("tryCatch(js$rjsTest$callIt(function() stop('deep')), error = function(e) conditionMessage(e))"), "RError: deep");
    expect(R.eval("1 + 1"), 2);
  },
  "references are released"(R) {
    globalThis.rjsTest = { make: () => ({ payload: new Array(100).fill(0) }) };
    R.eval("invisible(gc())");
    const before = R.refCount();
    R.eval("keep <- lapply(1:20000, function(i) js$rjsTest$make())");
    if (R.refCount() < before + 20000) throw new Error(`only ${R.refCount() - before} references held`);
    R.eval("rm(keep); invisible(gc())");
    if (R.refCount() > before + 10) throw new Error(`${R.refCount() - before} references left`);
    // temporary references: nothing accumulates
    R.eval("for (i in 1:20000) js$rjsTest$make()$payload$length; invisible(gc())");
    if (R.refCount() > before + 10) throw new Error(`${R.refCount() - before} temporary references left`);
  },
  "R packages: compiled code (side modules)"(R) {
    expect(R.eval("round(sd(c(1, 2, 3, 4)), 4)"), 1.291); // stats
    expect(R.eval("unname(round(coef(lm(y ~ x, data.frame(x = 1:10, y = 2 * (1:10) + 1))), 6))"), [1, 2]); // LAPACK
    expect(R.eval("as.character(jsonlite::toJSON(list(a = 1), auto_unbox = TRUE))"), '{"a":1}');
    expect(R.eval("isVirtualClass('vector')"), true); // methods
  },
  "output"(R, context) {
    context.lines.length = 0;
    R.eval("cat('printed by R\\n'); print(1:3); message('a message'); warning('a warning')");
    const all = context.lines.join("\n");
    for (const part of ["printed by R", "[1] 1 2 3", "a message", "a warning"]) {
      if (!all.includes(part)) throw new Error(`missing ${JSON.stringify(part)} in ${JSON.stringify(all)}`);
    }
  },
  // ---- async --------------------------------------------------------------
  async "evalAsync: resolves with the value"(R) {
    expect(await R.evalAsync("6 * 7"), 42);
    await expectRejects(R.evalAsync("stop('async boom')"), /async boom/);
  },
  async "js_await: timer, page stays responsive"(R) {
    if (!R.jspi) return "skipped: no JSPI";
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    const start = performance.now();
    const value = await R.evalAsync("js_await(js_sleep(60)); js_await(js$Promise$resolve('done'))");
    const elapsed = performance.now() - start;
    clearInterval(timer);
    expect(value, "done");
    if (elapsed < 55) throw new Error(`only ${elapsed} ms`);
    if (ticks < 3) throw new Error(`other timers did not run (${ticks} ticks)`);
  },
  async "js_await: R runs in callbacks while another R call waits"(R) {
    if (!R.jspi) return "skipped: no JSPI";
    R.eval("during <- 0");
    const pending = R.evalAsync("before <- during; js_await(js_sleep(40)); c(before, during)");
    await sleep(10);
    R.eval("during <- 1"); // a synchronous call in between
    expect(await pending, [0, 1]);
  },
  async "js_await: fetch"(R, context) {
    if (!R.jspi) return "skipped: no JSPI";
    if (!context.url) return "skipped: no server";
    R.global.set("url", context.url);
    expect(await R.evalAsync("r <- js_await(js$fetch(url)); d <- as_r(js_await(r$json())); d$name"), "rjs");
  },
  async "js_await: rejected promise is an R error"(R) {
    if (!R.jspi) return "skipped: no JSPI";
    const code = "tryCatch(js_await(js$Promise$reject(js_new(js$Error, 'rejected!'))), error = function(e) conditionMessage(e))";
    expect(await R.evalAsync(code), "Error: rejected!");
    await expectRejects(R.evalAsync("js_await(js$Promise$reject(js_new(js$Error, 'not caught')))"), /not caught/);
    expect(await R.evalAsync("1"), 1);
  },
  async "js_await: clear error where it cannot wait"(R) {
    expectThrows(() => R.eval("js_await(js$Promise$resolve(1))"), /js_await cannot wait here/);
    expect(R.eval("js_can_await()"), false);
    if (!R.jspi) return "partly skipped: no JSPI";
    // inside a JavaScript callback, although the outer call is evalAsync
    globalThis.rjsTest = { callIt: (f) => f() };
    const code = "js$rjsTest$callIt(function() tryCatch(js_await(js_sleep(1)), error = function(e) conditionMessage(e)))";
    const message = await R.evalAsync(code);
    if (!/cannot wait here/.test(message)) throw new Error(message);
    expect(await R.evalAsync("js_can_await()"), true);
  },
  async "interrupt: a waiting evalAsync fails, the next one runs"(R) {
    if (!R.jspi) return "skipped: no JSPI";
    const pending = R.evalAsync("js_await(js_sleep(10000)); 'not reached'");
    await sleep(20);
    R.interrupt();
    await expectRejects(pending, /interrupted/);
    expect(await R.evalAsync("'next'"), "next");
  },
  // ---- threads ------------------------------------------------------------
  "threads"(R) {
    const value = R.eval('.Call("rjs_thread_test", 4L, PACKAGE = "(embedding)")');
    if (!R.threads) return expect(value, null); // NA: built without threads
    expect(value, 4 * 500500);
    // more threads than the pool has (8): an error, not a hang. (node starts
    // a worker at once, it has no such limit)
    if (typeof document === "undefined") return;
    expectThrows(() => R.eval('.Call("rjs_thread_test", 64L, PACKAGE = "(embedding)")'), /cannot start thread/);
  },
};

export async function runCases(R, context = {}) {
  const results = [];
  for (const [name, run] of Object.entries(cases)) {
    try {
      const note = await run(R, context);
      results.push({ name, ok: true, note: typeof note === "string" ? note : "" });
    } catch (e) {
      results.push({ name, ok: false, error: String(e?.message ?? e) });
    }
  }
  return results;
}
