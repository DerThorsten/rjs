// rjs: the main module. It embeds R (libR.so) and is the R <-> JavaScript
// bridge. No embind: JavaScript values that R holds live in a table on the
// JavaScript side (Module.rjs.refs) and are named by their index (a handle);
// R values that JavaScript holds are preserved SEXPs.
//
// Rules:
// - A JavaScript exception never crosses R's C frames: every EM_JS function
//   that can throw catches, stores the exception in Module.rjs.error and
//   returns 0 (no handle); C then raises an R error.
// - An R error never crosses into JavaScript as a longjmp: every entry from
//   JavaScript (rjs_call) runs under R_ToplevelExec + R_tryCatchError and
//   returns 0; JavaScript then throws.
// - R and the bridge run on one thread only (the one that called rjs_init).
#include <emscripten.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define R_NO_REMAP
#define CSTACK_DEFNS
#define R_INTERFACE_PTRS
#include <Rinternals.h>
#include <Rembedded.h>
#include <Rinterface.h>
#include <R_ext/Rdynload.h>

// ---------------------------------------------------------------------------
// JavaScript side
// ---------------------------------------------------------------------------
// Strings are read with rjs.str: with threads the memory is shared and
// TextDecoder refuses a view of shared memory, so the bytes are copied first.
EM_JS(void, js_init, (void), {
  const refs = [undefined];
  const unused = [];
  const RPTR = Symbol("rjs.sexp");
  const decoder = new TextDecoder();
  const registry = new FinalizationRegistry((ptr) => Module._rjs_release(ptr));
  const rjs = Module.rjs = {
    refs: refs,
    RPTR: RPTR,
    error: null,
    canSuspend: false,
    interrupted: null,
    add(v) {
      const h = unused.length ? unused.pop() : refs.length;
      refs[h] = v;
      return h;
    },
    free(h) {
      refs[h] = undefined;
      unused.push(h);
    },
    count() {
      return refs.length - 1 - unused.length;
    },
    // run f, return the handle of its result; 0 and rjs.error if it throws
    attempt(f) {
      try {
        return rjs.add(f());
      } catch (e) {
        rjs.error = e;
        return 0;
      }
    },
    // the value of a handle that C returned (and gave away); throws if 0
    take(h) {
      if (!h) {
        const e = rjs.error;
        rjs.error = null;
        throw e;
      }
      const v = refs[h];
      rjs.free(h);
      return v;
    },
    str(ptr) {
      const end = HEAPU8.indexOf(0, ptr);
      return decoder.decode(HEAPU8.slice(ptr, end));
    },
    // an R value in JavaScript: a function that calls it, or an opaque object
    robject(ptr, callable) {
      const o = callable ? (...args) => rjs.call(ptr, args) : {};
      o[RPTR] = ptr;
      registry.register(o, ptr);
      return o;
    },
    call(ptr, args) {
      const a = rjs.add(args);
      const before = rjs.canSuspend;
      rjs.canSuspend = false;
      try {
        return rjs.take(Module._rjs_call(ptr, a));
      } finally {
        rjs.canSuspend = before;
        rjs.free(a);
      }
    }
  };
});

