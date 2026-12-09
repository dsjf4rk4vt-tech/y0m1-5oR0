/*
  ブラウザの中でPythonを動かす裏方(Web Worker)。
  作問は1問に数秒かかることがあるので、画面が固まらないよう、ここで実行する。

  画面(index.html)とのやり取り:
    画面 → ここ : {id, fn, args}   web_bridge.py の関数名と引数
    ここ → 画面 : {id, ok, result} または {id, ok:false, error}
    準備ができたら {type:"ready", ...}、準備に失敗したら {type:"fatal", error} を送る
*/

const PYODIDE_VERSION = "0.27.7";
const PYODIDE_URL = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;
const PY_FILES = [
  "problem_metrics.py",
  "problem_generator.py",
  "number_reading.py",
  "speech_engine.py",
  "web_bridge.py",
];
const PY_HOME = "/home/pyodide/ygen";

let bridge = null;

async function boot() {
  const started = performance.now();
  importScripts(PYODIDE_URL + "pyodide.js");
  const pyodide = await loadPyodide({ indexURL: PYODIDE_URL });
  const pyodideLoaded = performance.now();

  //Pythonファイルを、ブラウザ内の仮のフォルダに置いてから読み込む
  pyodide.FS.mkdirTree(PY_HOME);
  for (const name of PY_FILES) {
    const response = await fetch(new URL("py/" + name, self.location.href), { cache: "no-cache" });
    if (!response.ok) throw new Error(`${name} を読み込めませんでした(${response.status})`);
    pyodide.FS.writeFile(`${PY_HOME}/${name}`, await response.text());
  }
  pyodide.runPython(`import sys\nsys.path.insert(0, "${PY_HOME}")`);
  bridge = pyodide.pyimport("web_bridge");

  postMessage({
    type: "ready",
    pyodideSeconds: (pyodideLoaded - started) / 1000,
    totalSeconds: (performance.now() - started) / 1000,
    python: bridge.python_version(),
    pyodide: PYODIDE_VERSION,
  });
}

const ready = boot().catch((error) => {
  postMessage({ type: "fatal", error: String(error && error.message ? error.message : error) });
  throw error;
});

self.onmessage = async (event) => {
  const { id, fn, args } = event.data;
  try {
    await ready;
    if (typeof bridge[fn] !== "function") throw new Error(`関数 ${fn} がありません`);
    const result = bridge[fn](...args);
    postMessage({ id, ok: true, result });
  } catch (error) {
    postMessage({ id, ok: false, error: String(error && error.message ? error.message : error) });
  }
};
