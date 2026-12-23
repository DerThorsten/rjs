"""Serve the project folder (or another one) for the demo and the tests.

    python tests/serve.py [port] [folder]

Sends the two headers that make a page cross-origin isolated, which the
threaded runtime needs (SharedArrayBuffer).
"""

import functools
import http.server
import sys
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, ".wasm": "application/wasm", ".js": "text/javascript", ".mjs": "text/javascript"}

    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, *args):
        pass


def start(port=0, folder=ROOT):
    """Start the server in a thread; returns (server, base url)."""
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), functools.partial(Handler, directory=str(folder)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_address[1]}"


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8123
    folder = Path(sys.argv[2]).resolve() if len(sys.argv) > 2 else ROOT
    server, url = start(port, folder)
    print(f"serving {folder}: {url}/demo/")
    try:
        threading.Event().wait()
    except KeyboardInterrupt:
        pass