EM_JS(void, js_free, (int h), { Module.rjs.free(h); });
EM_JS(int, js_dup, (int h), { return Module.rjs.add(Module.rjs.refs[h]); });
EM_JS(int, js_global, (void), { return Module.rjs.add(globalThis); });
EM_JS(int, js_undefined, (void), { return Module.rjs.add(undefined); });
EM_JS(int, js_null, (void), { return Module.rjs.add(null); });
EM_JS(int, js_bool, (int v), { return Module.rjs.add(!!v); });
EM_JS(int, js_number, (double v), { return Module.rjs.add(v); });
EM_JS(int, js_string, (const char* s), { return Module.rjs.add(Module.rjs.str(s)); });
EM_JS(int, js_array, (void), { return Module.rjs.add([]); });
EM_JS(int, js_object, (void), { return Module.rjs.add({}); });
EM_JS(int, js_robject, (SEXP ptr, int callable), {
  return Module.rjs.add(Module.rjs.robject(ptr, callable));
});
// out[key] = value, or out.push(value) without a key; frees the value handle
EM_JS(void, js_put, (int out, const char* key, int value), {
  const rjs = Module.rjs;
  const v = rjs.refs[value];
  rjs.free(value);
  if (key) rjs.refs[out][rjs.str(key)] = v;
  else rjs.refs[out].push(v);
});
// 0 null/undefined, 1 boolean, 2 number, 3 string, 4 R value, 5 function, 6 other
// (raw: an R value in JavaScript counts as the function or object it is)
EM_JS(int, js_kind, (int h, int raw), {
  const v = Module.rjs.refs[h];
  if (v === null || v === undefined) return 0;
  const t = typeof v;
  if (t === "boolean") return 1;
  if (t === "number" || t === "bigint") return 2;
  if (t === "string") return 3;
  try {
    if (!raw && v[Module.rjs.RPTR] !== undefined) return 4;
  } catch (e) {}
  return t === "function" ? 5 : 6;
});
// for as_r: 1 array or typed array, 2 plain object, 0 anything else
EM_JS(int, js_deep_kind, (int h), {
  const v = Module.rjs.refs[h];
  if (v === null || typeof v !== "object" || v[Module.rjs.RPTR] !== undefined) return 0;
  if (Array.isArray(v) || (ArrayBuffer.isView(v) && !(v instanceof DataView))) return 1;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null ? 2 : 0;
});
EM_JS(double, js_to_number, (int h), { return Number(Module.rjs.refs[h]); });
EM_JS(SEXP, js_to_sexp, (int h), { return Module.rjs.refs[h][Module.rjs.RPTR]; });
// a new C string (free it); what = 0: the value itself, 1: for printing
EM_JS(char*, js_to_string, (int h, int what), {
  const v = Module.rjs.refs[h];
  let s;
  try {
    s = what && typeof v === "function" ? "function " + v.name : String(v);
  } catch (e) {
    s = Object.prototype.toString.call(v);
  }
  return stringToNewUTF8(s);
});
EM_JS(int, js_length, (int h), { return Module.rjs.refs[h].length; });
EM_JS(int, js_index, (int h, int i), { return Module.rjs.add(Module.rjs.refs[h][i]); });
EM_JS(int, js_keys, (int h), { return Module.rjs.add(Object.keys(Module.rjs.refs[h])); });
EM_JS(int, js_get, (int obj, int key), {
  const refs = Module.rjs.refs;
  return Module.rjs.attempt(() => refs[obj][refs[key]]);
});
EM_JS(int, js_set, (int obj, int key, int value), {
  const refs = Module.rjs.refs;
  return Module.rjs.attempt(() => { refs[obj][refs[key]] = refs[value]; });
});
EM_JS(int, js_call, (int fn, int self, int args), {
  const refs = Module.rjs.refs;
  return Module.rjs.attempt(() => Reflect.apply(refs[fn], refs[self], refs[args]));
});
EM_JS(int, js_construct, (int fn, int args), {
  const refs = Module.rjs.refs;
  return Module.rjs.attempt(() => Reflect.construct(refs[fn], refs[args]));
});
EM_JS(void, js_set_error, (const char* msg), {
  const e = new Error(Module.rjs.str(msg));
  e.name = "RError";
  Module.rjs.error = e;
});
EM_JS(char*, js_error_message, (void), {
  const e = Module.rjs.error;
  Module.rjs.error = null;
  let s;
  try {
    s = String(e);
  } catch (e2) {
    s = "JavaScript error";
  }
  return stringToNewUTF8(s);
});
EM_JS(void, js_store, (const char* name, int h), {
  Module.rjs[Module.rjs.str(name)] = Module.rjs.refs[h];
  Module.rjs.free(h);
});
EM_JS(int, js_can_suspend, (void), { return Module.rjs.canSuspend ? 1 : 0; });
// Waits for a promise. The loader wraps this import in WebAssembly.Suspending
// (JSPI): R's stack is suspended while the promise is pending. The promise
// returned here never rejects: 0 and rjs.error instead. rjs.interrupted is a
// promise of the loader that rejects when the page interrupts R.
EM_JS(int, rjs_js_await, (int h), {
  const rjs = Module.rjs;
  return Promise.race([rjs.refs[h], rjs.interrupted]).then(
    (v) => rjs.add(v),
    (e) => {
      rjs.error = e;
      return 0;
    }
  );
});

// ---------------------------------------------------------------------------
// conversion
// ---------------------------------------------------------------------------
static pthread_t r_thread;
static SEXP bind_fn; // R: function(ref, this), makes a callable `js` closure

