// R in a web worker (a module worker), for the demo page with ?worker: the
// page keeps the editor and the output and sends {id, call, args}; the answer
// is {id, result} or {id, error}. R's output goes back as {print: [line, kind]}.
// R draws on the page's canvas: an OffscreenCanvas, here `js$canvas`.
import { dispatchCanvasEvent, trackStarted } from "./worker-canvas.js";

let R, canvas, reset;
const print = (kind) => (line) => self.postMessage({ print: [line, kind] });

const calls = {
  async start({ rjs, env, threads, canvas: offscreen }) {
    const { createRjs } = await import(rjs);
    R = await createRjs({ env, threads, stdout: print(""), stderr: print("stderr") });
    canvas = self.canvas = offscreen;
    // the examples of the page ask the document for the canvas
    self.document = { getElementById: (id) => (id === "canvas" ? canvas : null) };
    reset = trackStarted(self, R.isR);
    return { jspi: R.jspi, version: R.eval("paste(R.version$major, R.version$minor, sep = '.')"), installed: R.installed.length };
  },
  // (the value of the code stays here: an R function cannot be sent)
  // (sync: with R.eval, where R cannot wait; for the tests)
  async run({ code, sync }) {
    R.interrupt();
    reset();
    sync ? R.eval(code) : await R.evalAsync(code);
  },
  async install({ specs, load }) {
    const added = await R.install(specs, { log: print("stderr"), load });
    return { added: added.length, installed: R.installed.length };
  },
  event: (fields) => canvas && dispatchCanvasEvent(canvas, fields),
  // for the tests: a pixel of the canvas
  pixel: ({ x, y }) => Array.from(canvas.getContext("2d").getImageData(x, y, 1, 1).data),
};

self.onmessage = async ({ data: { id, call, args } }) => {
  try {
    self.postMessage({ id, result: await calls[call](args) });
  } catch (error) {
    self.postMessage({ id, error: String(error?.message ?? error) });
  }
};
