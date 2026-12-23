/*
  ブラウザの中でPythonを動かす裏方(Web Worker)。
  作問は1問に数秒かかることがあるので、画面が固まらないよう、ここで実行する。
  起動の中身は py-boot.js(画面内で起動するときと共通)。

  画面とのやり取り:
    画面 → ここ : {id, fn, args}   web_bridge.py の関数名と引数
    ここ → 画面 : {id, ok, result} または {id, ok:false, error}
    起動中は {type:"progress", text}、準備ができたら {type:"ready", ...}、
    失敗したら {type:"fatal", error} を送る。
    保存領域への書き戻しが終わるたびに {type:"save", error} を送る(できたらerrorはnull)
*/

function progress(text) { postMessage({ type: "progress", text }); }

let engine = null;

async function boot() {
  const started = performance.now();
  progress("1/4 Pyodideの起動用スクリプトを読み込み中");
  importScripts("py-boot.js" + self.location.search);   //版番号(?v=…)を引き継ぐ(app.jsのVERSION_QUERYを参照)
  importScripts(YGEN_PYODIDE_URL + "pyodide.js");
  engine = await ygenBootPython(progress, self.location.href, (error) => postMessage({ type: "save", error }));
  postMessage({
    type: "ready",
    totalSeconds: (performance.now() - started) / 1000,
    python: engine.python,
    pyodide: engine.pyodide,
    persistent: engine.persistent,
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
    const result = await ygenCall(engine, fn, args);
    postMessage({ id, ok: true, result });
  } catch (error) {
    postMessage({ id, ok: false, error: String(error && error.message ? error.message : error) });
  }
};