static void js_error(void) {
  char* m = js_error_message();
  char* copy = R_alloc(strlen(m) + 1, 1);
  strcpy(copy, m);
  free(m);
  Rf_error("%s", copy);
}

// The bridge was called from a thread that is not R's: nothing can be done
// there (also no R error, R is not running on this thread).
static int wrong_thread(void) {
  if (pthread_equal(pthread_self(), r_thread)) return 0;
  fprintf(stderr, "rjs: JavaScript can only be used from the thread R runs on\n");
  return 1;
}

static int to_js(SEXP x);

static int element_to_js(SEXP x, R_xlen_t i) {
  switch (TYPEOF(x)) {
    case LGLSXP: {
      int v = LOGICAL(x)[i];
      return v == NA_LOGICAL ? js_null() : js_bool(v);
    }
    case INTSXP: {
      int v = INTEGER(x)[i];
      return v == NA_INTEGER ? js_null() : js_number(v);
    }
    case REALSXP: {
      double v = REAL(x)[i];
      return R_IsNA(v) ? js_null() : js_number(v);
    }
    case STRSXP: {
      SEXP s = STRING_ELT(x, i);
      return s == NA_STRING ? js_null() : js_string(Rf_translateCharUTF8(s));
    }
    default:
      return to_js(VECTOR_ELT(x, i));
  }
}

// R value -> new handle. Never fails: what has no JavaScript form becomes an
// opaque object that turns into the same R value when it comes back.
static int to_js(SEXP x) {
  if (x == R_NilValue) return js_undefined();
  if (Rf_inherits(x, "js")) {
    if (TYPEOF(x) == CLOSXP) x = Rf_findVarInFrame(CLOENV(x), Rf_install("ref"));
    if (TYPEOF(x) == EXTPTRSXP) return js_dup((int)(intptr_t)R_ExternalPtrAddr(x));
  }
  switch (TYPEOF(x)) {
    case LGLSXP:
    case INTSXP:
    case REALSXP:
    case STRSXP:
    case VECSXP: {
      R_xlen_t n = XLENGTH(x);
      SEXP names = Rf_getAttrib(x, R_NamesSymbol);
      if (names == R_NilValue && n == 1 && TYPEOF(x) != VECSXP && !Rf_inherits(x, "AsIs"))
        return element_to_js(x, 0);
      int out = names == R_NilValue ? js_array() : js_object();
      for (R_xlen_t i = 0; i < n; i++)
        js_put(out, names == R_NilValue ? NULL : Rf_translateCharUTF8(STRING_ELT(names, i)),
               element_to_js(x, i));
      return out;
    }
    default:
      R_PreserveObject(x);
      return js_robject(x, Rf_isFunction(x));
  }
}

static void finalize(SEXP p) {
  int h = (int)(intptr_t)R_ExternalPtrAddr(p);
  R_ClearExternalPtr(p);
  if (h) js_free(h);
}

// handle -> R value; the handle is given away. Objects stay in JavaScript
// (class `js`); a function becomes a closure that calls it with `self`.
// (raw: also for an R value that JavaScript holds, see as_js)
static SEXP to_r_raw(int h, SEXP self, int raw) {
  int kind = js_kind(h, raw);
  SEXP r = R_NilValue;
  if (kind == 1) r = Rf_ScalarLogical(js_to_number(h) != 0);
  if (kind == 2) r = Rf_ScalarReal(js_to_number(h));
  if (kind == 3) {
    char* s = js_to_string(h, 0);
    r = PROTECT(Rf_ScalarString(Rf_mkCharCE(s, CE_UTF8)));
    free(s);
    UNPROTECT(1);
  }
  if (kind == 4) r = js_to_sexp(h);
  if (kind < 5) {
    js_free(h);
    return r;
  }
  r = PROTECT(R_MakeExternalPtr((void*)(intptr_t)h, R_NilValue, R_NilValue));
  R_RegisterCFinalizerEx(r, finalize, TRUE);
  Rf_setAttrib(r, R_ClassSymbol, Rf_mkString("js"));
  if (kind == 5) {
    SEXP call = PROTECT(Rf_lang3(bind_fn, r, self));
    r = Rf_eval(call, R_BaseEnv);
    UNPROTECT(1);
  }
  UNPROTECT(1);
  return r;
}

