"""The tests in headless chromium: the bridge (tests/cases.js in
tests/page.html) and the demo page (site/index.html).

    python tests/test_browser.py [--threads] [--demo-url URL] [-v]

--threads: the threaded runtime (env/r-env.mt.tar.gz).
--plain: only the demo test, on a server that does not send the headers for
cross-origin isolation (as GitHub Pages): with --threads the page's service
worker (demo/coi.js) must add them.
--demo-url: only the demo test, against a deployed page.
"""

import sys
import time

from playwright.sync_api import sync_playwright

from serve import start

TIMEOUT = 180_000


class Checks:
    def __init__(self, label):
        self.label, self.passed, self.failed = label, 0, 0

    def check(self, name, ok, detail=""):
        self.passed += bool(ok)
        self.failed += not ok
        if not ok or "-v" in sys.argv:
            print(f"{'ok  ' if ok else 'FAIL'} [{self.label}] {name}{'' if ok else ': ' + str(detail)}", flush=True)


def bridge(page, base, threads, checks, query="bridge"):
    """tests/cases.js, or with query="install" tests/install.js (R.install: downloads from the channel)"""
    page.goto(f"{base}/tests/page.html?{query}{'&threads' if threads else ''}")
    page.wait_for_function("window.results", timeout=TIMEOUT)
    results = page.evaluate("window.results")
    if "fatal" in results:
        checks.check("R starts", False, results["fatal"])
        return
    for r in results["results"]:
        checks.check(r["name"] + (f" ({r['note']})" if r.get("note") else ""), r["ok"], r.get("error"))
    print(f"     jspi: {results['jspi']}")


