# The R side of rjs. Sourced at start into an environment that is attached
# as "rjs". The C routines are part of the main module (src/rjs.c).
#
# A JavaScript object in R is an external pointer of class "js"; a JavaScript
# function is an R function of class c("js_function", "js") that calls it
# (`obj$method` remembers `obj` as `this`).

.c <- function(.name, ...) .Call(.name, ..., PACKAGE = "(embedding)")

.bind <- function(ref, this) {
  f <- function(...) .Call("rjs_call", ref, this, list(...), PACKAGE = "(embedding)")
  environment(f) <- list2env(list(ref = ref, this = this), parent = baseenv())
  structure(f, class = c("js_function", "js"))
}

.eval <- function(code) eval(parse(text = code), globalenv())

.c("rjs_setup", .bind, .eval)

# the JavaScript global object: js$document, js$console$log("hi")
js <- .c("rjs_global")

`$.js` <- `[[.js` <- function(x, name) .c("rjs_get", x, name)

`$<-.js` <- `[[<-.js` <- function(x, name, value) {
  .c("rjs_set", x, name, value)
  x
}

# new f(...)
js_new <- function(f, ...) {
  if (!is.function(f)) {
    stop("js_new: `", deparse(substitute(f)), "` is not a JavaScript function (it is ",
         if (is.null(f)) "undefined or null: not there in this JavaScript environment?" else class(f)[1], ")", call. = FALSE)
  }
  .c("rjs_new", f, list(...))
}

# R value -> JavaScript value that stays in JavaScript (array, object, function)
as_js <- function(x) .c("rjs_as_js", x)

# JavaScript arrays and plain objects -> R vectors and lists, all the way down
as_r <- function(x) .c("rjs_as_r", x)

# wait for a promise, return its value (a rejection is an R error)
js_await <- function(promise) .c("rjs_await", promise)

# can js_await wait right now?
js_can_await <- function() .c("rjs_can_await")

# dyn.load (library(x) of a package with compiled code) in code that can wait:
# the library is first loaded asynchronously, R waits for it as js_await does.
# A browser's main thread cannot compile a large library synchronously.
# (Here and not in the C library's dlopen: an import that suspends can only be
# called where the stack can be suspended, and dlopen is called everywhere.)
local({
  load <- dyn.load
  unlockBinding("dyn.load", baseenv())
  assign("dyn.load", function(x, ...) {
    .c("rjs_preload", path.expand(x))
    load(x, ...)
  }, envir = baseenv())
  lockBinding("dyn.load", baseenv())
})

# Installs R packages from the conda channels into this R, with what they
# need (R.install of the JavaScript API): rjs_install("ggplot2", "dplyr").
# A name is that of the R package ("ggplot2" is the conda package r-ggplot2)
# or a conda spec that starts with "r-". R waits for the downloads as
# js_await does, so this needs code started with evalAsync. Returns the
# number of conda packages that were installed.
rjs_install <- function(..., load = TRUE) {
  specs <- tolower(c(...))
  specs <- ifelse(startsWith(specs, "r-"), specs, paste0("r-", specs))
  if (!js_can_await()) {
    stop("rjs_install cannot wait here: it needs a browser with JSPI and R code that was started with ",
         "evalAsync (not from a JavaScript callback); or install with R.install() in JavaScript", call. = FALSE)
  }
  invisible(js_await(.c("rjs_internal", "install")(as_js(as.list(specs)), load)))
}

# a promise that resolves after `ms` milliseconds
js_sleep <- function(ms) js_new(js$Promise, function(resolve, reject) js$setTimeout(resolve, ms))

format.js <- as.character.js <- function(x, ...) .c("rjs_string", x)

print.js <- function(x, ...) {
  cat("<js ", format(x), ">\n", sep = "")
  invisible(x)
}

# (methods in an attached environment are not found by S3 dispatch)
for (generic in c("$", "[[", "$<-", "[[<-", "format", "as.character", "print")) {
  registerS3method(generic, "js", get(paste0(generic, ".js")), envir = baseenv())
}
rm(generic)

# warnings are printed when they happen (there is no top-level prompt)
options(warn = 1)