static SEXP to_r(int h, SEXP self) {
  return to_r_raw(h, self, 0);
}

// as_r: arrays and plain objects become vectors and lists, all the way down
static SEXP deep_to_r(int h) {
  int kind = js_deep_kind(h);
  if (kind == 0) return to_r(h, R_NilValue);
  int keys = kind == 2 ? js_keys(h) : 0;
  int n = js_length(kind == 2 ? keys : h);
  SEXP out = PROTECT(Rf_allocVector(VECSXP, n));
  SEXP names = PROTECT(kind == 2 ? Rf_allocVector(STRSXP, n) : R_NilValue);
  int type = -1; // of all elements, if they are scalars of one type
  for (int i = 0; i < n; i++) {
    int key = kind == 2 ? js_index(keys, i) : 0;
    if (key) {
      char* s = js_to_string(key, 0);
      SET_STRING_ELT(names, i, Rf_mkCharCE(s, CE_UTF8));
      free(s);
    }
    int v = key ? js_get(h, key) : js_index(h, i);
    if (key) js_free(key);
    if (!v) {
      if (keys) js_free(keys);
      js_free(h);
      js_error();
    }
    SEXP e = deep_to_r(v);
    SET_VECTOR_ELT(out, i, e);
    int t = (Rf_isVectorAtomic(e) && XLENGTH(e) == 1 && !Rf_isObject(e)) ? TYPEOF(e) : -2;
    type = (i == 0 || type == t) ? t : -2;
  }
  if (keys) js_free(keys);
  js_free(h);
  if (kind == 2) Rf_setAttrib(out, R_NamesSymbol, names);
  if (kind == 1 && type >= 0) {
    SEXP call = PROTECT(Rf_lang2(Rf_install("unlist"), out));
    out = Rf_eval(call, R_BaseEnv);
    UNPROTECT(1);
  }
  UNPROTECT(2);
  return out;
}

// ---------------------------------------------------------------------------
// R -> JavaScript: routines for .Call(name, ..., PACKAGE = "(embedding)")
// ---------------------------------------------------------------------------
static SEXP c_setup(SEXP bind, SEXP eval) {
  bind_fn = bind;
  R_PreserveObject(bind);
  js_store("eval", to_js(eval));
  return R_NilValue;
}

static SEXP c_global(void) {
  if (wrong_thread()) return R_NilValue;
  return to_r(js_global(), R_NilValue);
}

static SEXP c_get(SEXP obj, SEXP key) {
  if (wrong_thread()) return R_NilValue;
  int o = to_js(obj), k = to_js(key);
  int r = js_get(o, k);
  js_free(o);
  js_free(k);
  if (!r) js_error();
  return to_r(r, obj);
}

static SEXP c_set(SEXP obj, SEXP key, SEXP value) {
  if (wrong_thread()) return R_NilValue;
  int o = to_js(obj), k = to_js(key), v = to_js(value);
  int r = js_set(o, k, v);
  js_free(o);
  js_free(k);
  js_free(v);
  if (!r) js_error();
  js_free(r);
  return R_NilValue;
}

// the arguments of a call (an R list) as a JavaScript array, names ignored
static int args_to_js(SEXP args) {
  int a = js_array();
  for (R_xlen_t i = 0; i < XLENGTH(args); i++) js_put(a, NULL, to_js(VECTOR_ELT(args, i)));
  return a;
}

static SEXP c_call(SEXP fn, SEXP self, SEXP args) {
  if (wrong_thread()) return R_NilValue;
  int f = to_js(fn), t = to_js(self), a = args_to_js(args);
  int r = js_call(f, t, a);
  js_free(f);
  js_free(t);
  js_free(a);
  if (!r) js_error();
  return to_r(r, R_NilValue);
}

static SEXP c_new(SEXP fn, SEXP args) {
  if (wrong_thread()) return R_NilValue;
  int f = to_js(fn), a = args_to_js(args);
  int r = js_construct(f, a);
  js_free(f);
  js_free(a);
  if (!r) js_error();
  return to_r(r, R_NilValue);
}

static SEXP c_as_js(SEXP x) {
  if (wrong_thread()) return R_NilValue;
  return to_r_raw(to_js(x), R_NilValue, 1);
}

static SEXP c_as_r(SEXP x) {
  if (wrong_thread()) return R_NilValue;
  return deep_to_r(to_js(x));
}