def demo(page, url, threads, checks):
    canvas = "document.getElementById('canvas').toDataURL()"
    output = "document.getElementById('output').textContent"
    blank = page.evaluate("(() => { const c = document.createElement('canvas'); c.width = 480; c.height = 360; return c.toDataURL(); })()")

    def run(code):
        page.evaluate("code => window.demo.setCode(code)", code)
        page.click("#run")

    def wait_output(text, timeout=20_000):
        try:
            page.wait_for_function(f"{output}.includes({text!r})", timeout=timeout)
            return True
        except Exception:
            return False

    page.goto(url + ("?threads=1" if threads else ""))
    page.wait_for_function("window.demo && window.demo.ready", timeout=TIMEOUT)
    status = page.inner_text("#status")
    print(f"     status: {status}")
    checks.check("status line", "ready" in status and f"threads: {'yes' if threads else 'no'}" in status, status)
    checks.check("editor is CodeMirror", page.evaluate("!!document.querySelector('#editor .cm-editor')"))

    # the first example ran at start
    checks.check("static drawing: prints", wait_output("largest value"), page.evaluate(output))
    checks.check("static drawing: canvas drawn", page.evaluate(canvas) != blank)

    # code typed into the editor, Run button
    run('ctx <- js$document$getElementById("canvas")$getContext("2d")\nctx$fillStyle <- "rgb(255, 0, 0)"\nctx$fillRect(0, 0, 480, 360)\nprint("typed code ran")')
    checks.check("run: prints", wait_output("typed code ran"), page.evaluate(output))
    pixel = page.evaluate("Array.from(document.getElementById('canvas').getContext('2d').getImageData(10, 10, 1, 1).data)")
    checks.check("run: pixel is red", pixel == [255, 0, 0, 255], pixel)

    # animation, then Stop
    page.select_option("#examples", "animation")
    checks.check("animation: starts", wait_output("animating"))
    first = page.evaluate(canvas)
    time.sleep(0.5)
    second = page.evaluate(canvas)
    checks.check("animation: canvas changes", first != second)
    page.click("#stop")
    time.sleep(0.2)
    first = page.evaluate(canvas)
    time.sleep(0.5)
    checks.check("stop: canvas no longer changes", first == page.evaluate(canvas))
    checks.check("stop: canvas cleared", first == blank)

    # mouse
    page.select_option("#examples", "mouse")
    time.sleep(0.5)
    before = page.evaluate(canvas)
    box = page.locator("#canvas").bounding_box()
    for i in range(10):
        page.mouse.move(box["x"] + 50 + 20 * i, box["y"] + 100 + 10 * i)
    checks.check("mouse: moving paints", before != page.evaluate(canvas))
    page.mouse.click(box["x"] + 100, box["y"] + 100)
    checks.check("mouse: click handled in R", wait_output("cleared (click 1"), page.evaluate(output))
    # a new run removes the listeners of the one before
    run('cat("no listeners now\\n")')
    wait_output("no listeners now")
    page.mouse.click(box["x"] + 100, box["y"] + 100)
    time.sleep(0.3)
    checks.check("run: listeners of the last run are gone", "cleared" not in page.evaluate(output), page.evaluate(output))

    # errors
    run('f <- function() stop("this is a readable error")\nf()')
    checks.check("error: R's message", wait_output("this is a readable error"), page.evaluate(output))
    checks.check("error: shown as error", page.evaluate("!!document.querySelector('#output .error')"))
    run("x <- (1 +")
    checks.check("error: syntax error", wait_output("unexpected"), page.evaluate(output))
    run('js$document$nope$nothing()')
    checks.check("error: JavaScript side", wait_output("non-function"), page.evaluate(output))

    # density (stats)
    page.select_option("#examples", "density")
    checks.check("density: prints a summary", wait_output("Median"), page.evaluate(output))

    # conda packages installed in the page (R.install, mambajs), then used
    page.select_option("#examples", "packages: dplyr")
    checks.check("packages: dplyr is installed and used", wait_output("A tibble: 3", TIMEOUT), page.evaluate(output))
    log = page.evaluate(output)
    checks.check("packages: the log of the install is shown", "r-dplyr 1." in log and "shared libraries loaded" in log, log)
    print("     " + "\n     ".join(line for line in log.splitlines() if line.startswith(("solved", "done"))))
    checks.check("packages: status line", "conda packages" in page.inner_text("#status"), page.inner_text("#status"))
    page.select_option("#examples", "packages: ggplot2")
    checks.check("packages: ggplot2 is installed and draws", wait_output("characters of SVG", TIMEOUT), page.evaluate(output))
    checks.check("packages: the browser paints the plot", wait_output("the plot is on the canvas"), page.evaluate(output))
    print("     " + "\n     ".join(line for line in page.evaluate(output).splitlines() if line.startswith(("solved", "done"))))
    corner = "Array.from(document.getElementById('canvas').getContext('2d').getImageData(1, 1, 1, 1).data)"
    try:
        page.wait_for_function(f"{corner}.join() === '255,255,255,255'", timeout=20_000)
    except Exception:
        pass
    checks.check("packages: the plot is on the canvas", page.evaluate(corner) == [255, 255, 255, 255], page.evaluate(corner))
    page.fill("#packages", "r-this-package-does-not-exist")
    page.click("#install")
    checks.check("packages: an unknown package is an error", wait_output("Error:", 60_000), page.evaluate(output))
    names = page.evaluate("Array.from(document.getElementById('examples').options, (o) => o.value)")
    checks.check("examples: the long computation is not offered on the page", "long computation" not in names, names)
    if page.evaluate("window.demo.R.jspi"):
        run('rjs_install("stringi")\nlibrary(stringi)\ncat(stri_reverse("R dellatsni"), "\\n")')
        checks.check("packages: rjs_install in R code, then library()", wait_output("installed R", TIMEOUT), page.evaluate(output))
        run('rjs_install("this-package-does-not-exist")')
        checks.check("packages: rjs_install of an unknown package is an R error", wait_output("Error:", 60_000), page.evaluate(output))
    message = page.evaluate("(() => { try { window.demo.R.eval('rjs_install(\"stringi\")'); return 'no error'; } catch (e) { return e.message; } })()")
    checks.check("packages: rjs_install in eval says that it needs evalAsync", "evalAsync" in message, message)

    # async
    if page.evaluate("window.demo.R.jspi"):
        page.select_option("#examples", "async: await")
        checks.check("await: fetch", wait_output("fetched: @derthorsten/rjs"), page.evaluate(output))
        first = page.evaluate(canvas)
        time.sleep(0.5)
        checks.check("await: loop draws while the page lives", first != page.evaluate(canvas))
        page.click("#stop")
        time.sleep(0.3)
        run('cat("after the stop\\n")')
        checks.check("await: stopped, next run works", wait_output("after the stop"), page.evaluate(output))
    else:
        print("     no JSPI in this browser: await example not run")


