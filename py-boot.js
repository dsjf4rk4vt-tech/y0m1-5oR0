/*
  ブラウザの中でPython(Pyodide)を起動する共通部分。
  Worker(worker.js)からも、Workerが使えないときの画面内の起動(app.js)からも使う。

  Pythonのファイルは /home/pyodide/ygen に置く。このフォルダはブラウザ内の保存領域
  (IndexedDB)につないでおくので、records_store.pyなどが書いた記録・設定のファイルは、
  ページを閉じても次に開いたときに残っている。
  保存領域への書き戻しは自動では行われないため、書き込みのあとに persist() を呼ぶ。
*/

const YGEN_PYODIDE_VERSION = "0.27.7";
const YGEN_PYODIDE_URL = `https://cdn.jsdelivr.net/pyodide/v${YGEN_PYODIDE_VERSION}/full/`;
const YGEN_PY_HOME = "/home/pyodide/ygen";
const YGEN_PY_FILES = [
  "problem_metrics.py",
  "favorites_store.py",
  "problem_generator.py",
  "problem_scales.py",
  "number_reading.py",
  "speech_engine.py",
  "condition_rows.py",
  "records_store.py",
  "records_search.py",
  "app_settings.py",
  "export_state.py",
  "web_bridge.py",
];

//web_bridge.pyの関数のうち、ファイルを書き換えるもの(呼んだあとに保存領域へ書き戻す)
const YGEN_WRITING_FUNCTIONS = new Set([
  "generate_and_save", "update_memo", "update_record_name_and_tags",
  "delete_record", "import_files", "save_settings",
  //読み上げ: 再生時間の記録と、補正値(settings.json)の保存
  "finish_reading", "save_speech_state", "measure_rate_curve_and_save",
  "clear_rate_curve_and_save", "reset_timing_model_and_save",
  //お気に入り
  "toggle_favorite", "remove_favorite", "update_favorite_name_and_tags", "update_favorite_memo",
  //元に戻す・書き出し済みの記録
  "restore_record", "restore_favorite", "restore_voice_calibration", "mark_exported",
  //繰り上がりの目盛り(測った結果をcarry_scales.jsonに覚える)
  "measure_carry_scale",
]);

/*
  progress(text): 今の段階を知らせる関数
  baseUrl: py/ フォルダを探す基準のURL
  戻り値: {bridge, persistent, persist, python, pyodide}
*/
async function ygenBootPython(progress, baseUrl) {
  progress("2/4 Python本体(数MB)をダウンロードして起動中");
  const pyodide = await loadPyodide({ indexURL: YGEN_PYODIDE_URL });
  const FS = pyodide.FS;

  //保存領域への書き戻しは同時に2つ走らせると警告になるので、順番に並べる
  let syncChain = Promise.resolve();
  const syncfs = (populate) => {
    syncChain = syncChain.then(() => new Promise((ok, ng) => FS.syncfs(populate, (e) => (e ? ng(e) : ok()))));
    return syncChain;
  };

  progress("3/4 保存済みの記録とPythonファイルを読み込み中");
  FS.mkdirTree(YGEN_PY_HOME);
  let persistent = false;
  try {
    FS.mount(FS.filesystems.IDBFS, {}, YGEN_PY_HOME);
    await syncfs(true);
    persistent = true;
  } catch (error) {
    //保存領域が使えない(プライベートウィンドウなど)ときも、保存なしで動き続ける
    console.warn("ブラウザ内の保存領域を使えません。記録はページを閉じると消えます:", error);
  }

  for (const name of YGEN_PY_FILES) {
    const response = await fetch(new URL("py/" + name, baseUrl), { cache: "no-cache" });
    if (!response.ok) throw new Error(`${name} を読み込めませんでした(${response.status})`);
    FS.writeFile(`${YGEN_PY_HOME}/${name}`, await response.text());
  }

  progress("4/4 作問ロジックを準備中");
  pyodide.runPython(`import sys\nsys.path.insert(0, "${YGEN_PY_HOME}")`);
  const bridge = pyodide.pyimport("web_bridge");

  const persist = () => (persistent ? syncfs(false) : Promise.resolve());
  await persist();

  return { bridge, persistent, persist, python: bridge.python_version(), pyodide: YGEN_PYODIDE_VERSION };
}

//web_bridge.pyの関数を1つ呼び、書き換えた場合は保存領域へ書き戻す
async function ygenCall(engine, fn, args) {
  if (typeof engine.bridge[fn] !== "function") throw new Error(`関数 ${fn} がありません`);
  let result = engine.bridge[fn](...args);
  if (result && typeof result.toJs === "function") {
    const converted = result.toJs();
    result.destroy();
    result = converted;
  }
  if (YGEN_WRITING_FUNCTIONS.has(fn)) await engine.persist();
  return result;
}
