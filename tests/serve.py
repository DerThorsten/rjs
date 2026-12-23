"""Serve the project folder (or another one) for the demo and the tests.

    python tests/serve.py [port] [folder] [--plain]

Sends the two headers that make a page cross-origin isolated, which the
threaded runtime needs (SharedArrayBuffer). --plain: without them, as GitHub
Pages does.
"""

import functools
import http.server
import sys
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, ".wasm": "application/wasm", ".js": "text/javascript", ".mjs": "text/javascript"}
    isolated = True

    def end_headers(self):
        if self.isolated:
            self.send_header("Cross-Origin-Opener-Policy", "same-origin")
            self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, *args):
        pass


def start(port=0, folder=ROOT, isolated=True):
    """Start the server in a thread; returns (server, base url)."""
    handler = type("Handler", (Handler,), {"isolated": isolated})
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), functools.partial(handler, directory=str(folder)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_address[1]}"


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    port = int(args[0]) if args else 8123
    folder = Path(args[1]).resolve() if len(args) > 1 else ROOT
    server, url = start(port, folder, "--plain" not in sys.argv)
    print(f"serving {folder}: {url}/")
    try:
        threading.Event().wait()
    except KeyboardInterrupt:
        pass
