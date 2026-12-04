// ─── Browser engine for app.py ────────────────────────────────────────────────
// Netlify serves this site as static files, so there is no Flask server to
// talk to. Instead this Web Worker loads Pyodide (CPython compiled to
// WebAssembly), imports the unchanged app.py, and calls run_scraper() directly.
// The page talks to it with postMessage (see the MapchartEngine wrapper in
// index.html). Running in a worker keeps the page responsive while Python runs.

importScripts('https://cdn.jsdelivr.net/pyodide/v0.27.7/full/pyodide.js');

// Same directory app.py uses as BASE_DIR, so all of its file reads/writes
// (CSV input, newresults.csv, StateLevel.json, CountyLevel.json) land here.
const APP_DIR  = '/app';
const STUB_DIR = '/stubs';

// app.py imports Flask at module level and pandas inside run_scraper (only to
// check the CSV exists). Neither is needed in the browser, so tiny stand-ins
// let the module import and run without changes.
const FLASK_STUB = `
class Flask:
    def __init__(self, *args, **kwargs): pass
    def route(self, *args, **kwargs): return lambda f: f
    def run(self, *args, **kwargs): pass

def _unavailable(*args, **kwargs):
    raise RuntimeError("Flask is not available in the browser build")

jsonify = render_template = send_file = Response = _unavailable
request = None
`;

const PANDAS_STUB = `
def read_csv(path, *args, **kwargs):
    # Mirrors the existence check app.py relies on: raises FileNotFoundError.
    open(path, encoding="utf-8").close()
`;

// Mirrors the parameter handling of the /api/stream route.
const RUNNER = `
import json, types
import app

def browser_run(year, other_mode, shifts_raw, regions_raw, switch_colors):
    try:
        state_shifts = {k: int(v) for k, v in json.loads(shifts_raw).items() if int(v) != 0}
    except (ValueError, TypeError):
        state_shifts = {}
    try:
        region_shifts = {k: int(v) for k, v in json.loads(regions_raw).items() if int(v) != 0}
    except (ValueError, TypeError):
        region_shifts = {}

    messages = []
    app.run_scraper(year, types.SimpleNamespace(put=messages.append),
                    otherAsDem=(other_mode == "dem"), otherAsRep=(other_mode == "rep"),
                    state_shifts=state_shifts, region_shifts=region_shifts,
                    switchColors=switch_colors)
    return json.dumps(messages)
`;

const resultsCache = new Map();
let pyodidePromise = null;

async function fetchText(path) {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`Could not load ${path} (${res.status})`);
  return res.text();
}

function getPyodide(report) {
  if (!pyodidePromise) {
    pyodidePromise = (async () => {
      report('Loading Python runtime');
      const [py, appSrc, regionsSrc] = await Promise.all([
        loadPyodide(),
        fetchText('app.py'),
        fetchText('specialRegions.py'),
      ]);
      py.FS.mkdirTree(APP_DIR);
      py.FS.mkdirTree(STUB_DIR);
      py.FS.writeFile(`${APP_DIR}/app.py`, appSrc);
      py.FS.writeFile(`${APP_DIR}/specialRegions.py`, regionsSrc);
      py.FS.writeFile(`${STUB_DIR}/flask.py`, FLASK_STUB);
      py.FS.writeFile(`${STUB_DIR}/pandas.py`, PANDAS_STUB);
      py.runPython(`import sys; sys.path[:0] = ["${APP_DIR}", "${STUB_DIR}"]`);
      py.runPython(RUNNER);
      return py;
    })();
    // Allow a retry if loading failed (e.g. network hiccup).
    pyodidePromise.catch(() => { pyodidePromise = null; });
  }
  return pyodidePromise;
}

function fileExists(py, path) {
  return py.FS.analyzePath(path).exists;
}

// Fetch <year>results.csv from the site into the Python filesystem on first
// use. If it doesn't exist, nothing is written and run_scraper reports the
// usual "CSV not found" error.
async function ensureCsv(py, year, report) {
  const path = `${APP_DIR}/${year}results.csv`;
  if (fileExists(py, path)) return;
  report(`Loading ${year} results`);
  const res = await fetch(`${year}results.csv`);
  if (res.ok) py.FS.writeFile(path, new Uint8Array(await res.arrayBuffer()));
}

async function generate({ year, otherMode, stateShifts, regionShifts, switchColors }, report) {
  const cacheKey = JSON.stringify([year, otherMode, stateShifts, regionShifts, switchColors]);
  if (resultsCache.has(cacheKey)) {
    return [{ type: 'done', data: resultsCache.get(cacheKey), cached: true }];
  }

  const py = await getPyodide(report);
  await ensureCsv(py, year, report);
  report('Building map');
  const messages = JSON.parse(
    py.globals.get('browser_run')(year, otherMode, stateShifts, regionShifts, switchColors)
  );
  const done = messages.find(m => m.type === 'done');
  if (done) resultsCache.set(cacheKey, done.data);
  return messages;
}

async function upload({ name, bytes }) {
  const py = await getPyodide(() => {});
  py.FS.writeFile(`${APP_DIR}/0results.csv`, new Uint8Array(bytes));
  // Results for year 0 depended on the previous upload.
  for (const key of resultsCache.keys()) {
    if (JSON.parse(key)[0] === '0') resultsCache.delete(key);
  }
  return { message: `${name} saved as 0results.csv` };
}

async function readFile({ name }) {
  const py = await getPyodide(() => {});
  const path = `${APP_DIR}/${name}`;
  if (!fileExists(py, path)) {
    throw new Error(`No ${name} available yet. Generate an election first.`);
  }
  return { bytes: py.FS.readFile(path) };
}

const handlers = { generate, upload, readFile };

self.onmessage = async (e) => {
  const { id, action, payload } = e.data;
  const report = (message) => self.postMessage({ id, status: message });
  try {
    const result = await handlers[action](payload, report);
    self.postMessage({ id, result });
  } catch (err) {
    self.postMessage({ id, error: err.message || String(err) });
  }
};