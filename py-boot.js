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
  "import_check.py",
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

//保存領域への書き戻しがこの秒数たっても終わらなければ、失敗とみなす(終わりの知らせが来ないまま止まるのを防ぐ)
const YGEN_SAVE_TIMEOUT_SECONDS = 30;

/*
  progress(text): 今の段階を知らせる関数
  baseUrl: py/ フォルダを探す基準のURL
  onSave(error): 保存領域への書き戻しが終わるたびに呼ぶ関数。できたらnull、できなかったら理由の文字を渡す
  戻り値: {bridge, persistent, persist, python, pyodide}
*/
async function ygenBootPython(progress, baseUrl, onSave = () => {}) {
  progress("2/4 Python本体(数MB)をダウンロードして起動中");
  const pyodide = await loadPyodide({ indexURL: YGEN_PYODIDE_URL });
  const FS = pyodide.FS;

  //保存領域とのやり取りは同時に2つ走らせると警告になるので、順番に並べる。
  //前の回が失敗していても、次の回は新しく試す(1回の失敗で、そのあとずっと保存できなくなるのを防ぐ)
  let syncChain = Promise.resolve();
  const enqueue = (job) => {
    syncChain = syncChain.catch(() => {}).then(job);
    return syncChain;
  };
  const syncfs = (populate) => new Promise((ok, ng) => FS.syncfs(populate, (e) => (e ? ng(e) : ok())));

  //保存領域とのつながりを捨てる(次に使うときに、つなぎ直す)。つながりが切れたまま使い続けるのを防ぐ
  const dropConnection = () => {
    const connections = FS.filesystems.IDBFS.dbs;
    const db = connections && connections[YGEN_PY_HOME];
    if (!db) return;
    delete connections[YGEN_PY_HOME];
    try { db.close(); } catch (e) { /* もう閉じている */ }
  };

  const saveOnce = () => {
    let timer;
    const timeout = new Promise((_, ng) => { timer = setTimeout(() => ng(new Error("保存が終わりませんでした")), YGEN_SAVE_TIMEOUT_SECONDS * 1000); });
    return Promise.race([syncfs(false), timeout]).finally(() => clearTimeout(timer));
  };

  progress("3/4 保存済みの記録とPythonファイルを読み込み中");
  FS.mkdirTree(YGEN_PY_HOME);
  let persistent = false;
  try {
    FS.mount(FS.filesystems.IDBFS, {}, YGEN_PY_HOME);
    await enqueue(() => syncfs(true));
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

  //保存領域へ書き戻す。失敗したら、つなぎ直してもう1回だけ試す
  //(試し直すまでを、順番の1回ぶんにまとめる。つなぎ直す途中のものを、次の回が使わないように)。
  //それでもだめならonSaveで知らせる(エラーにはしない。Pythonの中では書けていて、次に書き戻せたときにまとめて残る)
  const persist = () => (!persistent ? Promise.resolve() : enqueue(async () => {
    try {
      try {
        await saveOnce();
      } catch (firstError) {
        console.warn("保存に失敗したので、もう一度試します:", firstError);
        dropConnection();
        await saveOnce();
      }
      onSave(null);
    } catch (error) {
      console.warn("保存できませんでした:", error);
      onSave(String((error && (error.message || error.name)) || "理由は分かりません"));
    }
  }));
  await persist();

  return { bridge, persistent, persist, python: bridge.python_version(), pyodide: YGEN_PYODIDE_VERSION };
}

//web_bridge.pyの関数を1つ呼び、書き換えた場合は保存領域へ書き戻す(途中でエラーになったときも、書けたところまでを残す)。
//"retry_save" は、書き戻しだけをやり直す
async function ygenCall(engine, fn, args) {
  if (fn === "retry_save") { await engine.persist(); return null; }
  if (typeof engine.bridge[fn] !== "function") throw new Error(`関数 ${fn} がありません`);
  try {
    let result = engine.bridge[fn](...args);
    if (result && typeof result.toJs === "function") {
      const converted = result.toJs();
      result.destroy();
      result = converted;
    }
    return result;
  } finally {
    if (YGEN_WRITING_FUNCTIONS.has(fn)) await engine.persist();
  }
}
