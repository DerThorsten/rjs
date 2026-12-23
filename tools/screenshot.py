"""Take the screenshot of the demo for the README: python tools/screenshot.py (needs site/)."""

import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tests"))
from serve import start  # noqa: E402

server, base = start()
with sync_playwright() as p:
    browser = p.chromium.launch()
    page = browser.new_page(viewport={"width": 1200, "height": 700})
    page.goto(f"{base}/site/index.html")
    page.wait_for_function("window.demo && window.demo.ready", timeout=120_000)
    page.select_option("#examples", "density")
    time.sleep(1.5)
    (ROOT / "docs").mkdir(exist_ok=True)
    page.screenshot(path=str(ROOT / "docs" / "screenshot.png"))
    browser.close()
server.shutdown()