def worker(page, url, threads, checks):
    """The demo with R in a web worker (?worker=1): it draws on an OffscreenCanvas, the page sends the input events."""
    output = "document.getElementById('output').textContent"
    background = [17, 17, 17, 255]

    def run(code):
        page.evaluate("code => window.demo.setCode(code)", code)
        page.click("#run")

    def wait_output(text, timeout=20_000):
        try:
            page.wait_for_function(f"{output}.includes({text!r})", timeout=timeout)
            return True
        except Exception:
            return False

    def pixel(x, y):  # asked from the worker by a message
        return page.evaluate("([x, y]) => window.demo.pixel(x, y)", [x, y])

    def wait_pixel(x, y, differs_from):
        for _ in range(50):
            if pixel(x, y) != differs_from:
                return True
            time.sleep(0.1)
        return False

    page.goto(url + "?worker=1" + ("&threads=1" if threads else ""))
    page.wait_for_function("window.demo && window.demo.ready", timeout=TIMEOUT)
    status = page.inner_text("#status")
    print(f"     status: {status}")
    checks.check("worker: status line", "in a worker" in status and f"threads: {'yes' if threads else 'no'}" in status, status)
    jspi = "await (JSPI): yes" in status

    checks.check("worker: the first example prints", wait_output("largest value"), page.evaluate(output))
    checks.check("worker: and draws", pixel(2, 2) == background, pixel(2, 2))
    run('ctx <- js$canvas$getContext("2d")\nctx$fillStyle <- "rgb(255, 0, 0)"\nctx$fillRect(0, 0, 480, 360)\nprint(class(js$canvas))\nprint("typed code ran")')
    checks.check("worker: typed code prints", wait_output("typed code ran"), page.evaluate(output))
    checks.check("worker: pixel is red", pixel(10, 10) == [255, 0, 0, 255], pixel(10, 10))
    if threads:
        run('cat("threads sum", .c("rjs_thread_test", 4L), "\\n")')
        checks.check("worker: R starts threads (the worker is R's thread)", wait_output("threads sum 2002000"), page.evaluate(output))

    # input events of the page's canvas reach R's listeners
    page.select_option("#examples", "mouse")
    time.sleep(0.5)
    wait_pixel(150, 120, [255, 0, 0, 255])
    box = page.locator("#canvas").bounding_box()
    scale = box["width"] / 480
    for i in range(6):
        page.mouse.move(box["x"] + (100 + 10 * i) * scale, box["y"] + 120 * scale)
    checks.check("worker: moving the mouse paints", wait_pixel(150, 120, background), pixel(150, 120))
    page.mouse.click(box["x"] + 100 * scale, box["y"] + 100 * scale)
    checks.check("worker: click handled in R", wait_output("cleared (click 1"), page.evaluate(output))

    # a long computation in R: the page goes on
    page.select_option("#examples", "long computation")
    time.sleep(0.3)
    frames = page.evaluate("""() => new Promise((resolve) => {
        let n = 0;
        const frame = () => (n++, requestAnimationFrame(frame));
        frame();
        setTimeout(() => resolve(n), 1500);
    })""")
    checks.check(f"worker: the page stays responsive while R works ({frames} frames in 1.5 s)", frames > 20, frames)
    checks.check("worker: the computation ends", wait_output("worked for 3 seconds"), page.evaluate(output))

    if jspi:
        page.select_option("#examples", "async: await")
        checks.check("worker: js_await (JSPI) and fetch", wait_output("fetched: @derthorsten/rjs"), page.evaluate(output))

    # conda packages (R.install runs in the worker)
    page.select_option("#examples", "packages: dplyr")
    checks.check("worker: packages are installed and used", wait_output("A tibble: 3", TIMEOUT), page.evaluate(output))
    names = page.evaluate("Array.from(document.getElementById('examples').options, (o) => o.value)")
    checks.check("worker: the example that needs an Image is not offered", "packages: ggplot2" not in names, names)
    # without JSPI (R.eval): library() loads the shared libraries synchronously
    page.evaluate("window.demo.R.install(['r-stringi'], { load: false })")
    page.evaluate("document.getElementById('output').textContent = ''")
    page.evaluate("window.demo.R.evalSync('library(stringi); cat(stri_reverse(\"cnys dedaol\"), \"\\\\n\")')")
    checks.check("worker: library() in R.eval loads synchronously", wait_output("loaded sync"), page.evaluate(output))
    if jspi:
        page.select_option("#examples", "packages: installed from R")
        checks.check("worker: rjs_install in R code, then library(ggplot2)", wait_output("points and a line", TIMEOUT), page.evaluate(output))
        print("     " + "\n     ".join(line for line in page.evaluate(output).splitlines() if line.startswith(("solved", "done"))))
        checks.check("worker: the plot is on the canvas", pixel(1, 1) == [255, 255, 255, 255], pixel(1, 1))
    # what is not there in a worker is named
    run("image <- js_new(js$Image)")
    checks.check("worker: js_new says what is not a constructor", wait_output("`js$Image` is not a JavaScript function"), page.evaluate(output))

    # Stop ends the worker, also one that never returns
    run("repeat {}")
    time.sleep(0.5)
    page.click("#stop")
    try:
        page.wait_for_function("document.getElementById('status').textContent.startsWith('ready')", timeout=TIMEOUT)
    except Exception:
        pass
    checks.check("worker: Stop ends an endless loop, R starts again", page.inner_text("#status").startswith("ready"), page.inner_text("#status"))
    run('ctx <- js$canvas$getContext("2d")\nctx$fillStyle <- "rgb(0, 255, 0)"\nctx$fillRect(0, 0, 480, 360)\ncat("alive again\\n")')
    checks.check("worker: the new R runs code", wait_output("alive again"), page.evaluate(output))
    checks.check("worker: and draws on the new canvas", pixel(10, 10) == [0, 255, 0, 255], pixel(10, 10))


