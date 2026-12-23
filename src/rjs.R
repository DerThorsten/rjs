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
js_new <- function(f, ...) .c("rjs_new", f, list(...))

# R value -> JavaScript value that stays in JavaScript (array, object, function)
as_js <- function(x) .c("rjs_as_js", x)

# JavaScript arrays and plain objects -> R vectors and lists, all the way down
as_r <- function(x) .c("rjs_as_r", x)

# wait for a promise, return its value (a rejection is an R error)
js_await <- function(promise) .c("rjs_await", promise)

# can js_await wait right now?
js_can_await <- function() .c("rjs_can_await")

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