static SEXP c_string(SEXP x) {
  if (wrong_thread()) return R_NilValue;
  int h = to_js(x);
  char* s = js_to_string(h, 1);
  js_free(h);
  SEXP r = PROTECT(Rf_ScalarString(Rf_mkCharCE(s, CE_UTF8)));
  free(s);
  UNPROTECT(1);
  return r;
}

static SEXP c_can_await(void) {
  return Rf_ScalarLogical(!wrong_thread() && js_can_suspend());
}

static SEXP c_await(SEXP x) {
  if (wrong_thread()) return R_NilValue;
  if (!js_can_suspend())
    Rf_error("js_await cannot wait here: it needs a browser with JSPI and R code that was "
             "started with evalAsync (not from a JavaScript callback); use promise$then(...)");
  int h = to_js(x);
  int r = rjs_js_await(h);
  js_free(h);
  if (!r) js_error();
  return to_r(r, R_NilValue);
}

// Before dyn.load, in code that can wait (evalAsync): the library is loaded
// asynchronously first (rjs.preload of the loader), R waits. A browser's main
// thread cannot compile a large library synchronously. Elsewhere: nothing.
EM_JS(int, js_preload, (const char* path), { return Module.rjs.add(Module.rjs.preload(Module.rjs.str(path))); });

static SEXP c_preload(SEXP path) {
  if (wrong_thread() || !js_can_suspend()) return R_NilValue;
  int h = js_preload(Rf_translateCharUTF8(STRING_ELT(path, 0)));
  int r = rjs_js_await(h);
  js_free(h);
  if (!r) js_error(); // interrupted (the promise itself never rejects)
  js_free(r);
  return R_NilValue;
}

// A value the loader put on Module.rjs (rjs.install), for rjs.R
EM_JS(int, js_internal, (const char* name), { return Module.rjs.add(Module.rjs[Module.rjs.str(name)]); });

static SEXP c_internal(SEXP name) {
  if (wrong_thread()) return R_NilValue;
  return to_r(js_internal(CHAR(STRING_ELT(name, 0))), R_NilValue);
}

#ifdef __EMSCRIPTEN_PTHREADS__
static void* thread_sum(void* arg) {
  double* v = arg; // v[0]: n, v[1]: the result
  for (int i = 1; i <= (int)v[0]; i++) v[1] += i;
  return NULL;
}
#endif

// For the tests: n threads, each adds up 1..1000; the sum of their results.
// NA in the build without threads.
static SEXP c_thread_test(SEXP n) {
#ifdef __EMSCRIPTEN_PTHREADS__
  int count = Rf_asInteger(n);
  pthread_t* threads = (pthread_t*)R_alloc(count, sizeof(pthread_t));
  double* data = (double*)R_alloc(2 * count, sizeof(double));
  double total = 0;
  int started = 0;
  for (; started < count; started++) {
    data[2 * started] = 1000;
    data[2 * started + 1] = 0;
    if (pthread_create(&threads[started], NULL, thread_sum, &data[2 * started])) break;
  }
  for (int i = 0; i < started; i++) {
    pthread_join(threads[i], NULL);
    total += data[2 * i + 1];
  }
  if (started < count) Rf_error("cannot start thread %d (the thread pool is too small)", started + 1);
  return Rf_ScalarReal(total);
#else
  return Rf_ScalarReal(NA_REAL);
#endif
}

static const R_CallMethodDef routines[] = {
    {"rjs_setup", (DL_FUNC)c_setup, 2},
    {"rjs_global", (DL_FUNC)c_global, 0},
    {"rjs_get", (DL_FUNC)c_get, 2},
    {"rjs_set", (DL_FUNC)c_set, 3},
    {"rjs_call", (DL_FUNC)c_call, 3},
    {"rjs_new", (DL_FUNC)c_new, 2},
    {"rjs_as_js", (DL_FUNC)c_as_js, 1},
    {"rjs_as_r", (DL_FUNC)c_as_r, 1},
    {"rjs_string", (DL_FUNC)c_string, 1},
    {"rjs_can_await", (DL_FUNC)c_can_await, 0},
    {"rjs_await", (DL_FUNC)c_await, 1},
    {"rjs_preload", (DL_FUNC)c_preload, 1},
    {"rjs_internal", (DL_FUNC)c_internal, 1},
    {"rjs_thread_test", (DL_FUNC)c_thread_test, 1},
    {NULL, NULL, 0}};