def visit(browser, url, query, checks):
    """What a visitor does, in a new profile (no cache, no service worker): every example, Run again, Stop.
    An uncaught error, a console error, a failed request or an error in the output fails."""
    label = f"visit {query or '(default)'}"
    context = browser.new_context()
    page = context.new_page()
    problems = []
    page.on("pageerror", lambda error: problems.append(f"uncaught: {error}"))
    page.on("console", lambda message: message.type == "error" and problems.append(f"console: {message.text}"))
    page.on("requestfailed", lambda request: problems.append(f"request failed: {request.url} {request.failure}"))
    page.on("response", lambda response: response.status >= 400 and problems.append(f"{response.status}: {response.url}"))

    def wait_run(before, seconds):
        try:
            page.wait_for_function(f"(window.demo.finished ?? 0) > {before}", timeout=seconds * 1000)
            return True
        except Exception:
            return False

    try:
        page.goto(url + query)
        page.wait_for_function("window.demo && window.demo.ready", timeout=TIMEOUT)
        wait_run(0, 30)
        for name in page.evaluate("Array.from(document.getElementById('examples').options, (o) => o.value)"):
            ends = name != "async: await"  # (that one runs until Stop)
            before = page.evaluate("window.demo.finished ?? 0")
            page.select_option("#examples", name)
            ran = wait_run(before, 180 if name.startswith("packages") else 30) or not ends
            before = page.evaluate("window.demo.finished ?? 0")
            page.click("#run")
            again = wait_run(before, 30) or not ends
            time.sleep(1 if ends else 3)
            errors = page.evaluate("Array.from(document.querySelectorAll('#output .error'), (e) => e.textContent)")
            text = page.evaluate("document.getElementById('output').textContent")
            checks.check(f"{label}: example '{name}', and Run again", ran and again and not errors, errors or text[-300:])
            page.click("#stop")
            page.wait_for_function("!document.getElementById('run').disabled", timeout=TIMEOUT)
        checks.check(f"{label}: no uncaught error, console error or failed request", not problems, "\n".join(problems[:20]))
    except Exception as error:  # noqa: BLE001
        checks.check(f"{label}: the visit", False, f"{error}\n" + "\n".join(problems[:20]))
    context.close()


def main():
    threads = "--threads" in sys.argv
    demo_url = sys.argv[sys.argv.index("--demo-url") + 1] if "--demo-url" in sys.argv else None
    checks = Checks(("threads" if threads else "no threads") + (", deployed" if demo_url else ""))
    plain = "--plain" in sys.argv
    server, base = start(isolated=not plain)
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page()
        page.on("pageerror", lambda error: print(f"     [page error] {error}"))
        try:
            if not demo_url and not plain:
                bridge(page, base, threads, checks)
                bridge(page, base, threads, checks, "install")
            demo(page, demo_url or f"{base}/site/index.html", threads, checks)
            worker(page, demo_url or f"{base}/site/index.html", threads, checks)
            for query in ("?threads=1", "?threads=1&worker=1") if threads else ("", "?worker=1"):
                visit(browser, demo_url or f"{base}/site/index.html", query, checks)
        finally:
            browser.close()
            server.shutdown()
    print(f"browser ({checks.label}): {checks.passed} passed, {checks.failed} failed")
    sys.exit(1 if checks.failed else 0)


if __name__ == "__main__":
    main()