// ---------------------------------------------------------------------------
// JavaScript -> R
// ---------------------------------------------------------------------------
typedef struct {
  SEXP fn;
  int args;
  int result;
} call_t;

// A direct call from the main module into libR.so goes through a JavaScript
// stub (emscripten binds it lazily), and a stack with a JavaScript frame
// cannot be suspended (js_await). A call through a function pointer is a
// plain wasm call: the three R functions that are on the stack while R code
// runs are called this way.
static SEXP (*volatile r_eval)(SEXP, SEXP) = Rf_eval;
static Rboolean (*volatile r_toplevel_exec)(void (*)(void*), void*) = R_ToplevelExec;
static SEXP (*volatile r_try_catch_error)(SEXP (*)(void*), void*, SEXP (*)(SEXP, void*), void*) = R_tryCatchError;

static SEXP call_body(void* data) {
  call_t* c = data;
  int n = js_length(c->args);
  SEXP call = PROTECT(Rf_lcons(c->fn, R_NilValue));
  SEXP tail = call;
  for (int i = 0; i < n; i++) {
    // quoted: an argument may be a symbol or a call that came back from JavaScript
    SEXP arg = PROTECT(to_r(js_index(c->args, i), R_NilValue));
    SETCDR(tail, Rf_cons(Rf_lang2(R_QuoteSymbol, arg), R_NilValue));
    UNPROTECT(1);
    tail = CDR(tail);
  }
  SEXP value = PROTECT(r_eval(call, R_GlobalEnv));
  c->result = to_js(value);
  UNPROTECT(2);
  return R_NilValue;
}

static SEXP call_error(SEXP condition, void* data) {
  SEXP call = PROTECT(Rf_lang2(Rf_install("conditionMessage"), condition));
  SEXP message = PROTECT(Rf_eval(call, R_BaseEnv));
  js_set_error(Rf_translateCharUTF8(STRING_ELT(message, 0)));
  UNPROTECT(2);
  return R_NilValue;
}

static void call_top(void* data) {
  r_try_catch_error(call_body, data, call_error, data);
}

// Calls the R function `fn` with the elements of the JavaScript array `args`.
// Returns the handle of the converted result, or 0 (error in rjs.error).
EMSCRIPTEN_KEEPALIVE int rjs_call(SEXP fn, int args) {
  if (wrong_thread()) return 0;
  call_t c = {fn, args, 0};
  if (!r_toplevel_exec(call_top, &c) && !c.result) js_set_error("R jumped to the top level");
  return c.result;
}

// JavaScript no longer holds this R value
EMSCRIPTEN_KEEPALIVE void rjs_release(SEXP x) {
  if (!wrong_thread()) R_ReleaseObject(x);
}

static int read_console(const char* prompt, unsigned char* buf, int len, int history) {
  return 0; // no input (the default would be the browser's prompt())
}

static void source_api(void* data) {
  // sys.source("/rjs/rjs.R", attach(NULL, 2L, "rjs"))
  SEXP env = PROTECT(Rf_lang4(Rf_install("attach"), R_NilValue, Rf_ScalarInteger(2), Rf_mkString("rjs")));
  SEXP call = PROTECT(Rf_lang3(Rf_install("sys.source"), Rf_mkString("/rjs/rjs.R"), env));
  Rf_eval(call, R_GlobalEnv);
  UNPROTECT(2);
  *(int*)data = 1;
}

// Starts R (R_HOME must be set). Returns 1, or 0 if the R side did not load.
EMSCRIPTEN_KEEPALIVE int rjs_init(void) {
  char* argv[] = {"R", "--vanilla", "--no-echo"};
  r_thread = pthread_self();
  js_init();
  R_SignalHandlers = 0;
  Rf_initialize_R(sizeof(argv) / sizeof(argv[0]), argv);
  R_CStackLimit = (uintptr_t)-1; // no stack check: R is entered at any depth
  R_Interactive = FALSE;
  ptr_R_ReadConsole = read_console;
  setup_Rmainloop();
  R_registerRoutines(R_getEmbeddingDllInfo(), NULL, routines, NULL, NULL);
  int ok = 0;
  R_ToplevelExec(source_api, &ok);
  return ok;
}
