/*
  画面の動き。
  作問・記録の保存などの中身はすべてPython(web_bridge.py)が行い、ここでは
  「入力を読んでPythonを呼び、結果を画面に出す」ことだけを行う。
  数値(項・答え)はPythonから文字列で受け取り、JSでは計算しない
  (JSの普通の数値は16桁前後で丸められ、20桁以上の問題を正しく扱えないため)。
*/
{

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const SUB_LABELS = { "1": "加算", "0": "加減算", "-1": "マイナス算" };
const MODES = [1, 0, -1];   //計算モード(画面に並べる順)

//入力の上限(Tkinter版のD_subwin()と同じ)。問題数は、すべての条件の合計
const LIMITS = { digits: 30, unit: 60, num: 100 };

//index.htmlの <script src="app.js?v=…"> の「?v=…」。worker.js・py-boot.jsも同じ番号で読み込み、
//更新したのに前の版のファイルがブラウザに残って、新旧が混ざるのを防ぐ
const VERSION_QUERY = new URL(document.currentScript.src).search;

//スマホの幅か(app.cssの「スマホ」の@mediaと同じ幅にする)
const phoneLayout = window.matchMedia("(max-width: 600px)");

//Workerがこの秒数のあいだ準備完了にならなければ、画面内での起動に切り替える
const WORKER_TIMEOUT_SECONDS = 90;


/* ============================================================
   Pythonとの連絡(Worker優先、だめなら画面内で動かす)
   ============================================================ */

let callPy = null;        //(fn, ...args) => Promise
let engineInfo = null;

//起動画面の文字と進み具合。文字の中の「2/4」から棒の長さを決める
function setSplashProgress(text) {
  $("splashProgress").textContent = text;
  const step = text.match(/(\d)\/(\d)/);
  if (step) $("splashBar").style.width = `${(Number(step[1]) / Number(step[2])) * 90}%`;
}

/* ---------- 1つのタブだけで使う ---------- */
//記録は、開いたときに全部読み込み、書き換えるたびに全部を書き戻す。2つのタブで同時に使うと、
//あとから保存したタブの中身で上書きされ、もう一方で作った記録が消えてしまう。
//そのため、先に開いたタブが閉じるまで、起動せずに待つ(ほかのタブが閉じれば、自動で始まる)。

const DATA_LOCK = "ygen-data";   //同じ保存領域を使うページどうしで、同じ名前にする

function waitForOnlyTab() {
  if (!navigator.locks) return Promise.resolve();   //古いブラウザ
  return new Promise((resolve) => {
    const begin = () => {
      clearTimeout(notice);
      $("splash").classList.remove("waiting");
      setSplashProgress("起動しています…");
      resolve();
    };
    //読み込み直したときは、前のページが片付くまで一瞬待つことがあるので、少し待ってから知らせる
    const notice = setTimeout(() => {
      $("splash").classList.add("waiting");
      setSplashProgress("ほかのタブかウィンドウで、Y-Genを開いています。\n\n記録が消えるのを防ぐため、1つのタブだけで使えます。開いているタブに戻って使ってください。\nここで使うときは、もう一方を閉じると、自動で始まります。");
    }, 800);
    //このページを閉じるまで、ずっと持っておく(終わらない処理を返す)
    navigator.locks.request(DATA_LOCK, () => { begin(); return new Promise(() => {}); })
      .catch((e) => { console.warn("ほかのタブで開いているかを調べられませんでした:", e); begin(); });
  });
}

/* ---------- ブラウザの中に保存できなかったとき ---------- */

let saveFailed = false;   //最後の保存ができていないか(次の保存ができれば、それまでの変更もまとめて残る)

//書き戻しが終わるたびに呼ばれる。error: できたらnull、できなかったら理由
function onSaveResult(error) {
  saveFailed = error !== null;
  $("saveAlert").hidden = !saveFailed;
  if (saveFailed) $("saveAlertReason").textContent = `理由: ${error}`;
}

//「◯◯を保存しました」のお知らせ。ブラウザの中に残せていないときは、できたことにしない
function setSavedStatus(message, clearAfter) {
  if (saveFailed) setStatus("変更しましたが、ブラウザの中に保存できていません", "error");
  else setStatus(message, "success", clearAfter);
}

function bindSaveAlert() {
  $("btnSaveRetry").addEventListener("click", async () => {
    $("btnSaveRetry").disabled = true;
    setStatus("保存しています…", "info", null);
    try {
      await callPy("retry_save");
      if (saveFailed) setStatus("まだ保存できません。先に、ファイルに書き出しておいてください", "error");
      else setStatus("ブラウザの中に保存しました", "success");
    } finally {
      $("btnSaveRetry").disabled = false;
    }
  });
  $("btnSaveExport").addEventListener("click", () => showPanel("export"));
}

function startWorker() {
  return new Promise((resolve, reject) => {
    let worker;
    try { worker = new Worker("worker.js" + VERSION_QUERY); } catch (e) { reject(e); return; }
    let stage = "Workerを起動中";
    const timeout = setTimeout(() => {
      worker.terminate();
      reject(new Error(`「${stage}」のまま${WORKER_TIMEOUT_SECONDS}秒たっても進みませんでした`));
    }, WORKER_TIMEOUT_SECONDS * 1000);
    const pending = new Map();
    let seq = 0;
    worker.onerror = (e) => { clearTimeout(timeout); reject(new Error(e.message || "Workerを起動できませんでした")); };
    worker.onmessage = (event) => {
      const msg = event.data;
      if (msg.type === "progress") { stage = msg.text; setSplashProgress(msg.text); return; }
      if (msg.type === "save") { onSaveResult(msg.error); return; }
      if (msg.type === "ready") {
        clearTimeout(timeout);
        callPy = (fn, ...args) => new Promise((ok, ng) => {
          const id = ++seq;
          pending.set(id, { ok, ng });
          worker.postMessage({ id, fn, args });
        });
        resolve({ ...msg, mode: "Worker" });
        return;
      }
      if (msg.type === "fatal") { clearTimeout(timeout); worker.terminate(); reject(new Error(msg.error)); return; }
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      msg.ok ? p.ok(msg.result) : p.ng(new Error(msg.error));
    };
  });
}

function loadScript(src) {
  return new Promise((ok, ng) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = ok;
    s.onerror = () => ng(new Error(`${src} を読み込めませんでした`));
    document.head.appendChild(s);
  });
}

async function startMainThread() {
  const started = performance.now();
  setSplashProgress("[画面内] 1/4 Pyodideの起動用スクリプトを読み込み中");
  await loadScript("py-boot.js" + VERSION_QUERY);
  await loadScript(YGEN_PYODIDE_URL + "pyodide.js");
  const engine = await ygenBootPython((t) => setSplashProgress("[画面内] " + t), location.href, onSaveResult);
  //作問中は画面が止まるが、呼び出しの直前に一度画面を描かせる
  callPy = (fn, ...args) => new Promise((ok, ng) => setTimeout(() => ygenCall(engine, fn, args).then(ok, ng), 30));
  return { totalSeconds: (performance.now() - started) / 1000, python: engine.python, pyodide: engine.pyodide, persistent: engine.persistent, mode: "画面内" };
}

async function startEngine() {
  try {
    return await startWorker();
  } catch (workerError) {
    console.warn("Workerで起動できませんでした:", workerError);
    return await Promise.race([
      startMainThread(),
      new Promise((_, ng) => setTimeout(() => ng(new Error("画面内での起動も120秒たっても終わりませんでした")), 120000)),
    ]);
  }
}


/* ============================================================
   ステータスバー(お知らせ・元に戻す)
   ============================================================ */
//ポップアップは印刷の設定だけにして、入力の誤り・結果・失敗はすべてここに出す。

const STATUS_DEFAULT = "準備完了";
const UNDO_SECONDS = 60;     //「元に戻す」を出しておく秒数
let statusTimer = null;
let inputErrorShown = false; //いま出ているのが入力の誤りか(欄を直したら消すため)

//kind: "info" / "success" / "warn" / "error"。clearAfter(ミリ秒)後に既定の表示へ戻す(nullなら戻さない)。
//エラーと注意は、見落とさないよう次のお知らせまで残す
function setStatus(message, kind = "info", clearAfter = kind === "error" || kind === "warn" ? null : 4000) {
  const el = $("status");
  el.textContent = message;
  el.className = "status " + (kind === "info" ? "" : kind);
  inputErrorShown = false;
  showUndoButton();
  clearTimeout(statusTimer);
  if (clearAfter !== null) statusTimer = setTimeout(resetStatus, clearAfter);
}

function resetStatus() { setStatus(STATUS_DEFAULT, "info", null); }

//入力の誤り: 操作はなかったことにして、欄に印を付け、ステータスバーに出す
function showInputError(message, ...fields) {
  for (const field of fields) field.classList.add("invalid");
  if (fields.length) fields[0].focus();
  setStatus(message, "error");
  inputErrorShown = true;
}

//印の付いた欄を書き換えたら、印とお知らせを消す
function bindInputErrorClear() {
  document.addEventListener("input", (e) => {
    if (!e.target.classList.contains("invalid")) return;
    e.target.classList.remove("invalid");
    if (inputErrorShown) resetStatus();
  });
}

/* ---------- 元に戻す ---------- */
//削除などは確認なしですぐに行い、「◯◯しました 元に戻す」を出す。戻せるのは直前の1回だけ。
//ほかのお知らせに変わっても、UNDO_SECONDSのあいだは「◯◯を元に戻す」として残す

let undoEntry = null;        //{message, label, restore, timer}

//label: 何を戻すか(「◯◯の削除」など)。restore: 戻す処理(Promiseを返す関数)
function offerUndo(message, label, restore) {
  clearUndo();
  undoEntry = { message, label, restore, timer: setTimeout(() => { clearUndo(); if ($("status").textContent === message) resetStatus(); }, UNDO_SECONDS * 1000) };
  setStatus(message, "info", null);
}

function clearUndo() {
  if (undoEntry) clearTimeout(undoEntry.timer);
  undoEntry = null;
  showUndoButton();
}

function showUndoButton() {
  $("btnUndo").hidden = !undoEntry;
  if (undoEntry) $("btnUndo").textContent = $("status").textContent === undoEntry.message ? "元に戻す" : `${undoEntry.label}を元に戻す`;
}

async function runUndo() {
  const entry = undoEntry;
  if (!entry) return;
  clearUndo();
  try {
    await entry.restore();
    setStatus(`${entry.label}を元に戻しました`, "success");
  } catch (e) {
    setStatus(`${entry.label}を元に戻せませんでした: ${errorText(e)}`, "error");
  }
}

//エラーの文。Pythonのエラーは途中経過(Traceback …)が長いので、最後の行の説明だけにする
function errorText(e) {
  const text = e && e.message ? e.message : String(e);
  if (!text.includes("Traceback")) return text;
  return text.trim().split("\n").at(-1).replace(/^[\w.]+: /, "");
}


/* ============================================================
   パネルの切り替え
   ============================================================ */

//name: home / main(作問条件) / conditions(詳細条件) / records / result / settings / info / export
function showPanel(name) {
  rememberScroll();   //作成結果を見ていたなら、タブのスクロールの位置を覚えておく
  for (const panel of document.querySelectorAll(".panel")) panel.classList.toggle("active", panel.id === "panel-" + name);
  for (const button of document.querySelectorAll("button[data-panel]")) button.classList.toggle("active", button.dataset.panel === name);
  $("btnMore").classList.toggle("active", Boolean($("moreMenu").querySelector(`[data-panel="${name}"]`)));
  setMoreMenuOpen(false);
  if (phoneLayout.matches) document.querySelector(".content").scrollTop = 0;   //スマホでは、どの画面も全体がスクロールする
  if ((name === "main" || name === "records") && callPy) refreshUsedTags();
  if (name === "records" && callPy) refreshRecords();
  if (name === "export" && callPy) refreshExportStatus();
  if (name === "result" && callPy) {
    loadActiveTab();   //前回から残っているタブなら、ここで読み込む
    fitProblemText();
    restoreScroll();
    const activeTab = $("resultTabs").querySelector(".result-tab.active");
    if (activeTab) activeTab.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

/* ---------- スマホの「その他」のメニュー ---------- */

function setMoreMenuOpen(open) {
  $("moreMenu").hidden = !open;
  $("btnMore").setAttribute("aria-expanded", String(open));
}

function bindMoreMenu() {
  $("btnMore").addEventListener("click", () => setMoreMenuOpen($("moreMenu").hidden));
  $("btnMoreStopwatch").addEventListener("click", () => {
    setMoreMenuOpen(false);
    setStopwatchOpen(true);
  });
  //メニューの外を押したら閉じる
  document.addEventListener("pointerdown", (e) => {
    if (!$("moreMenu").hidden && !e.target.closest("#moreMenu, #btnMore")) setMoreMenuOpen(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("moreMenu").hidden) setMoreMenuOpen(false);
  });
}

/* ---------- 画面の中のタブ(詳細条件・設定・情報) ---------- */
//タブは <input type="radio" name="tab-画面名" value="タブ名">、中身は data-tab="画面名:タブ名" の付いた要素

function showTab(group, name) {
  document.querySelector(`input[name="tab-${group}"][value="${name}"]`).checked = true;
  for (const page of document.querySelectorAll(`[data-tab^="${group}:"]`)) page.hidden = page.dataset.tab !== `${group}:${name}`;
  document.querySelector(".content").scrollTop = 0;
}

function bindPageTabs() {
  for (const radio of document.querySelectorAll('.page-tabs input[name^="tab-"]')) {
    radio.addEventListener("change", () => {
      const group = radio.name.replace("tab-", "");
      if (group === "conditions") cancelInvalidOptions();
      showTab(group, radio.value);
    });
  }
}

/* ---------- 選択ボタンとスライダー ---------- */

//つながったボタン(ラジオボタン)の、選んである値を読む/選ぶ
const radioValue = (name) => document.querySelector(`input[name="${name}"]:checked`).value;
const setRadio = (name, value) => { document.querySelector(`input[name="${name}"][value="${value}"]`).checked = true; };

//スライダー(data-for)は、数字の欄と同じ値を動かす。範囲と刻みも数字の欄のものを使い、保存なども数字の欄に任せる
const sliders = [...document.querySelectorAll("input[type=range][data-for]")].map((slider) => ({ slider, field: $(slider.dataset.for) }));

//数字の欄の値を書き換えたあとに呼び、スライダーを合わせる
function syncSliders() {
  for (const { slider, field } of sliders) {
    if (field.value !== "") slider.value = field.value;
    slider.disabled = field.disabled;
  }
}

//数字の欄の範囲の補正が終わってからスライダーを合わせるので、ほかの動きを付け終わったあとに呼ぶ
function bindSliders() {
  for (const { slider, field } of sliders) {
    for (const name of ["min", "max", "step"]) slider[name] = field[name];
    for (const type of ["input", "change"]) {
      slider.addEventListener(type, () => {
        field.value = slider.value;
        field.dispatchEvent(new Event(type, { bubbles: true }));
      });
      field.addEventListener(type, syncSliders);
    }
  }
  syncSliders();
}


/* ============================================================
   設定(設定パネル)
   ============================================================ */
//Tkinter版のsettings.jsonと同じ名前の項目で保存する

//ストップウォッチのパネルの大きさ(いちばん小さい大きさと、元の大きさ)
const STOPWATCH_MIN_WIDTH = 230;
const STOPWATCH_MIN_HEIGHT = 170;
const STOPWATCH_DEFAULT_SIZE = { width: 320, height: 260 };

const settings = {
  font_size: 14, show_duration: true, show_digit_distribution: true, show_memo: true,
  show_beads: true,                 //作成結果の「珠の動き」の表(12月22日に追加)
  show_gauges: true,                //作成結果の目盛り(繰り上がり・繰り下がり/総桁数。Web版で追加)
  //読み上げ(速さの倍率だけはsettings.jsonの補正値の中に保存する。loadSpeechState()を参照)
  speech_voice_name: "",            //声のID(「名前|言語」)。空なら日本語の声の先頭
  speech_target_seconds: 30,
  pause_seconds: 0,
  speech_opening_pause_seconds: 0,  //「願いましては」のあとの間(Web版で追加。再生時間・目標秒数には含めない)
  auto_rate: true,
  speech_reading_style: "mixed",
  speech_kana_from_digits: 16,         //Tkinter版と同じ名前。Web版では12月22日から下の声ごとの値を使う
  speech_kana_from_digits_by_voice: {}, //声ごとの「大きい桁とみなす桁数」{声のID: 桁数}。ない声は defaultKanaFromDigits()
  speech_answer_mode: "none",       //答えを読む: none: 読まない / auto: 自動で読む / key: Enterキー(かボタン)で読む
  speech_answer_rate: 1.6,          //答えを読む速さ(倍率)。問題の速さとは関係なく、いつも同じ
  speech_answer_wait_seconds: 3,    //問題を読み終えてから「ただいまの答え」までの間(自動のとき)
  speech_answer_gap_seconds: 1,     //「ただいまの答え」から答えまでの間
  //印刷の設定(前回選んだもの)
  pdf_answer_mode: "below",         //below: 問題の下 / separate: 最後に解答ページ / none: 載せない
  pdf_orientation: "landscape",     //landscape: A4横 / portrait: A4縦
  stopwatch_font_size: 44,          //ストップウォッチの文字の大きさ(Tkinter版と同じ名前。Web版では12月20日から使わない)
  stopwatch_width: 320,             //ストップウォッチのパネルの大きさ(Web版で追加。数字はこの中いっぱいに合わせる)
  stopwatch_height: 260,
  blind_on_open: false,             //記録を開いたときに全問を隠しておく(Web版で追加)
  blind_on_create: false,           //作ったときに全問を隠しておく(作問条件の目のアイコン)
};

//数値の設定の範囲(Tkinter版と同じ)。[最小, 最大, 整数か]
const NUMBER_SETTINGS = {
  font_size: [8, 40, true],
  stopwatch_font_size: [8, 120, true],
  stopwatch_width: [STOPWATCH_MIN_WIDTH, 3000, true],
  stopwatch_height: [STOPWATCH_MIN_HEIGHT, 2000, true],
  speech_target_seconds: [5, 180, true],
  pause_seconds: [0, 5, false],
  speech_opening_pause_seconds: [0, 5, false],
  speech_kana_from_digits: [2, 72, true],
  speech_answer_rate: [0.5, 3, false],
  speech_answer_wait_seconds: [0, 60, false],
  speech_answer_gap_seconds: [0, 10, false],
};
const READING_STYLES = ["mixed", "digits"];   //前に選べた "auto"・"kana" が保存されていたら、既定の "mixed" にする
const ANSWER_READ_MODES = ["none", "auto", "key"];

//範囲に収めた値を返す(数でなければnull)
function clampSetting(key, value) {
  const [min, max, integer] = NUMBER_SETTINGS[key];
  let n = Number(value);
  if (value === "" || !Number.isFinite(n)) return null;
  n = Math.min(max, Math.max(min, integer ? Math.round(n) : Math.round(n * 10) / 10));
  return n;
}

function applySettingsToForm() {
  $("setFontSize").value = settings.font_size;
  $("setShowDuration").checked = settings.show_duration;
  $("setShowDigits").checked = settings.show_digit_distribution;
  $("setShowBeads").checked = settings.show_beads;
  $("setShowGauges").checked = settings.show_gauges;
  $("setShowMemo").checked = settings.show_memo;
  $("setBlindOnOpen").checked = settings.blind_on_open;
  $("setTarget").value = settings.speech_target_seconds;
  $("setPause").value = settings.pause_seconds;
  $("setOpeningPause").value = settings.speech_opening_pause_seconds;
  $("setAutoRate").checked = settings.auto_rate;
  $("setReadingStyle").value = settings.speech_reading_style;
  $("setKanaFrom").value = kanaFromDigits();
  setRadio("answerMode", settings.speech_answer_mode);
  $("setAnswerRate").value = settings.speech_answer_rate;
  $("setAnswerWait").value = settings.speech_answer_wait_seconds;
  $("setAnswerGap").value = settings.speech_answer_gap_seconds;
  showAnswerSettings();
  showRate();
  applyGenerationForm();
  renderRows();
  renderGenTags();
  showBlindOnCreate();
  showRecordSort();
  drawFontSamples();
  syncSliders();
}

async function loadSettings() {
  try {
    const saved = JSON.parse(await callPy("get_settings"));
    for (const key of Object.keys(NUMBER_SETTINGS)) {
      if (typeof saved[key] === "number") {
        const value = clampSetting(key, saved[key]);
        if (value !== null) settings[key] = value;
      }
    }
    for (const key of ["show_duration", "show_digit_distribution", "show_beads", "show_gauges", "show_memo", "auto_rate", "blind_on_open"]) {
      if (typeof saved[key] === "boolean") settings[key] = saved[key];
    }
    //目のアイコンができる前は、blind_on_openが「作ったとき」も兼ねていたので、その値を引き継ぐ
    settings.blind_on_create = typeof saved.blind_on_create === "boolean" ? saved.blind_on_create : settings.blind_on_open;
    if (ANSWER_READ_MODES.includes(saved.speech_answer_mode)) settings.speech_answer_mode = saved.speech_answer_mode;
    if (READING_STYLES.includes(saved.speech_reading_style)) settings.speech_reading_style = saved.speech_reading_style;
    settings.speech_kana_from_digits_by_voice = loadKanaFromDigitsByVoice(saved);
    if (ANSWER_MODES.includes(saved.pdf_answer_mode)) settings.pdf_answer_mode = saved.pdf_answer_mode;
    if (ORIENTATIONS.includes(saved.pdf_orientation)) settings.pdf_orientation = saved.pdf_orientation;
    //Tkinter版の声の名前(「既定の音声」「Kyoko」など)はブラウザの声と合わないので、見つからなければ既定の声を使う
    if (typeof saved.speech_voice_name === "string") settings.speech_voice_name = saved.speech_voice_name;
    generationOptions = loadGenerationOptions(saved.generation_options);
    recordSort = loadRecordSort(saved.record_sort);
    genRows = loadRows(saved.generation_rows);
    genTags = Array.isArray(saved.generation_tags) ? saved.generation_tags.filter((tag) => typeof tag === "string" && tag) : [];
  } catch (e) {
    console.warn("設定を読み込めませんでした:", e);
  }
  applySettingsToForm();
}

async function saveSetting(key, value) {
  settings[key] = value;
  try {
    await callPy("save_settings", JSON.stringify({ [key]: value }));
    setSavedStatus("設定を保存しました");
  } catch (e) {
    setStatus("設定の保存に失敗しました: " + errorText(e), "error");
  }
  if (currentRecord) renderResult(currentRecord);
  if (key.startsWith("speech_")) showSpeechModel();
}

//フォントサイズの見本(設定)。valueを渡すと、保存する前の入力中の値で描く
const SAMPLE_PROBLEM = { terms: ["7264815", "39058", "-580926", "18093742", "-46173"], answer: "24770516" };

function drawFontSamples(problemPt = settings.font_size) {
  const problem = $("fontSampleProblem");
  problem.innerHTML = problemLinesHtml(SAMPLE_PROBLEM);
  problem.style.fontSize = `${problemPt}pt`;
}

//入力中の値(範囲外でも範囲に収めて)を見本に映す。保存は欄を確定(change)したとき
function bindFontSamples() {
  $("setFontSize").addEventListener("input", (e) => {
    const value = clampSetting("font_size", e.target.value);
    if (value !== null) drawFontSamples(value);
  });
}


/* ============================================================
   作問条件パネル
   ============================================================ */

//条件を「行」で増やせる。1行 = 桁・桁・口・問・計算モード・ランダムモードと、
//「⋯」で決める、その行だけの条件(ROW_OPTIONS)。問題は行の順に並ぶ。
//行とタグはsettings.jsonに保存し、次に開いたときも残す(名前は作るたびに消す)。

//画面に出ている行(上から順)。min・max・unit・numは入力欄の文字のまま持ち、作成のときに調べる。
//modes: 選んでいる計算モード(ランダムモードでなければ1つ)
//options: この行だけ変えた条件。ここに入っていない項目は、詳細条件の値に従う
let genRows = [];
let nextRowId = 1;
let genTags = [];          //付けるタグ
let usedTags = [];         //記録・お気に入りで使われているタグ
let madeTags = [];         //⊕で作ったタグ(どこにも付けなければ、ページを閉じると消える)

//[項目名, 単位, 入力例]。入力欄の並び順
const ROW_FIELDS = [["min", "桁", "4"], ["max", "桁", "7"], ["unit", "口", "10"], ["num", "問", "5"]];

//行ごとに変えられる条件。choicesは[値, ボタンの文字, 行に出す短い説明]。"none"は「指定しない」
const ROW_OPTIONS = [
  { key: "CARRY_LEVEL", label: "繰り上がり・繰り下がり", minusOnly: false,
    choices: [["high", "多", "繰上:多"], ["mid", "中", "繰上:中"], ["low", "少", "繰上:少"], ["none", "指定しない", ""]] },
  { key: "FINAL_SIGN", label: "答えの正負", minusOnly: true,
    choices: [["positive", "＋", "答え正"], ["negative", "−", "答え負"], ["none", "指定しない", ""]] },
];

//入力欄の下に出す、作れる上限
$("genLimits").textContent = `桁は${LIMITS.digits}、口は${LIMITS.unit}、問は合計${LIMITS.num}まで作れます`;

const newRow = (values = {}) => ({ id: nextRowId++, min: "", max: "", unit: "", num: "", modes: [1], random: false, options: {}, ...values });
const rowLabel = (index) => `条件${index + 1}`;
const isEmptyRow = (row) => ROW_FIELDS.every(([field]) => !row[field].trim()) && !Object.keys(row.options).length;

//詳細条件のうち、行ごとには変えられない項目(すべての行に同じものを使う)
function commonOptions() {
  const common = { ...generationOptions };
  for (const { key } of ROW_OPTIONS) delete common[key];
  return common;
}

//その行で実際に使う値。行で変えていなければ、詳細条件の値
const rowOption = (row, key) => row.options[key] ?? generationOptions[key] ?? "none";
const optionApplies = (row, option) => !option.minusOnly || row.modes.includes(-1);

/* ---------- 行の表示 ---------- */

//選択肢を横につなげたボタン。複数選べるときはチェックボックス、1つだけのときはラジオボタンにする
function segmentHtml(name, kind, choices, selected, label, attributes) {
  const type = kind === "multiple" ? "checkbox" : "radio";
  return `<span class="segment" role="${type === "radio" ? "radiogroup" : "group"}" aria-label="${esc(label)}">`
    + choices.map(([value, text]) => `<label><input type="${type}" name="${name}" value="${value}" ${attributes} ${selected.includes(value) ? "checked" : ""}><span>${esc(text)}</span></label>`).join("")
    + `</span>`;
}

function modeSegmentHtml(row) {
  return segmentHtml(`mode-${row.id}`, row.random ? "multiple" : "single", MODES.map((mode) => [mode, SUB_LABELS[String(mode)]]), row.modes, "計算モード", "data-mode");
}

function rowHtml(row) {
  const fields = ROW_FIELDS.map(([field, unit, example]) => `<label class="unit-field"><input class="num-input gen-field" data-field="${field}" inputmode="numeric" maxlength="4" placeholder="${example}" value="${esc(row[field])}" autocomplete="off"><span>${unit}</span></label>`).join("");
  const options = ROW_OPTIONS.map((option) => `
        <div class="row-option" data-option="${option.key}"><span class="row-option-label">${option.label}</span>${segmentHtml(`${option.key}-${row.id}`, "single", option.choices, [rowOption(row, option.key)], option.label, "data-choice")}</div>`).join("");
  return `
    <div class="gen-row" data-row="${row.id}" role="group">
      <button class="round-btn remove" data-remove title="この条件を消す">×</button>
      <div class="gen-card">
        <div class="gen-main">
          <button class="row-grip" data-grip title="つまんで並べ替え(上下の矢印キーでも動かせます)"><svg viewBox="0 0 12 24" aria-hidden="true"><circle cx="3" cy="4" r="1.6"/><circle cx="9" cy="4" r="1.6"/><circle cx="3" cy="12" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="3" cy="20" r="1.6"/><circle cx="9" cy="20" r="1.6"/></svg><span class="row-no"></span></button>
          <div class="row-fields">${fields}</div>
          <div class="row-modes">
            <span data-modes>${modeSegmentHtml(row)}</span>
            <span class="row-modes-foot"><label class="switch"><span>ランダムモード</span><input type="checkbox" role="switch" data-random ${row.random ? "checked" : ""}></label><span class="row-note" data-note></span></span>
          </div>
          <button class="row-more" data-more aria-expanded="false" title="この条件だけの設定">⋯</button>
        </div>
        <div class="row-options" data-options hidden>${options}</div>
      </div>
    </div>`;
}

const rowElement = (row) => $("genRows").querySelector(`[data-row="${row.id}"]`);
const rowOfElement = (el) => genRows.find((row) => String(row.id) === el.closest(".gen-row").dataset.row);

function renderRows() {
  $("genRows").innerHTML = genRows.map(rowHtml).join("");
  showAllRowStates();
}

//番号・合計・短い説明など、行の中身や並びによって変わる部分を書き直す(入力欄は作り直さない)
function showAllRowStates() {
  genRows.forEach((row, index) => {
    const el = rowElement(row);
    if (!el) return;
    el.setAttribute("aria-label", rowLabel(index));
    el.querySelector(".row-no").textContent = genRows.length > 1 ? index + 1 : "";
    el.querySelector("[data-grip]").setAttribute("aria-label", `${rowLabel(index)}を並べ替える(上下の矢印キーでも動かせます)`);
    el.querySelector("[data-remove]").setAttribute("aria-label", `${rowLabel(index)}を消す`);
    el.querySelector("[data-remove]").disabled = genRows.length === 1;
    el.querySelector("[data-more]").setAttribute("aria-label", `${rowLabel(index)}だけの設定`);
    showRowOptions(row, el);
  });
  showRowTotal();
}

//「⋯」の中身と、閉じていても分かるように出す短い説明
function showRowOptions(row, el = rowElement(row)) {
  const notes = [];
  for (const option of ROW_OPTIONS) {
    const value = rowOption(row, option.key);
    const applies = optionApplies(row, option);
    const box = el.querySelector(`[data-option="${option.key}"]`);
    box.classList.toggle("off", !applies);
    box.title = applies ? "" : "マイナス算のときだけ使います";
    for (const input of box.querySelectorAll("input")) {
      input.checked = input.value === value;
      input.disabled = !applies;
    }
    const note = option.choices.find(([choice]) => choice === value)[2];
    if (note && applies) notes.push(note);
  }
  el.querySelector("[data-note]").textContent = notes.join(" ");
  el.querySelector("[data-more]").classList.toggle("on", notes.length > 0);
}

function showRowTotal() {
  const counts = genRows.map((row) => Number(row.num));
  const total = counts.reduce((sum, n) => sum + (Number.isInteger(n) && n > 0 ? n : 0), 0);
  $("genTotal").textContent = genRows.length > 1 ? `${genRows.length}条件・計${total}問` : "";
  $("genTotal").classList.toggle("warn", total > LIMITS.num);
}

/* ---------- 行の操作 ---------- */

function addRow() {
  const row = newRow();
  genRows.push(row);
  $("genRows").insertAdjacentHTML("beforeend", rowHtml(row));
  onRowsChanged();
  rowElement(row).querySelector(".gen-field").focus();
  $("btnRowAdd").scrollIntoView({ block: "nearest" });
}

function removeRow(row) {
  const index = genRows.indexOf(row);
  if (index < 0 || genRows.length === 1) return;
  genRows.splice(index, 1);
  rowElement(row).remove();
  onRowsChanged();
  $("btnRowAdd").focus();
  if (isEmptyRow(row)) { setStatus("空の条件を消しました"); return; }
  offerUndo(`${rowLabel(index)}を消しました`, `${rowLabel(index)}を消す操作`, async () => {
    genRows.splice(Math.min(index, genRows.length), 0, row);
    renderRows();
    onRowsChanged();
  });
}

//行や並びが変わったあとの共通の処理
function onRowsChanged() {
  showAllRowStates();
  showGenerationSummary();
  saveInputsLater();
}

//画面の並び順を、行の並びに写す(並べ替えのあと)
function syncRowOrder() {
  genRows = [...$("genRows").children].map((el) => rowOfElement(el));
  onRowsChanged();
}

function moveRow(row, step) {
  const el = rowElement(row);
  const neighbor = step < 0 ? el.previousElementSibling : el.nextElementSibling;
  if (!neighbor) return;
  if (step < 0) el.after(neighbor); else el.before(neighbor);   //動かす行は抜き差しせず、フォーカスを保つ
  syncRowOrder();
}

//左の点の部分をつまんで並べ替える
function bindRowDrag() {
  let dragged = null;
  const middle = (el) => { const rect = el.getBoundingClientRect(); return rect.top + rect.height / 2; };
  $("genRows").addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !e.target.closest("[data-grip]") || genRows.length === 1) return;
    dragged = e.target.closest(".gen-row");
    dragged.classList.add("dragging");
  });
  document.addEventListener("pointermove", (e) => {
    if (!dragged) return;
    const above = dragged.previousElementSibling;
    const below = dragged.nextElementSibling;
    if (above && e.clientY < middle(above)) dragged.after(above);
    else if (below && e.clientY > middle(below)) dragged.before(below);
  });
  const end = () => {
    if (!dragged) return;
    dragged.classList.remove("dragging");
    dragged = null;
    syncRowOrder();
  };
  document.addEventListener("pointerup", end);
  document.addEventListener("pointercancel", end);
}

function setRowRandom(row, random) {
  row.random = random;
  if (!random) row.modes = row.modes.slice(0, 1);
  rowElement(row).querySelector("[data-modes]").innerHTML = modeSegmentHtml(row);
  onRowsChanged();
}

function setRowMode(row, input) {
  if (row.random) {
    const boxes = [...rowElement(row).querySelectorAll("[data-mode]")];
    if (!boxes.some((box) => box.checked)) {
      input.checked = true;   //全部は外せない
      setStatus("計算モードは1つ以上選んでください");
      return;
    }
    row.modes = boxes.filter((box) => box.checked).map((box) => Number(box.value));
  } else {
    row.modes = [Number(input.value)];
  }
  onRowsChanged();
}

function setRowOption(row, key, value) {
  //詳細条件と同じ値を選んだら「この行だけの条件」ではなくし、あとで詳細条件を変えたときについていくようにする
  if (value === (generationOptions[key] ?? "none")) delete row.options[key]; else row.options[key] = value;
  onRowsChanged();
}

function onFieldInput(input) {
  readRowField(input);
  showRowTotal();
  saveInputsLater();
}

function bindRows() {
  const box = $("genRows");
  box.addEventListener("input", (e) => {
    if (!e.target.matches(".gen-field") || e.isComposing) return;   //日本語の変換中は、確定してから読む
    onFieldInput(e.target);
  });
  box.addEventListener("compositionend", (e) => { if (e.target.matches(".gen-field")) onFieldInput(e.target); });
  box.addEventListener("change", (e) => {
    const row = rowOfElement(e.target);
    if (e.target.matches("[data-mode]")) setRowMode(row, e.target);
    else if (e.target.matches("[data-random]")) setRowRandom(row, e.target.checked);
    else if (e.target.matches("[data-choice]")) setRowOption(row, e.target.closest("[data-option]").dataset.option, e.target.value);
  });
  box.addEventListener("click", (e) => {
    if (e.target.closest("[data-remove]")) removeRow(rowOfElement(e.target));
    const more = e.target.closest("[data-more]");
    if (more) {
      const options = more.closest(".gen-row").querySelector("[data-options]");
      options.hidden = !options.hidden;
      more.setAttribute("aria-expanded", String(!options.hidden));
    }
  });
  box.addEventListener("keydown", (e) => {
    if (e.target.matches(".gen-field")) moveBetweenFields(e);
    else if (e.target.matches("[data-grip]") && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      moveRow(rowOfElement(e.target), e.key === "ArrowUp" ? -1 : 1);
    }
  });
  bindRowDrag();
}

//日本語の変換を確定するEnterか(次の欄へ進むEnterと区別する。Safariでは isComposing が効かないことがある)
const isImeKey = (e) => e.isComposing || e.keyCode === 229;

//全角の数字を半角に直す(「１０」→「10」)
const toHalfWidthDigits = (text) => text.replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xFEE0));

//桁・口・問の欄の全角の数字を半角に直し、行に写す。直すところがなければ、欄には触らない(カーソルの位置を保つため)
function readRowField(input) {
  const text = toHalfWidthDigits(input.value);
  if (text !== input.value) {
    const caret = input.selectionStart;
    input.value = text;
    if (input === document.activeElement) input.setSelectionRange(caret, caret);
  }
  rowOfElement(input)[input.dataset.field] = text;
}

const allFields = () => [...$("genRows").querySelectorAll(".gen-field")];
const focusFirstField = () => allFields()[0].focus();

//Enterで次の欄へ(最後の行の最後の欄では作成)。左右キーは、カーソルが欄の端にあるときだけ隣の欄へ。
//上下キーは、上下の行の同じ欄へ
function moveBetweenFields(e) {
  if (isImeKey(e)) return;
  const fields = allFields();
  const el = e.target;
  const index = fields.indexOf(el);
  const atEnd = el.selectionStart === el.value.length && el.selectionEnd === el.value.length;
  const atStart = el.selectionStart === 0 && el.selectionEnd === 0;
  let next = null;
  if (e.key === "Enter") {
    e.preventDefault();
    if (index === fields.length - 1) { createProblems(); return; }
    next = fields[index + 1];
  } else if (e.key === "ArrowRight" && atEnd) next = fields[index + 1];
  else if (e.key === "ArrowLeft" && atStart) next = fields[index - 1];
  else if (e.key === "ArrowDown") next = fields[index + ROW_FIELDS.length];
  else if (e.key === "ArrowUp") next = fields[index - ROW_FIELDS.length];
  if (!next) return;
  e.preventDefault();
  next.focus();
}

/* ---------- 名前・タグ・作ったときに隠す ---------- */

//重複を除いて1つにまとめる
const mergeTags = (...lists) => [...new Set(lists.flat())];

//押すと選べるタグのボタン(作問条件・作問記録の絞り込み・記録の編集で使う)
function tagChipsHtml(tags, selected) {
  return tags.map((tag) => {
    const on = selected.includes(tag);
    return `<button type="button" class="tag-chip ${on ? "on" : ""}" data-tag="${esc(tag)}" aria-pressed="${on}">${esc(tag)}</button>`;
  }).join("");
}

//リストに入っていれば外し、なければ足す
function toggleInList(list, value) {
  const index = list.indexOf(value);
  if (index >= 0) list.splice(index, 1); else list.push(value);
}

//タグのボタンを押したときの動き。boxは.tag-chips、onToggle(tag)で選択を切り替えてボタンを作り直す
function bindTagChips(box, onToggle) {
  box.addEventListener("click", (e) => {
    const chip = e.target.closest(".tag-chip");
    if (!chip) return;
    const tag = chip.dataset.tag;
    onToggle(tag);
    const redrawn = box.querySelector(`[data-tag="${CSS.escape(tag)}"]`);
    if (redrawn) redrawn.focus();
  });
}

//「、」か「,」で区切った文字を、タグのリストにする(records_store.parse_tags()と同じ区切り方)
const splitTags = (text) => text.split(/[、,，]/).map((tag) => tag.trim()).filter(Boolean);

//⊕(button)を押すと欄(input)が開き、書いたタグをonAdd(タグのリスト)へ渡す(区切れば一度に複数)。
//戻り値: 書きかけのタグを確定する関数
function bindTagAdder(button, input, onAdd) {
  const close = () => { input.value = ""; input.hidden = true; };
  const commit = () => {
    if (input.hidden) return;
    const tags = splitTags(input.value);
    close();
    if (!tags.length) return;
    madeTags = mergeTags(madeTags, tags);
    onAdd(tags);
  };
  //欄が開いているときに押したら、書いたものを確定する(押した時点で欄からフォーカスが外れて閉じるのを防ぐ)
  button.addEventListener("pointerdown", (e) => e.preventDefault());
  button.addEventListener("click", () => {
    if (!input.hidden) { commit(); return; }
    input.hidden = false;
    input.focus();
  });
  input.addEventListener("keydown", (e) => {
    if (isImeKey(e)) return;
    if (e.key === "Enter") { e.preventDefault(); commit(); button.focus(); }
    if (e.key === "Escape") { e.stopPropagation(); close(); button.focus(); }
  });
  input.addEventListener("blur", commit);
  return commit;
}

//選んでいるタグは、ほかで使われていなくても並べる
function renderGenTags() {
  $("genTagChips").innerHTML = tagChipsHtml(mergeTags(usedTags, madeTags, genTags), genTags);
}

//記録・お気に入りで使われているタグを読み込む
async function refreshUsedTags() {
  try {
    usedTags = JSON.parse(await callPy("list_tags"));
    renderGenTags();
    if (recordEdit) renderEditTags();
  } catch (e) {
    console.warn("タグの一覧を読み込めませんでした:", e);
  }
}

let commitNewTag = () => {};   //作問条件の⊕の欄に書きかけのタグを確定する(作成の直前に呼ぶ)

function bindGenTags() {
  bindTagChips($("genTagChips"), (tag) => {
    toggleInList(genTags, tag);
    renderGenTags();
    saveInputsLater();
  });
  commitNewTag = bindTagAdder($("btnTagAdd"), $("genTagNew"), (tags) => {   //作ったタグは、選んだ状態にする
    genTags = mergeTags(genTags, tags);
    renderGenTags();
    saveInputsLater();
  });
}

//目のアイコン: 作ったときに、はじめから全問を隠しておくか
function showBlindOnCreate() {
  const on = settings.blind_on_create;
  $("btnBlindOnCreate").setAttribute("aria-pressed", String(on));
  $("btnBlindOnCreate").title = `作ったときに隠す: ${on ? "オン" : "オフ"}(Bキー)`;
}

function toggleBlindOnCreate() {
  settings.blind_on_create = !settings.blind_on_create;
  showBlindOnCreate();
  saveInputsLater();
  setStatus(settings.blind_on_create ? "作った問題を、はじめは隠しておきます" : "作った問題を、はじめから表示します");
}

/* ---------- 入力の保存とクリア ---------- */

let saveInputsTimer = null;

//行・タグ・目のアイコンを保存する(打つたびに保存しないよう、少し待ってからまとめて)
function saveInputsLater() {
  clearTimeout(saveInputsTimer);
  saveInputsTimer = setTimeout(async () => {
    const rows = genRows.map(({ min, max, unit, num, modes, random, options }) => ({ min, max, unit, num, modes, random, options }));
    try {
      await callPy("save_settings", JSON.stringify({ generation_rows: rows, generation_tags: genTags, blind_on_create: settings.blind_on_create }));
    } catch (e) {
      console.warn("作問条件の入力を保存できませんでした:", e);
    }
  }, 500);
}

//保存されていた行を受け取る(形の合わない値は捨てる。1行もなければ空の行を1つ)
function loadRows(saved) {
  const rows = (Array.isArray(saved) ? saved : []).filter((row) => row && typeof row === "object").map((row) => {
    const values = {};
    for (const [field] of ROW_FIELDS) values[field] = typeof row[field] === "string" ? row[field] : "";
    const random = row.random === true;
    const modes = MODES.filter((mode) => Array.isArray(row.modes) && row.modes.includes(mode));
    const options = {};
    for (const { key, choices } of ROW_OPTIONS) {
      if (row.options && choices.some(([value]) => value === row.options[key])) options[key] = row.options[key];
    }
    return newRow({ ...values, random, modes: modes.length ? (random ? modes : modes.slice(0, 1)) : [1], options });
  });
  return rows.length ? rows : [newRow()];
}

function clearInputs() {
  const before = { rows: genRows, tags: genTags, name: $("genName").value };
  const wasEmpty = !before.name && !before.tags.length && before.rows.length === 1 && isEmptyRow(before.rows[0]);
  const show = ({ rows, tags, name }) => {
    genRows = rows;
    genTags = tags;
    $("genName").value = name;
    renderRows();
    renderGenTags();
    onRowsChanged();
  };
  show({ rows: [newRow()], tags: [], name: "" });
  focusFirstField();
  if (wasEmpty) setStatus("入力をクリアしました");
  else offerUndo("入力をクリアしました", "入力のクリア", async () => show(before));
}

/* ---------- 作成 ---------- */

//すべての行を読み、上の行から順に調べる。問題があればnull(エラーは表示済み)
function readRows() {
  for (const el of allFields()) {
    el.classList.remove("invalid");
    readRowField(el);
  }
  for (const [index, row] of genRows.entries()) {
    if (!checkRowFields(row, genRows.length > 1 ? `${rowLabel(index)}: ` : "")) return null;
  }
  const total = genRows.reduce((sum, row) => sum + Number(row.num), 0);
  if (total > LIMITS.num) {
    showInputError(`問題数の合計は${LIMITS.num}以下にしてください(いまは${total}問)`, ...$("genRows").querySelectorAll('[data-field="num"]'));
    return null;
  }
  return genRows.map((row) => {
    const digits = [Number(row.min), Number(row.max)];
    const config = { ...commonOptions(), MIN: Math.min(...digits), MAX: Math.max(...digits), UNIT: Number(row.unit), NUM: Number(row.num), SUBS: row.modes };
    for (const { key } of ROW_OPTIONS) if (rowOption(row, key) !== "none") config[key] = rowOption(row, key);
    return config;
  });
}

//1行の入力欄を、Tkinter版と同じ順で調べる。誤りがあれば、欄に印を付けて知らせてfalse
function checkRowFields(row, prefix) {
  const inputs = [...rowElement(row).querySelectorAll(".gen-field")];
  //fieldsの欄のうち、badに当てはまるものがあれば知らせる
  const reject = (message, fields, bad) => {
    const wrong = inputs.filter((el) => fields.includes(el.dataset.field) && bad(el.value.trim()));
    if (wrong.length) showInputError(prefix + message, ...wrong);
    return wrong.length > 0;
  };
  const all = ["min", "max", "unit", "num"];
  return !(reject("未入力の項目があります", all, (v) => v === "")
    || reject("数字を入力してください", all, (v) => !/^\d+$/.test(v))
    || reject("0以下の数字が入力されています", ["min", "max", "num"], (v) => Number(v) <= 0)
    || reject("口数は2以上にしてください", ["unit"], (v) => Number(v) <= 1)
    || reject("口数が2のときは加減算・マイナス算を生成できません(口数を3以上にしてください)", ["unit"], (v) => Number(v) === 2 && row.modes.some((mode) => mode !== 1))
    || reject(`桁数は${LIMITS.digits}以下にしてください`, ["min", "max"], (v) => Number(v) > LIMITS.digits)
    || reject(`口数は${LIMITS.unit}以下にしてください`, ["unit"], (v) => Number(v) > LIMITS.unit)
    || reject(`問題数は${LIMITS.num}以下にしてください`, ["num"], (v) => Number(v) > LIMITS.num));
}

async function createProblems() {
  if (!callPy || $("btnCreate").disabled) return;
  commitNewTag();
  const rows = readRows();
  if (rows) await createFromRows(rows);
}

/*
  rows(readRows()で読んだ行)のとおりに作って記録に保存し、作成結果に出す。
  作れたら {result, message, kind}(ステータスバーに出したお知らせ)を返し、作れなかったらnullを返す。
*/
async function createFromRows(rows) {
  const rowsJson = JSON.stringify(rows);
  const name = $("genName").value;
  const oneLine = (text) => text.split("\n").join(" / ");

  $("btnCreate").disabled = $("btnPrintCreated").disabled = true;
  setStatus("問題を生成しています…", "info", null);
  let started = false;   //作成結果の画面を「作成中…」にしたか
  try {
    //実現できない条件なら、画面を変えずに知らせる
    const check = JSON.parse(await callPy("check_rows", rowsJson));
    if (check.errors.length) {
      setStatus("この条件では作れません: " + oneLine(check.errors.join("\n")), "error");
      return null;
    }
    started = true;
    showCreating(describeRows(rows.map((row) => ({ ...row, modes: row.SUBS }))));

    const result = JSON.parse(await callPy("generate_and_save", rowsJson, name, JSON.stringify(genTags)));
    if (result.error) throw new Error(oneLine(result.error));
    showRecord(result, settings.blind_on_create);
    //続けて作ったときに、同じ名前の記録が増えないように消す。作っている間に入れた次の名前は残す
    if ($("genName").value === name) $("genName").value = "";

    const count = result.problems.length;
    const done = saveFailed
      ? { message: `${count}問を作りましたが、ブラウザの中に保存できていません`, kind: "error" }
      : result.notes.length
      ? { message: `${count}問を生成し、記録に保存しました。条件を満たせず、いちばん近い形で作った問題が${result.notes.length}問あります(その問題に「妥協」と出ています)`, kind: "warn" }
      : { message: `${count}問を生成し、記録に保存しました` + (result.warnings.length ? `(注意: ${result.warnings[0]})` : ""), kind: "success" };
    setStatus(done.message, done.kind, done.kind === "success" ? 8000 : undefined);
    return { result, ...done };
  } catch (e) {
    if (started) cancelCreating();
    setStatus("問題の生成に失敗しました: " + errorText(e), "error");
    return null;
  } finally {
    $("btnCreate").disabled = $("btnPrintCreated").disabled = false;
  }
}

//作っている間: 作成結果の画面に「作成中…」の仮のタブを出す
function showCreating(conditions) {
  stopReading();
  rememberScroll();
  creating = true;
  keyBeforeCreating = activeKey;
  activeKey = null;
  showActiveTab();
  showPlaceholder("作成中…", "問題を作っています…");
  $("resultInfo").textContent = conditions;
  showPanel("result");
}

//作れなかったとき: 仮のタブを消して、作問条件に戻る
function cancelCreating() {
  creating = false;
  activeKey = activeKey || keyBeforeCreating;
  showPanel("main");
  showActiveTab();
}

/*
  作問条件の「印刷」: 入力中の条件で新しく作って印刷する。
  入力を調べる → 印刷の設定(キャンセルなら何も作らない) → 作って記録に保存し、作成結果に出す → 印刷画面。
  作るところと印刷画面を開くところは、印刷の設定を閉じたとき(onPdfDialogClosed)に行う。
*/
function printFromConditions() {
  if (!callPy || $("btnCreate").disabled) return;
  commitNewTag();
  const rows = readRows();
  if (rows) openPdfDialog(null, rows);
}

function bindGeneration() {
  bindRows();
  bindGenTags();
  $("btnRowAdd").addEventListener("click", addRow);
  $("btnBlindOnCreate").addEventListener("click", toggleBlindOnCreate);
  $("genName").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !isImeKey(e)) { e.preventDefault(); focusFirstField(); }
  });
  $("btnCreate").addEventListener("click", createProblems);
  $("btnClear").addEventListener("click", clearInputs);
}


/* ============================================================
   作成結果のタブ
   ============================================================ */
//最近作った・開いた記録とお気に入りを、画面の中のタブで切り替える(ブラウザのタブではない)。
//並びと名前はsettings.jsonのresult_tabsに保存し、次に開いたときも残す。問題の中身は保存せず、
//そのタブを初めて開いたときに記録から読み込む。
//隠している問題・再生時間の表示・スクロールの位置は、タブごとに持つ(ページを閉じると忘れる)。

const MAX_TABS = 10;      //超えたら、最後に見たのがいちばん古いタブから閉じる

//{key, kind, id, name, used, record, selected, blinded, durationNotes, scroll}
//  key: viewKey()の値 / used: 見た順の通し番号(大きいほど最近) / record: まだ読み込んでいなければnull
//  selected: キー操作の相手として選んでいる問題の番号(0始まり。選んでいなければnull)
let tabs = [];
let activeKey = null;     //選んでいるタブ(なければnull)
let creating = false;     //「作成中…」の仮のタブを出しているか
let keyBeforeCreating = null;

//選んでいるタブの中身(いつもタブの持ち物と同じものを指す)
let currentRecord = null;   //表示している記録(web_bridge._record_view()の形)。読み込み中・タブなしはnull
let blinded = new Set();    //ブラインド中の問題の番号(0始まり)
let durationNotes = {};     //問題番号 -> 再生時間の欄に出す文字(この画面で読んだ結果)

//記録・お気に入りを区別する値
const keyOf = (kind, id) => (kind === "favorite" ? "fav:" : "rec:") + id;
const viewKey = (record) => (record ? keyOf(record.kind, record.kind === "favorite" ? record.favorite_id : record.record_id) : "");
const findTab = (key) => tabs.find((tab) => tab.key === key);
const nextUsed = () => Math.max(0, ...tabs.map((tab) => tab.used)) + 1;
const newTab = (kind, id, name) => ({ key: keyOf(kind, id), kind, id, name, used: 0, record: null, selected: null, blinded: new Set(), durationNotes: {}, scroll: [0, 0] });
const allIndexes = (record) => record.problems.map((_, i) => i);

//記録をタブに出して選ぶ。すでにタブがあればそれを使う。blind: 全問を隠しておくか
function showRecord(record, blind) {
  stopReading();
  let tab = findTab(viewKey(record));
  if (!tab) {
    tab = newTab(record.kind, record.kind === "favorite" ? record.favorite_id : record.record_id, record.display_name);
    tabs.push(tab);
  }
  tab.record = record;
  tab.name = record.display_name;
  tab.durationNotes = {};
  if (blind) tab.blinded = new Set(allIndexes(record));
  creating = false;
  activateTab(tab.key);
  closeOldTabs();
}

//タブを選ぶ(読み上げ中なら止める)
function activateTab(key) {
  const tab = findTab(key);
  if (!tab) return;
  if (key !== activeKey) {
    stopReading();
    rememberScroll();
  }
  activeKey = key;
  tab.used = nextUsed();
  saveTabs();
  showActiveTab();
}

//選んでいるタブを画面に出す。まだ読み込んでいなければ、作成結果の画面を開いたときに読み込む
function showActiveTab() {
  const tab = findTab(activeKey);
  currentRecord = tab ? tab.record : null;
  blinded = tab ? tab.blinded : new Set();
  durationNotes = tab ? tab.durationNotes : {};
  renderTabs();
  $("resultView").hidden = !tab && !creating;
  $("resultEmpty").hidden = Boolean(tab) || creating;
  if (currentRecord) {
    renderResult(currentRecord);
    restoreScroll();
  } else if (tab) {
    showPlaceholder(tab.name, "読み込んでいます…");
    if (isResultShown()) loadActiveTab();
  }
}

//前回から残っているタブの中身を読み込む(「記録を開いた」ときと同じ扱い)
async function loadActiveTab() {
  const tab = findTab(activeKey);
  if (!tab || tab.record || tab.loading) return;
  tab.loading = true;
  try {
    tab.record = JSON.parse(await callPy(tab.kind === "favorite" ? "load_favorite" : "load_record", tab.id));
    if (settings.blind_on_open) tab.blinded = new Set(allIndexes(tab.record));
  } catch (e) {
    closeTab(tab.key);
    setStatus(`「${tab.name}」を開けませんでした: ${errorText(e)}`, "error");
    return;
  } finally {
    tab.loading = false;
  }
  if (tab.key === activeKey) showActiveTab();
}

//タブを閉じる(記録は消えない)。戻り値: 閉じたタブを元の位置に戻す関数(「元に戻す」用)
function closeTab(key) {
  const index = tabs.findIndex((tab) => tab.key === key);
  if (index < 0) return () => {};
  const [closed] = tabs.splice(index, 1);
  if (key === activeKey) {
    stopReading();
    rememberScroll(closed);
    activeKey = null;
    const neighbor = tabs[index] || tabs[index - 1];
    if (neighbor) activateTab(neighbor.key);
    else showActiveTab();
  } else {
    renderTabs();
  }
  saveTabs();
  return () => {
    if (findTab(key)) return;
    tabs.splice(index, 0, closed);
    if (activeKey) renderTabs();
    else activateTab(key);
    closeOldTabs();
  };
}

//上限を超えたぶんを、長く見ていないものから閉じる
function closeOldTabs() {
  while (tabs.length > MAX_TABS) {
    closeTab(tabs.reduce((a, b) => (b.used < a.used ? b : a)).key);
  }
}

//スクロールの位置は、作成結果の画面が出ているときしか読み書きできない
const isResultShown = () => $("panel-result").classList.contains("active");

function rememberScroll(tab = findTab(activeKey)) {
  if (tab && tab.record && isResultShown()) tab.scroll = [$("problems").scrollLeft, $("problems").scrollTop];
}

function restoreScroll() {
  const tab = findTab(activeKey);
  if (tab && tab.record) $("problems").scrollTo(...tab.scroll);
}

//ほかの画面で名前・タグを変えたとき、開いているタブにも反映する
function updateTab(key, changes) {
  const tab = findTab(key);
  if (!tab) return;
  if (changes.display_name !== undefined) tab.name = changes.display_name;
  if (tab.record) Object.assign(tab.record, changes);
  renderTabs();
  if (tab.record && tab.key === activeKey) renderResultHead(tab.record);
}

function renderTabs() {
  const strip = $("resultTabs");
  strip.hidden = !tabs.length && !creating;
  strip.innerHTML = tabs.map((tab) => {
    const selected = tab.key === activeKey;
    const star = tab.kind === "favorite" ? "★ " : "";
    return `<div class="result-tab ${selected ? "active" : ""}" role="presentation" data-key="${esc(tab.key)}">
      <button role="tab" class="tab-open" aria-selected="${selected}" aria-controls="resultView" tabindex="${selected ? 0 : -1}" title="${esc(star + tab.name)}">${esc(star + tab.name)}</button>
      <button class="tab-close" tabindex="-1" aria-label="「${esc(tab.name)}」のタブを閉じる" title="閉じる(記録は消えません)">×</button>
    </div>`;
  }).join("") + (creating ? `<div class="result-tab pending ${activeKey ? "" : "active"}" role="presentation"><span class="tab-open">作成中…</span></div>` : "");
  const active = strip.querySelector(".result-tab.active");
  if (active) active.scrollIntoView({ block: "nearest", inline: "nearest" });
}

const focusActiveTab = () => { const el = $("resultTabs").querySelector(".result-tab.active .tab-open"); if (el) el.focus(); };

function bindTabs() {
  const strip = $("resultTabs");
  strip.addEventListener("click", (e) => {
    const el = e.target.closest("[data-key]");
    if (!el) return;
    if (e.target.closest(".tab-close")) closeTab(el.dataset.key);
    else if (el.dataset.key !== activeKey) activateTab(el.dataset.key);
    focusActiveTab();
  });
  //左右キーで隣のタブへ、Deleteキーで閉じる(タブにフォーカスがあるとき)
  strip.addEventListener("keydown", (e) => {
    const index = tabs.findIndex((tab) => tab.key === activeKey);
    if (index < 0 || !e.target.closest('[role="tab"]')) return;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      const next = tabs[index + (e.key === "ArrowLeft" ? -1 : 1)];
      if (next) activateTab(next.key);
    } else if (e.key === "Delete") {
      closeTab(activeKey);
    } else return;
    e.preventDefault();
    focusActiveTab();
  });
}

/* ---------- タブの保存と復元 ---------- */

function saveTabs() {
  const saved = tabs.map(({ kind, id, name, used }) => ({ kind, id, name, used }));
  callPy("save_settings", JSON.stringify({ result_tabs: saved })).catch((e) => console.warn("タブを保存できませんでした:", e));
}

//起動時に、前回のタブを並べる(最後に見ていたタブを選んでおく。中身はまだ読み込まない)
async function restoreTabs() {
  try {
    const { result_tabs: saved } = JSON.parse(await callPy("get_settings"));
    if (!Array.isArray(saved)) return;
    const existing = JSON.parse(await callPy("check_tabs", JSON.stringify(saved)));
    tabs = existing.slice(-MAX_TABS).map((tab) => ({ ...newTab(tab.kind, tab.id, tab.name), used: Number(tab.used) || 0 }));
    if (tabs.length) activeKey = tabs.reduce((a, b) => (b.used > a.used ? b : a)).key;
  } catch (e) {
    console.warn("前回のタブを読み込めませんでした:", e);
  }
  showActiveTab();
}


/* ============================================================
   作成結果の表示
   ============================================================ */

//計算モードの表示名(例「加減算」「ランダム(加算/加減算)」)
function modeText(row) {
  const labels = row.modes.map((mode) => SUB_LABELS[String(mode)] || "?");
  return labels.length === 1 ? labels[0] : `ランダム(${labels.join("/")})`;
}

//条件1つを文字にする。conditionsは、既定から変えた条件の説明(なければ空)
function describeRow(row) {
  return `${row.MIN}桁 ${row.MAX}桁 ${row.UNIT}口 ${row.NUM}問 ${modeText(row)}` + (row.conditions ? `  ${row.conditions}` : "");
}

//複数の条件の記録で、1つ目の条件のあとに付ける文字(条件が1つなら空)
function otherRowsText(rows) {
  return rows.length > 1 ? `他${rows.length - 1}条件 計${rows.reduce((sum, row) => sum + row.NUM, 0)}問` : "";
}

function describeRows(rows) {
  return rows.length === 1 ? describeRow(rows[0]) : `${describeRow({ ...rows[0], conditions: "" })}  ${otherRowsText(rows)}`;
}

//問題ごとの見出し。条件が複数なら「条件2」、ランダムモードなら抽選で決まった計算モードを出す
function problemLabel(record, problem) {
  const parts = [];
  if (record.rows.length > 1) parts.push(`条件${problem.row + 1}`);
  if (record.rows[problem.row].modes.length > 1) parts.push(SUB_LABELS[String(problem.mode)] || "?");
  return parts.join(" ");
}

//数字の文字列に3桁ごとのカンマを入れる(数値には変換しない)
function withCommas(numberText) {
  const negative = numberText.startsWith("-");
  const digits = negative ? numberText.slice(1) : numberText;
  return (negative ? "-" : "") + digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

//項・区切り線・答え(区切り線は、答えの行の上の線。見た目はapp.cssの.problem-text)
function problemLinesHtml(problem) {
  return [...problem.terms, problem.answer].map((text) => `<div>${esc(withCommas(text))}</div>`).join("");
}

//名前・タグ・条件
function renderResultHead(record) {
  const isFavorite = record.kind === "favorite";
  $("resultTitle").textContent = (isFavorite ? "★ " : "") + (record.display_name || "作成結果");
  $("resultTags").innerHTML = record.tags.map((tag) => `<span class="tag-label">${esc(tag)}</span>`).join("");
  $("resultInfo").textContent = (isFavorite ? `お気に入り(出典: ${record.source.record_name} の${record.source.problem_number}問目)  ` : "")
    + describeRows(record.rows);
  $("resultRows").hidden = record.rows.length === 1;
  $("resultRowList").innerHTML = record.rows.map((row) => `<li>${esc(describeRow(row))}</li>`).join("");
}

function renderResult(record) {
  renderResultHead(record);
  $("btnBlindAll").hidden = false;
  $("btnResultPdf").hidden = false;
  //カードの幅をそろえるため、いちばん長い項・答えの文字数を、どの問題にも使う
  const width = Math.max(...record.problems.flatMap((p) => [...p.terms, p.answer]).map((text) => withCommas(text).length));
  const box = $("problems");
  box.className = "problems";
  box.innerHTML = record.problems.map((p, i) => cardHtml(record, p, i, width)).join("");
  fitProblemText();
  showBlindAll();
  showSelectedProblem();
  updatePlayButtons();
  measureCarryScales(record);
}

//スマホで、いちばん長い項・答えがカードに入りきらないときは、どの問題も同じだけ文字を小さくする
//(画面が出ていないときは測れない。出したときにloadActiveTab()・window.resizeから呼ばれる)
function fitProblemText() {
  const texts = [...$("problems").querySelectorAll(".problem-text")];
  for (const text of texts) text.style.fontSize = `${settings.font_size}pt`;
  if (!texts.length || !phoneLayout.matches || !isResultShown()) return;
  const padding = 16;   //.problem-textの左右の余白(文字の大きさでは変わらない)
  const room = texts[0].parentElement.clientWidth - padding;
  const needed = Math.max(...texts.map((text) => text.scrollWidth)) - padding;
  if (room <= 0 || needed <= room) return;
  const fontPt = Math.floor(settings.font_size * room / needed * 10) / 10;
  for (const text of texts) text.style.fontSize = `${fontPt}pt`;
}

/* ---------- 問題を選ぶ(キー操作の相手) ---------- */
//矢印キーで選ぶか、カードのどこかを押すと選ぶ。選んだ番号はタブごとに覚える

const selectedProblem = () => { const tab = findTab(activeKey); return tab && tab.record ? tab.selected : null; };

function showSelectedProblem() {
  for (const card of $("problems").querySelectorAll(".problem")) card.classList.toggle("selected", Number(card.dataset.problem) === selectedProblem());
}

//選ぶだけで、フォーカスは動かさない
function markProblem(index) {
  const tab = findTab(activeKey);
  if (!tab || !tab.record || tab.selected === index) return;
  tab.selected = index;
  showSelectedProblem();
}

function focusSelectedProblem() {
  const card = $("problems").querySelector(`[data-problem="${selectedProblem()}"]`);
  if (card) card.focus({ preventScroll: true });
}

//選んで、見えるところまで動かす
function selectProblem(index) {
  markProblem(index);
  focusSelectedProblem();
  $("problems").querySelector(`[data-problem="${index}"]`).scrollIntoView({ block: "nearest", inline: "nearest" });
}

//選択を外す(Escキー、問題のない所を押したとき)
function clearProblemSelection() {
  const tab = findTab(activeKey);
  if (!tab || !tab.record || tab.selected === null) return;
  tab.selected = null;
  showSelectedProblem();
  if (document.activeElement && document.activeElement.closest && document.activeElement.closest(".problem")) document.activeElement.blur();
}

function moveProblemSelection(step) {
  if (!currentRecord) return;
  const now = selectedProblem();
  selectProblem(now === null ? 0 : Math.min(currentRecord.problems.length - 1, Math.max(0, now + step)));
}

function bindProblemSelection() {
  window.addEventListener("resize", fitProblemText);
  const box = $("problems");
  const select = (e) => { const card = e.target.closest(".problem"); if (card) markProblem(Number(card.dataset.problem)); };
  box.addEventListener("pointerdown", select);
  //問題のカードの外(すき間・名前の行など)を押したら、選択を外す
  $("resultView").addEventListener("pointerdown", (e) => {
    if (!e.target.closest(".problem, button, input, textarea, summary, a")) clearProblemSelection();
  });
  box.addEventListener("focusin", select);
  //メモ欄でEnterかEscを押したら、問題に戻る(書いたメモは、手が止まったときと、欄を離れたときに保存される)
  box.addEventListener("keydown", (e) => {
    if (!e.target.matches(".memo-input") || isImeKey(e) || (e.key !== "Enter" && e.key !== "Escape")) return;
    e.preventDefault();
    focusSelectedProblem();
  });
}

//問題がまだないとき(作成中・読み込み中)の表示
function showPlaceholder(title, message) {
  $("resultTitle").textContent = title;
  $("resultInfo").textContent = "";
  $("resultTags").innerHTML = "";
  $("resultRows").hidden = true;
  $("btnBlindAll").hidden = true;
  $("btnResultPdf").hidden = true;
  $("problems").className = "problems placeholder";
  $("problems").textContent = message;
}

//1問ぶんのカード
function cardHtml(record, p, i, width) {
  const isFavorite = record.kind === "favorite";
  const on = blinded.has(i);
  const label = problemLabel(record, p);
  const band = settings.show_digit_distribution ? digitBandHtml(p.digit_counts) : "";
  const beads = settings.show_beads ? beadTableHtml(p) : "";
  const gauges = settings.show_gauges ? `<div class="gauges">${gaugesHtml(record, p)}</div>` : "";
  return `
    <article class="problem ${on ? "blinded" : ""}" data-problem="${i}" tabindex="-1">
      <header class="problem-head">
        ${isFavorite ? "" : favoriteButtonHtml(p, i)}
        <span class="problem-no">No.${isFavorite ? esc(record.source.problem_number) : i + 1}${isFavorite ? "" : `<span class="problem-count"> / ${record.problems.length}</span>`}</span>
        ${p.relaxed.length ? `<span class="problem-relaxed">妥協</span>` : ""}
        ${label ? `<span class="problem-label">${esc(label)}</span>` : ""}
      </header>
      <div class="problem-body">
        <div class="problem-text" style="font-size:${settings.font_size}pt;min-width:${width}ch">${problemLinesHtml(p)}</div>
        <svg class="problem-cover" aria-hidden="true"><use href="#iconEyeOff"/></svg>
      </div>
      <div class="problem-play">
        <button class="btn primary play-btn" data-play="${i}"></button>
        ${blindButtonHtml(i)}
      </div>
      ${settings.show_duration ? `<div class="problem-duration" data-duration="${i}">${esc(durationText(p, i))}</div>` : ""}
      ${band || beads || gauges ? `<div class="problem-analysis">${band}${gauges}${beads}</div>` : ""}
      ${settings.show_memo ? `<input class="memo-input" data-index="${i}" placeholder="メモ" aria-label="${i + 1}問目のメモ" value="${esc(p.memoDraft ?? p.memo)}">` : ""}
      ${p.relaxed.length ? `<div class="problem-note">妥協: ${p.relaxed.map(esc).join("、")}</div>` : ""}
    </article>`;
}

/* ---------- 0〜9の色の帯 ---------- */
//1色で、その問題でいちばん多い数字を100%として、回数に比例して濃くする

function digitBandHtml(counts) {
  const most = Math.max(1, ...counts);
  const cells = counts.map((count, digit) => {
    const percent = Math.round(count / most * 100);
    return `<div class="digit-cell ${percent > 70 ? "dark" : ""}" style="--strength:${percent}%"><span>${digit}</span><b>${esc(count)}</b></div>`;
  });
  const text = counts.map((count, digit) => `${digit}が${count}回`).join("、");
  return `<div class="digit-band" role="img" aria-label="数字の出現回数: ${text}" title="項に出てくる数字の回数">${cells.join("")}</div>`;
}

/* ---------- 目盛り(繰り上がり・繰り下がり/総桁数) ---------- */
//目盛りは [最小, 1つ目の境目, 2つ目の境目, 最大](決め方はproblem_scales.pyを参照)

const carryScaleId = (problem) => `${problem.row}:${problem.mode}`;

function gaugesHtml(record, problem) {
  const digitTotal = problem.digit_counts.reduce((sum, count) => sum + count, 0);
  const carryScale = record.carry_scales[carryScaleId(problem)];   //undefined: まだ測っていない / null: 出せない
  const digitScale = record.rows[problem.row].digit_scale;

  let carryText = `繰り上がり・繰り下がり ${problem.carry}回`;
  if (carryScale) {
    const [lowest, lowEdge, highEdge, highest] = carryScale.map(Math.round);
    carryText += `(この条件の目安は${lowest}〜${highest}回。${lowEdge}回までが「少」、${highEdge}回からが「多」)`;
  } else {
    carryText += carryScale === undefined ? "(目盛りを測っています)" : "(この条件では目盛りを出せません)";
  }
  let digitText = `総桁数 ${digitTotal}桁`;
  if (digitScale) {
    digitText += digitScale[0] === digitScale[3] ? `(この条件ではいつも${digitScale[0]}桁)` : `(この条件で出うるのは${digitScale[0]}〜${digitScale[3]}桁)`;
  }
  return gaugeHtml("総桁数", digitTotal, digitScale, digitText) + gaugeHtml("繰り上がり・<br>繰り下がり", problem.carry, carryScale, carryText);
}

/* ---------- 珠の動きの表 ---------- */
//玉の動きで数える指標(数え方はproblem_metrics.pyを参照)を、足す・引くに分けて出す。
//10・5・10+5は回数、連続(seq)・一括(burst)はいちばん長い連続の桁数。長さごとの回数は、重ねたときの説明に出す

const longestRun = (histogram) => Math.max(0, ...Object.keys(histogram).map(Number));

function beadTableHtml(problem) {
  const row = (label, c) => `<tr><th scope="row">${label}</th>` +
    [c.ten, c.five, c.combo, longestRun(c.seq) || "–", longestRun(c.burst) || "–"].map((value) => `<td>${value}</td>`).join("") + "</tr>";
  const hasSubtraction = problem.terms.some((term) => term.startsWith("-"));   //引き算がなければ「引く」の行は出さない
  return `<table class="bead-table" title="${esc(beadText(problem.bead, hasSubtraction))}">
    <thead><tr><td></td><th colspan="3" scope="colgroup">回数</th><th colspan="2" scope="colgroup">最長</th></tr>
    <tr><td></td><th scope="col">10</th><th scope="col">5</th><th scope="col">10+5</th><th scope="col">連続</th><th scope="col">一括</th></tr></thead>
    <tbody>${row("足す", problem.bead.add)}${hasSubtraction ? row("引く", problem.bead.sub) : ""}</tbody></table>`;
}

function beadText(bead, hasSubtraction) {
  const runs = (histogram) => Object.entries(histogram).sort((a, b) => b[0] - a[0]).map(([length, count]) => `${length}桁が${count}回`).join("、") || "なし";
  const lines = (label, c) => [
    `【${label}】10を使う ${c.ten}回、5を使う ${c.five}回、10と5の両方を使う ${c.combo}回`,
    `　連続(隣の桁で続けて10を使う): ${runs(c.seq)}`,
    `　一括(1回で遠くの桁まで伝わる): ${runs(c.burst)}`,
  ];
  return [...lines("足す", bead.add), ...(hasSubtraction ? lines("引く", bead.sub) : []),
    ...(bead.extensions ? [`補数を伸ばした回数: ${bead.extensions}`] : [])].join("\n");
}

//目盛りの上の、点の位置(%)。2つの印は、いつも3等分の位置に描く。
//繰り上がりの境目は整数に丸めてあり、ちょうど3等分にならないので、点は「少・中・多」の
//区間ごとに位置を決める(境目と同じ回数なら、ちょうど印の上に来る)
function gaugePlace(value, [lowest, lowEdge, highEdge, highest]) {
  if (highest <= lowest) return 50;      //最小と最大が同じなら真ん中
  if (value <= lowest) return 0;         //範囲の外の値(前の作問方法で作った記録など)は端に寄せる
  if (value >= highest) return 100;
  if (lowEdge === highEdge && value === lowEdge) return 50;
  const third = 100 / 3;
  if (value <= lowEdge) return (value - lowest) / (lowEdge - lowest) * third;
  if (value < highEdge) return third + (value - lowEdge) / (highEdge - lowEdge) * third;
  return 2 * third + (value - highEdge) / (highest - highEdge) * third;
}

//labelはHTML(改行を入れるため)
function gaugeHtml(label, value, scale, description) {
  let marks = "";
  if (scale) {
    const place = gaugePlace(value, scale);
    if (scale[3] > scale[0]) marks = `<i style="left:${100 / 3}%"></i><i style="left:${200 / 3}%"></i>`;
    marks += `<b style="left:${place.toFixed(1)}%"></b>`;
  }
  return `<div class="gauge" role="img" aria-label="${esc(description)}" title="${esc(description)}">
    <span class="gauge-label">${label}</span><span class="gauge-track">${marks}</span><span class="gauge-value">${esc(value)}</span></div>`;
}

//まだ測っていない条件の繰り上がりの目盛りを、1つずつ測って画面に足す(1つに1秒ほど)。
//別のタブに移ったり読み上げを始めたりしたら休み、戻ったとき・読み終わったときに続きから測る
async function measureCarryScales(record) {
  if (record.measuring) return;
  record.measuring = true;
  for (const [index, problem] of record.problems.entries()) {
    if (carryScaleId(problem) in record.carry_scales) continue;
    if (record !== currentRecord || !settings.show_gauges || readingNow()) break;
    let scale = null;
    try {
      scale = JSON.parse(await callPy("measure_carry_scale", record.kind, record.kind === "favorite" ? record.favorite_id : record.record_id, index));
    } catch (e) {
      console.warn("繰り上がりの目盛りを測れませんでした:", e);
    }
    record.carry_scales[carryScaleId(problem)] = scale;
    if (record === currentRecord) showCarryScale(record, carryScaleId(problem));
  }
  record.measuring = false;
}

//測り終えた条件の問題だけ、目盛りを描き直す
function showCarryScale(record, scaleId) {
  for (const card of $("problems").querySelectorAll(".problem")) {
    const problem = record.problems[Number(card.dataset.problem)];
    const gauges = card.querySelector(".gauges");
    if (gauges && carryScaleId(problem) === scaleId) gauges.innerHTML = gaugesHtml(record, problem);
  }
}

/* ---------- ブラインド(問題ごとに項と答えを隠す) ---------- */
//切り替えは目のアイコンか、問題の枠を押してからBキー。色の帯と目盛りも中身の手がかりになるので一緒に隠す。
//名前の横の目のアイコンは、全問をまとめて切り替える

function blindButtonHtml(index) {
  const on = blinded.has(index);
  return `<button class="eye-btn blind-btn" data-blind="${index}" aria-pressed="${on}" aria-label="${index + 1}問目を隠す" title="隠す/出す(Bキーでも切り替えられます)">`
    + `<svg class="eye-open" aria-hidden="true"><use href="#iconEye"/></svg><svg class="eye-closed" aria-hidden="true"><use href="#iconEyeOff"/></svg></button>`;
}

function setBlind(index, on) {
  if (on) blinded.add(index); else blinded.delete(index);
  const card = $("problems").querySelector(`[data-problem="${index}"]`);
  if (!card) return;
  card.classList.toggle("blinded", on);
  card.querySelector(".blind-btn").setAttribute("aria-pressed", String(on));
}

function toggleBlind(index) {
  if (!currentRecord || !currentRecord.problems[index]) return;
  setBlind(index, !blinded.has(index));
  showBlindAll();
}

//全問を隠しているときだけ「隠している」の絵にする
const isAllBlinded = () => Boolean(currentRecord) && blinded.size === currentRecord.problems.length;

function showBlindAll() { $("btnBlindAll").setAttribute("aria-pressed", String(isAllBlinded())); }

//1問でも見えていれば全問を隠し、全問を隠していれば全問を出す
function toggleBlindAll() {
  if (!currentRecord) return;
  const on = !isAllBlinded();
  for (const index of allIndexes(currentRecord)) setBlind(index, on);
  showBlindAll();
}

function bindBlind() {
  $("btnBlindAll").addEventListener("click", toggleBlindAll);
  $("problems").addEventListener("click", (e) => {
    const button = e.target.closest(".blind-btn");
    if (button) toggleBlind(Number(button.dataset.blind));
  });
}

/* ---------- お気に入り・メモ ---------- */

//お気に入りボタン(登録済みなら塗りつぶした星)
function favoriteButtonHtml(problem, index) {
  return `<button class="fav-btn" data-fav="${index}" aria-pressed="${problem.favorite}" aria-label="${index + 1}問目をお気に入りに登録" title="${problem.favorite ? "お気に入りから外す" : "お気に入りに登録"}"><svg aria-hidden="true"><use href="#iconStar"/></svg></button>`;
}

async function toggleFavorite(button) {
  const record = currentRecord;
  if (!record || record.kind !== "record") return;
  const index = Number(button.dataset.fav);
  button.disabled = true;
  try {
    const result = JSON.parse(await callPy("toggle_favorite", record.record_id, index));
    showFavoriteMark({ record_id: record.record_id, problem_number: index + 1 }, result.favorite);
    if (result.favorite) setStatus(`${index + 1}問目をお気に入りに登録しました`, "success");
    else offerFavoriteUndo(`${index + 1}問目をお気に入りから外しました`, result.undo, closeTab(keyOf("favorite", result.favorite_id)));
    if (isFavoritesView()) refreshRecords();
  } catch (e) {
    button.disabled = false;
    setStatus("お気に入りの更新に失敗しました: " + errorText(e), "error");
  }
}

//お気に入りに登録した・外した・戻したとき、タブで開いている元の記録の星を合わせる
//origin: お気に入りの出典 {record_id, problem_number}
function showFavoriteMark(origin, favorite) {
  const tab = findTab(keyOf("record", origin.record_id));
  const index = origin.problem_number - 1;
  if (!tab || !tab.record || !tab.record.problems[index]) return;
  tab.record.problems[index].favorite = favorite;
  if (tab.key !== activeKey) return;
  const button = $("problems").querySelector(`[data-fav="${index}"]`);
  if (!button) return;
  //押した☆は、登録を待つ間(disabled)にフォーカスを失うので、行き先がなければ☆に戻す
  const focused = button === document.activeElement || (button.disabled && document.activeElement === document.body);
  button.outerHTML = favoriteButtonHtml(tab.record.problems[index], index);
  if (focused) $("problems").querySelector(`[data-fav="${index}"]`).focus({ preventScroll: true });
}

//お気に入りから外したあとの「元に戻す」。undoは外したときにPythonが返したデータ(中身は見ない)
function offerFavoriteUndo(message, undo, reopen = () => {}) {
  offerUndo(message, "お気に入りから外す操作", async () => {
    const origin = JSON.parse(await callPy("restore_favorite", undo));
    showFavoriteMark(origin, true);
    reopen();
    if (isFavoritesView()) await refreshRecords();
  });
}

/* ---------- メモの保存 ---------- */
//書いている間も、手が止まったら自動で保存する(書きかけのままタブを閉じても残るように)。
//お知らせは、読み上げ中などの表示を消さないよう、欄を離れたときだけ出す。
//問題には、memo(保存できている文字)のほかに、次の3つを持たせる
//  memoDraft: 欄に書いてある、まだ保存できていない文字(なければundefined)
//  memoSent / memoSaving: 保存を頼んだ最後の文字と、その結果(できたらtrue)を待つPromise

const MEMO_SAVE_DELAY_MS = 500;
const unsavedMemos = new Map();   //まだ保存できていない問題 -> {record, index, timer}

//書いた文字を覚えて、少しあとで保存する。戻り値: {record, index}(記録を開いていなければnull)
function noteMemo(input) {
  const record = currentRecord;   //保存を待つ間に別のタブへ移っても、書いた記録に保存する
  const index = Number(input.dataset.index);
  const problem = record && record.problems[index];
  if (!problem) return null;
  problem.memoDraft = input.value;
  clearTimeout((unsavedMemos.get(problem) || {}).timer);
  unsavedMemos.set(problem, { record, index, timer: setTimeout(() => saveMemo(record, index), MEMO_SAVE_DELAY_MS) });
  return { record, index };
}

//書いてある文字をいま保存する。戻り値: 保存できたか
function saveMemo(record, index) {
  const problem = record.problems[index];
  const memo = problem.memoDraft;
  clearTimeout((unsavedMemos.get(problem) || {}).timer);
  if (memo === undefined) return Promise.resolve(true);
  if (memo === problem.memoSent) return problem.memoSaving;   //同じ文字の保存を待っているところ
  problem.memoSent = memo;
  problem.memoSaving = (async () => {
    try {
      if (record.kind === "favorite") await callPy("update_favorite_memo", record.favorite_id, memo);
      else await callPy("update_memo", record.record_id, index, memo);
      problem.memo = memo;
      if (problem.memoDraft === memo) {   //待つ間に書き足していなければ、これで全部保存できた
        delete problem.memoDraft;
        delete problem.memoSent;
        unsavedMemos.delete(problem);
      }
      return true;
    } catch (e) {
      if (problem.memoSent === memo) delete problem.memoSent;
      setStatus("メモの保存に失敗しました: " + errorText(e), "error");
      return false;
    }
  })();
  return problem.memoSaving;
}

//欄を離れたとき・Enterを押したとき: すぐ保存して、お知らせを出す
async function finishMemo(input) {
  const target = noteMemo(input);
  if (!target || !(await saveMemo(target.record, target.index))) return;
  setSavedStatus(target.record.kind === "favorite" ? "お気に入りのメモを保存しました" : `${target.index + 1}問目のメモを保存しました`);
}

//書きかけのメモを、待たずに全部保存する(ページを閉じる・ほかのアプリに切り替えるとき)
function saveAllMemos() {
  for (const { record, index } of [...unsavedMemos.values()]) saveMemo(record, index);
}

function bindMemos() {
  const box = $("problems");
  box.addEventListener("input", (e) => { if (e.target.matches(".memo-input")) noteMemo(e.target); });
  box.addEventListener("change", (e) => { if (e.target.matches(".memo-input")) finishMemo(e.target); });
  document.addEventListener("visibilitychange", () => { if (document.hidden) saveAllMemos(); });
  window.addEventListener("pagehide", saveAllMemos);
}


/* ============================================================
   作問記録パネル(記録/お気に入りの切り替え)
   ============================================================ */
//一覧の1行は {id, display_name, columns, tags, created_at, sort}。idは記録ならファイル名、
//お気に入りならお気に入りのID。columnsは [最小桁, 最大桁, 口数, 問題数, 種類など] の文字。
//絞り込みはPython(records_search.py)、並べ替えはここで行う。

let recordView = "records";    //"records"(記録)か "favorites"(お気に入り)
let recordEntries = [];        //画面に並んでいる順
let recordTags = [];           //この一覧で使われているタグ
let selectedRecordId = null;
const isFavoritesView = () => recordView === "favorites";
const recordKind = () => (isFavoritesView() ? "favorite" : "record");
const VIEW_WORDS = { records: "記録", favorites: "お気に入り" };

async function refreshRecords() {
  try {
    const criteria = currentCriteria();
    const view = recordView;
    const result = JSON.parse(await callPy(view === "favorites" ? "list_favorites" : "list_records", JSON.stringify(criteria)));
    if (view !== recordView) return;   //待っている間に表示を切り替えた
    recordEntries = sortEntries(result.entries);
    recordTags = result.all_tags;
    if (!recordEntries.some((e) => e.id === selectedRecordId)) selectedRecordId = null;
    renderRecordList();
    renderFilterTags();
    $("recCount").textContent = isFiltering() ? `${recordEntries.length}件(全${result.total}件)` : `全${result.total}件`;
    showFilterState(result.filter_text);
  } catch (e) {
    setStatus("一覧の読み込みに失敗しました: " + errorText(e), "error");
  }
}

function renderRecordList() {
  const list = $("recList");
  if (!recordEntries.length) {
    const message = isFiltering() ? `条件に合う${VIEW_WORDS[recordView]}はありません。`
      : isFavoritesView() ? "お気に入りはまだありません。作成結果の☆で登録できます。" : "記録はまだありません。";
    list.innerHTML = `<div class="record-empty">${message}</div>`;
    return;
  }
  list.innerHTML = recordEntries.map((e) => {
    const selected = e.id === selectedRecordId;
    const editing = isEditing(e);
    const [rest, ...numbers] = [e.columns.at(-1), ...e.columns.slice(0, -1)];
    return `
    <div class="record-row ${selected ? "selected" : ""} ${editing ? "editing" : ""}" role="option" aria-selected="${selected}" data-id="${esc(e.id)}" title="作成: ${esc(createdText(e))}">
      <span class="record-name">${isFavoritesView() ? "★ " : ""}${esc(e.display_name)}</span>
      ${numbers.map((text) => `<span class="record-number">${esc(text)}</span>`).join("")}
      <span class="record-rest"><span>${esc(rest)}</span>${e.tags.map((tag) => `<span class="tag-label">${esc(tag)}</span>`).join("")}</span>
      <button class="record-edit" aria-expanded="${editing}" aria-label="「${esc(e.display_name)}」の名前とタグを編集" title="名前とタグを編集"><svg aria-hidden="true"><use href="#iconPencil"/></svg></button>
    </div>${editing ? recordEditorHtml(e) : ""}`;
  }).join("");
  if (list.querySelector(".record-editor")) bindRecordEditor();
}

//作成日時(例「2026/12/15 10:15」)
const createdText = (entry) => entry.created_at.slice(0, 16).replaceAll("-", "/").replace("T", " ");

//「記録 / お気に入り」の切り替え。使える項目も切り替える
function setRecordView(view) {
  recordView = view;
  selectedRecordId = null;
  const favorites = isFavoritesView();
  $("btnRecDelete").textContent = favorites ? "外す" : "削除";
  $("btnRecDelete").title = favorites ? "お気に入りから外します。元の記録は消えません(Backspaceキー)" : "削除(Backspaceキー)";
  $("recList").setAttribute("aria-label", favorites ? "お気に入りの一覧" : "記録の一覧");
  //お気に入りは1問ずつなので、問題数では絞り込まず、「平均」でもない
  for (const id of ["fNumFrom", "fNumTo"]) $(id).disabled = favorites;
  $("fNumLabel").classList.toggle("off", favorites);
  for (const note of $("recFilter").querySelectorAll(".per-problem")) note.hidden = favorites;
  showRecordSort();
  refreshRecords();
}

function selectRecord(entryId) {
  selectedRecordId = entryId;
  //一覧を作り直さず、選択の表示だけを切り替える(ダブルクリックの途中で行が入れ替わらないように)
  for (const row of $("recList").querySelectorAll(".record-row")) {
    const selected = row.dataset.id === entryId;
    row.classList.toggle("selected", selected);
    row.setAttribute("aria-selected", String(selected));
  }
  const row = $("recList").querySelector(".record-row.selected");
  if (row) row.scrollIntoView({ block: "nearest" });
}

//選んでいる行(なければ知らせてnull)。messageの「記録」は、お気に入りの表示では「お気に入り」にする
function requireSelected(message) {
  const entry = recordEntries.find((e) => e.id === selectedRecordId);
  if (!entry) {
    setStatus(message.replace("記録", VIEW_WORDS[recordView]), "error");
  }
  return entry || null;
}

//選んでいる記録・お気に入りを、画面に出せる形で読み込む
async function loadSelectedEntry(entry) {
  return JSON.parse(await callPy(isFavoritesView() ? "load_favorite" : "load_record", entry.id));
}

async function openSelectedRecord() {
  const entry = requireSelected("開く記録を選んでください");
  if (!entry) return;
  try {
    showRecord(await loadSelectedEntry(entry), settings.blind_on_open);
    showPanel("result");
    setStatus(`「${entry.display_name}」を開きました`, "success");
  } catch (e) {
    setStatus(`「${entry.display_name}」を開けませんでした: ${errorText(e)}`, "error");
  }
}

async function deleteSelectedRecord() {
  if (isFavoritesView()) return removeSelectedFavorite();
  const entry = requireSelected("削除する記録を選んでください");
  if (!entry) return;
  selectedRecordId = null;   //続けて押しても、同じものを2回消さないように
  if (isEditing(entry)) recordEdit = null;
  try {
    const undo = await callPy("delete_record", entry.id);
    const reopen = closeTab(keyOf("record", entry.id));
    offerUndo(`「${entry.display_name}」を削除しました`, `「${entry.display_name}」の削除`, async () => {
      await callPy("restore_record", undo);
      reopen();
      await refreshRecords();
    });
    await refreshRecords();
  } catch (e) {
    setStatus("削除に失敗しました: " + errorText(e), "error");
  }
}

async function removeSelectedFavorite() {
  const entry = requireSelected("外すお気に入りを選んでください");
  if (!entry) return;
  selectedRecordId = null;
  if (isEditing(entry)) recordEdit = null;
  try {
    const result = JSON.parse(await callPy("remove_favorite", entry.id));
    showFavoriteMark(result, false);
    offerFavoriteUndo(`「${entry.display_name}」をお気に入りから外しました`, result.undo, closeTab(keyOf("favorite", entry.id)));
    await refreshRecords();
  } catch (e) {
    setStatus("お気に入りの更新に失敗しました: " + errorText(e), "error");
  }
}

/* ---------- 名前とタグの編集 ---------- */
//鉛筆のボタンを押した行の下に、編集欄を開く(開くのは1つだけ)。「保存」かEnterで保存する。
//書きかけは、絞り込みや表示の切り替えで行が見えなくなっても残す。

let recordEdit = null;   //{kind, id, before, name, tags}。beforeは開いたときの{name, tags}(変わったかを見る)

const isEditing = (entry) => Boolean(recordEdit) && recordEdit.kind === recordKind() && recordEdit.id === entry.id;

function recordEditorHtml(entry) {
  const favorite = recordEdit.kind === "favorite";
  return `<div class="record-editor" role="group" aria-label="「${esc(entry.display_name)}」の名前とタグ">
      <div class="record-editor-name">
        <input id="recEditName" class="text-input" value="${esc(recordEdit.name)}" maxlength="100" placeholder="${favorite ? "名前(空にすると、元の名前に戻ります)" : "名前"}" aria-label="名前" autocomplete="off">
        <button class="btn primary" id="btnRecEditSave">保存</button>
        <button class="btn neutral" id="btnRecEditCancel">キャンセル</button>
      </div>
      <div class="gen-tags" role="group" aria-label="付けるタグ">
        <span class="gen-tags-label">タグ</span>
        <span class="tag-chips" id="recEditChips">${editTagsHtml()}</span>
        <input id="recEditTagNew" class="tag-new" maxlength="40" placeholder="新しいタグ" aria-label="新しいタグ" autocomplete="off" hidden>
        <button class="round-btn small" id="btnRecEditTagAdd" aria-label="新しいタグを作って付ける" title="新しいタグを作って付ける">＋</button>
      </div>
    </div>`;
}

const editTagsHtml = () => tagChipsHtml(mergeTags(usedTags, madeTags, recordEdit.tags), recordEdit.tags);

function renderEditTags() {
  if ($("recEditChips")) $("recEditChips").innerHTML = editTagsHtml();
}

//編集欄は一覧を作り直すたびに新しくなるので、そのつど動きを付ける
function bindRecordEditor() {
  const name = $("recEditName");
  name.addEventListener("input", () => { recordEdit.name = name.value; });
  name.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !isImeKey(e)) { e.preventDefault(); saveRecordEdit(); }
  });
  name.closest(".record-editor").addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !isImeKey(e)) closeRecordEdit();
  });
  $("btnRecEditSave").addEventListener("click", saveRecordEdit);
  $("btnRecEditCancel").addEventListener("click", closeRecordEdit);
  bindTagChips($("recEditChips"), (tag) => { toggleInList(recordEdit.tags, tag); renderEditTags(); });
  bindTagAdder($("btnRecEditTagAdd"), $("recEditTagNew"), (tags) => {
    recordEdit.tags = mergeTags(recordEdit.tags, tags);
    renderEditTags();
    renderFilterTags();
  });
}

//鉛筆のボタン: 編集欄を開く。開いている行でもう一度押したら閉じる
async function toggleRecordEdit(entryId) {
  if (recordEdit && recordEdit.kind === recordKind() && recordEdit.id === entryId) { closeRecordEdit(); return; }
  if (!await saveRecordEdit()) return;   //別の行の書きかけは、先に保存する
  const entry = recordEntries.find((e) => e.id === entryId);
  if (!entry) return;
  recordEdit = {
    kind: recordKind(), id: entryId, name: entry.display_name, tags: [...entry.tags],
    before: { name: entry.display_name, tags: entry.tags },
  };
  selectedRecordId = entryId;
  renderRecordList();
  $("recEditName").focus();
  $("recEditName").select();
  $("recList").querySelector(".record-editor").scrollIntoView({ block: "nearest" });
}

//保存せずに閉じて、鉛筆のボタンに戻る
function closeRecordEdit() {
  if (!recordEdit) return;   //保存を待っている間に、もう一度閉じようとした
  const { id } = recordEdit;
  recordEdit = null;
  renderRecordList();
  focusEditButton(id);
}

function focusEditButton(entryId) {
  const button = $("recList").querySelector(`[data-id="${CSS.escape(entryId)}"] .record-edit`);
  if (button) button.focus();
}

//編集中のものを保存して閉じる。戻り値: 閉じられたか(編集中でなければ、そのままtrue)
async function saveRecordEdit() {
  const edit = recordEdit;
  if (!edit) return true;
  const favorite = edit.kind === "favorite";
  if (!edit.name.trim() && !favorite) {
    if ($("recEditName")) { showInputError("名前を入力してください", $("recEditName")); return false; }
    edit.name = edit.before.name;   //行が見えていないときは、欄で直せないので元の名前に戻す
  }
  const unchanged = edit.name.trim() === edit.before.name && edit.tags.join("\n") === edit.before.tags.join("\n");
  if (unchanged) { closeRecordEdit(); return true; }
  recordEdit = null;   //保存を待つ間にもう一度押されても、2回保存しないように
  try {
    const saved = JSON.parse(await callPy(favorite ? "update_favorite_name_and_tags" : "update_record_name_and_tags", edit.id, edit.name, JSON.stringify(edit.tags)));
    updateTab(keyOf(edit.kind, edit.id), saved);
    await refreshUsedTags();
    await refreshRecords();
    focusEditButton(edit.id);
    setSavedStatus(`「${saved.display_name}」の名前とタグを保存しました`);
    return true;
  } catch (e) {
    recordEdit = edit;
    renderRecordList();
    setStatus("名前とタグの保存に失敗しました: " + errorText(e), "error");
    return false;
  }
}

/* ---------- 並べ替え ---------- */
//並べ替えに使う値は、Python(records_search.sort_values())が各行のsortに入れて返す。
//同じ値どうしは、向きに関係なく新しい順に並べる。選んだ順番はsettings.jsonのrecord_sortに保存する。

//[sortの項目名, 表示名, 降順から始めるか]
const SORT_KEYS = [
  ["created", "新しい順", true],
  ["name", "名前順", false],
  ["digit_min", "最低桁順", false],
  ["digit_max", "最高桁順", false],
  ["unit", "口数順", false],
  ["num", "問題数順", false],
  ["mode", "種類順", false],
];
const DEFAULT_SORT = { key: "created", descending: true };
let recordSort = { ...DEFAULT_SORT };

//名前は五十音などの自然な順に、数字は大きさで比べる(「大会2」を「大会10」より前にする)
const nameOrder = new Intl.Collator("ja", { numeric: true });

//いま効いている並べ替え(お気に入りは1問ずつなので、問題数順のときは新しい順にする)
const activeSort = () => (isFavoritesView() && recordSort.key === "num" ? DEFAULT_SORT : recordSort);

function sortEntries(entries) {
  const { key, descending } = activeSort();
  const compare = (x, y) => (key === "name" ? nameOrder.compare(x, y) : x < y ? -1 : x > y ? 1 : 0);
  const newestFirst = (a, b) => (a.sort.created < b.sort.created ? 1 : a.sort.created > b.sort.created ? -1 : 0);
  return [...entries].sort((a, b) => {
    const x = a.sort[key];
    const y = b.sort[key];
    if (x === null || y === null) return (x === null) - (y === null) || newestFirst(a, b);   //値のないものは最後
    return (descending ? compare(y, x) : compare(x, y)) || newestFirst(a, b);
  });
}

//保存されていた並べ替えを受け取る(形の合わない値なら、新しい順)
function loadRecordSort(saved) {
  const known = saved && SORT_KEYS.some(([key]) => key === saved.key) && typeof saved.descending === "boolean";
  return known ? { key: saved.key, descending: saved.descending } : { ...DEFAULT_SORT };
}

function showRecordSort() {
  const { key, descending } = activeSort();
  const labelOf = ([sortKey, label]) => (sortKey === "created" && key === "created" && !descending ? "古い順" : label);
  const keys = SORT_KEYS.filter(([sortKey]) => sortKey !== "num" || !isFavoritesView());
  $("recSortKeys").innerHTML = keys.map((item) =>
    `<label><input type="radio" name="recSort" value="${item[0]}" ${item[0] === key ? "checked" : ""}><span>${labelOf(item)}</span></label>`).join("");
  const direction = $("btnRecSortDirection");
  direction.classList.toggle("descending", descending);
  direction.classList.toggle("ascending", !descending);
  direction.title = descending ? "降順(押すと昇順にします)" : "昇順(押すと降順にします)";
  $("recSortDirectionText").textContent = descending ? "降順" : "昇順";
  //閉じているときは、3本線の横にいまの順番を出す
  const open = !$("recSortBox").hidden;
  const now = labelOf(SORT_KEYS.find(([sortKey]) => sortKey === key)) + (key === "created" ? "" : descending ? "(降順)" : "(昇順)");
  $("recSortNow").textContent = open ? "" : now;
  $("btnRecSort").setAttribute("aria-expanded", String(open));
  $("btnRecSort").setAttribute("aria-label", open ? "並べ替えを閉じる" : `並べ替え(いまは${now})`);
  $("btnRecSort").title = open ? "並べ替えを閉じる" : "並べ替え";
}

async function setRecordSort(key, descending) {
  recordSort = { key, descending };
  recordEntries = sortEntries(recordEntries);
  showRecordSort();
  renderRecordList();
  if (selectedRecordId) selectRecord(selectedRecordId);   //選んでいる行を見えるところに出す
  try {
    await callPy("save_settings", JSON.stringify({ record_sort: recordSort }));
  } catch (e) {
    console.warn("並べ替えを保存できませんでした:", e);
  }
}

function bindRecordSort() {
  $("btnRecSort").addEventListener("click", () => {
    $("recSortBox").hidden = !$("recSortBox").hidden;
    showRecordSort();
  });
  $("btnRecSortDirection").addEventListener("click", () => {
    const { key, descending } = activeSort();
    setRecordSort(key, !descending);
  });
  $("recSortKeys").addEventListener("change", (e) => {
    const [key, , descending] = SORT_KEYS.find(([sortKey]) => sortKey === e.target.value);
    setRecordSort(key, descending);
    $("recSortKeys").querySelector("input:checked").focus();   //矢印キーで続けて選べるように
  });
}

/* ---------- 絞り込み(検索欄・タグのボタン・詳細絞り込み) ---------- */
//3つは組み合わせて効く。条件はrecords_search.pyのcriteria形式で、記録とお気に入りで同じものを使う
//(問題数はお気に入りでは使わない)。

let recordFilter = {};   //詳細絞り込みで決めた条件
let filterTags = [];     //押してあるタグ(すべて付いているものだけにする)

//[入力欄の下限, 上限, criteriaの下限キー, 上限キー, 項目名, 種類]
const FILTER_RANGES = [
  ["fDigitFrom", "fDigitTo", "digit_from", "digit_to", "桁数", "int"],
  ["fUnitFrom", "fUnitTo", "unit_from", "unit_to", "口数", "int"],
  ["fNumFrom", "fNumTo", "num_from", "num_to", "問題数", "int"],
  ["fDateFrom", "fDateTo", "date_from", "date_to", "作成日", "date"],
  ["fCarryFrom", "fCarryTo", "carry_from", "carry_to", "繰り上がり・繰り下がりの回数", "float"],
  ["fSeqFrom", "fSeqTo", "seq_from", "seq_to", "連続の最長", "int"],
  ["fBurstFrom", "fBurstTo", "burst_from", "burst_to", "一括の最長", "int"],
  ["fCrossFrom", "fCrossTo", "crossings_from", "crossings_to", "マイナスになる回数", "float"],
];
const modeBoxes = [...document.querySelectorAll('input[name="fMode"]')];

//一覧を作るときの条件(検索欄とタグを足し、お気に入りでは問題数を外す)
function currentCriteria() {
  const criteria = { ...recordFilter, tags: filterTags, text: $("recSearch").value.trim() };
  if (isFavoritesView()) { delete criteria.num_from; delete criteria.num_to; }
  return criteria;
}

const isFiltering = () => Object.entries(currentCriteria()).some(([key, value]) => (key === "tags" ? value.length : value !== ""));

//いま効いている条件を、一覧の上と「詳細絞り込み」のボタンに出す。filterTextは検索欄を除いた条件の説明
function showFilterState(filterText) {
  $("btnRecSearchClear").hidden = !$("recSearch").value;
  $("btnRecFilter").classList.toggle("on", Object.keys(recordFilter).length > 0);
  $("recFilterInfo").hidden = !filterText;
  $("recFilterText").textContent = `絞り込み中: ${filterText}`;
}

//検索欄・タグ・詳細絞り込みを、すべて外す
function resetAllFilters() {
  $("recSearch").value = "";
  filterTags = [];
  recordFilter = {};
  fillFilterForm(recordFilter);
  refreshRecords();
  $("recList").focus();   //押したボタンは消えるので、一覧へ
}

/* タグ */

function renderFilterTags() {
  $("recTagChips").innerHTML = tagChipsHtml(mergeTags(recordTags, madeTags, filterTags), filterTags);
}

function bindFilterTags() {
  bindTagChips($("recTagChips"), (tag) => {
    toggleInList(filterTags, tag);
    renderFilterTags();
    refreshRecords();
  });
  //ここで作ったタグは、どの記録にも付けず、ボタンを増やすだけ
  bindTagAdder($("btnRecTagAdd"), $("recTagNew"), (tags) => {
    renderFilterTags();
    renderGenTags();
    if (recordEdit) renderEditTags();
    setStatus(`タグ「${tags.join("」「")}」を作りました。記録に付けるには、鉛筆のボタンを押してください`, "success", 8000);
  });
}

/* 詳細絞り込み(右から出る欄) */

//入力欄の値を読む。空欄はnull。正しくなければErrorにする(欄に印を付ける)
function readFilterValue(input, label, kind) {
  const fail = (message) => { input.classList.add("invalid"); throw new Error(message); };
  if (input.validity.badInput) fail(`「${label}」の入力が正しくありません`);
  const text = input.value.trim();
  if (text === "") return null;
  if (kind === "date") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) fail(`「${label}」の入力が正しくありません: ${text}`);
    return text;
  }
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0 || (kind === "int" && !Number.isInteger(value))) {
    fail(`「${label}」には${kind === "int" ? "0以上の整数" : "0以上の数"}を入れてください: ${text}`);
  }
  return value;
}

//フォームから条件を作る(正しくなければErrorを投げる)
function readFilterForm() {
  clearFilterMarks();
  const criteria = {};
  for (const [fromId, toId, fromKey, toKey, label, kind] of FILTER_RANGES) {
    const lower = readFilterValue($(fromId), label, kind);
    const upper = readFilterValue($(toId), label, kind);
    if (lower !== null && upper !== null && lower > upper) {
      $(fromId).classList.add("invalid");
      $(toId).classList.add("invalid");
      throw new Error(`「${label}」の範囲が逆になっています(${lower} 〜 ${upper})`);
    }
    if (lower !== null) criteria[fromKey] = lower;
    if (upper !== null) criteria[toKey] = upper;
  }
  const modes = modeBoxes.filter((box) => box.checked).map((box) => Number(box.value));
  if (modes.length) criteria.modes = modes;
  if ($("fMemo").value) criteria.has_memo = $("fMemo").value === "true";
  if ($("fPlayed").value) criteria.played = $("fPlayed").value === "true";
  if ($("fRelaxed").checked) criteria.has_relaxed = true;
  return criteria;
}

//条件をフォームに映す(readFilterForm()の逆)
function fillFilterForm(criteria) {
  clearFilterMarks();
  for (const [fromId, toId, fromKey, toKey] of FILTER_RANGES) {
    $(fromId).value = criteria[fromKey] ?? "";
    $(toId).value = criteria[toKey] ?? "";
  }
  for (const box of modeBoxes) box.checked = (criteria.modes || []).includes(Number(box.value));
  $("fMemo").value = String(criteria.has_memo ?? "");
  $("fPlayed").value = String(criteria.played ?? "");
  $("fRelaxed").checked = Boolean(criteria.has_relaxed);
}

function clearFilterMarks() {
  for (const input of $("recFilter").querySelectorAll(".invalid")) input.classList.remove("invalid");
}

//開くときは、いま効いている条件から始める(決定しないで閉じた変更は残さない)
function openFilter(open) {
  if (open) fillFilterForm(recordFilter);
  else if (inputErrorShown) resetStatus();
  $("recFilter").inert = !open;
  $("btnRecFilter").setAttribute("aria-expanded", String(open));
  (open ? $("btnFilterClose") : $("btnRecFilter")).focus({ preventScroll: true });
}

async function applyFilter(event) {
  event.preventDefault();
  try {
    recordFilter = readFilterForm();
  } catch (e) {
    showInputError(e.message, ...$("recFilter").querySelectorAll(".invalid"));
    return;
  }
  openFilter(false);
  await refreshRecords();
  setStatus(Object.keys(recordFilter).length ? `条件で絞り込みました(${recordEntries.length}件)` : "詳細絞り込みの条件はありません");
}

function bindRecordFilter() {
  $("recSearch").addEventListener("input", refreshRecords);
  $("btnRecSearchClear").addEventListener("click", () => { $("recSearch").value = ""; refreshRecords(); $("recSearch").focus(); });
  $("btnRecFilterReset").addEventListener("click", resetAllFilters);
  bindFilterTags();

  $("btnRecFilter").addEventListener("click", () => openFilter(true));
  $("btnFilterClose").addEventListener("click", () => openFilter(false));
  $("recFilter").addEventListener("submit", applyFilter);
  $("recFilter").addEventListener("keydown", (e) => { if (e.key === "Escape") openFilter(false); });
  //クリア: すぐに条件を外す。続けて入れ直せるよう、欄は開いたままにする
  $("btnFilterClear").addEventListener("click", () => {
    recordFilter = {};
    fillFilterForm(recordFilter);
    refreshRecords();
    setStatus("詳細絞り込みの条件を外しました");
  });
}

/* ---------- 一覧の操作 ---------- */

//選んでいる行から上下に移る(選んでいなければ1件目)。キーは「キー操作」の表にある
function moveRecordSelection(step) {
  $("recList").focus({ preventScroll: true });
  if (!recordEntries.length) return;
  const index = recordEntries.findIndex((entry) => entry.id === selectedRecordId);
  selectRecord(recordEntries[index < 0 ? 0 : Math.min(recordEntries.length - 1, Math.max(0, index + step))].id);
}

function bindRecordList() {
  const list = $("recList");
  list.addEventListener("click", (e) => {
    const row = e.target.closest(".record-row");
    if (!row) return;
    if (e.target.closest(".record-edit")) toggleRecordEdit(row.dataset.id);
    else selectRecord(row.dataset.id);
  });
  list.addEventListener("dblclick", (e) => {
    const row = e.target.closest(".record-row");
    if (!row || e.target.closest(".record-edit")) return;
    selectRecord(row.dataset.id);
    openSelectedRecord();
  });
  //検索欄でEnterを押したら、一覧に移って1件目を選ぶ
  $("recSearch").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || isImeKey(e)) return;
    e.preventDefault();
    if (selectedRecordId) list.focus(); else moveRecordSelection(1);
  });
  bindRecordFilter();
  bindRecordSort();
  for (const radio of document.querySelectorAll('input[name="recView"]')) {
    radio.addEventListener("change", () => { if (radio.checked) setRecordView(radio.value); });
  }
  $("btnRecOpen").addEventListener("click", openSelectedRecord);
  $("btnRecRefresh").addEventListener("click", async () => {
    await refreshRecords();
    setStatus("一覧を読み込み直しました");
  });
  $("btnRecDelete").addEventListener("click", deleteSelectedRecord);
  $("problems").addEventListener("click", (e) => {
    const button = e.target.closest(".fav-btn");
    if (button) toggleFavorite(button);
  });
}


/* ============================================================
   読み上げ
   ============================================================ */
//声を出すのはブラウザの読み上げ機能(Web Speech API)。読み上げる文の組み立て、
//速さの決定、実測からの学び直し、再生時間の記録はPython(web_bridge.py)が行う。
//速さは倍率(1.0=標準)で扱う。

const speechSupported = "speechSynthesis" in window;

//「この声の速さを測る」で読む数と倍率(試作版で確かめたものと同じ倍率)
const MEASURE_NUMBER = "58427031";
const MEASURE_RATES = [0.7, 1.0, 1.3, 1.6, 2.0, 2.5, 3.0];
const MEASURE_REPEAT = 2;
const VOICE_TRY_TEXT = ["ねがいましては", "7240000円なり", "ひいては538円では"];

let voices = [];              //選べる声(SpeechSynthesisVoice)
let speechRate = 1.0;         //今の速さ(倍率)。自動のときは最後に使った値
let speechJob = null;         //読み上げ中の仕事 {kind, recordId, index, cancelled, wake}

const voiceIdOf = (voice) => (voice ? `${voice.name}|${voice.lang}` : "");
const speechSleep = (seconds) => new Promise((resolve) => {
  //中断されたらすぐ起きられるよう、起こす関数を今の仕事に預けておく
  const timer = setTimeout(resolve, seconds * 1000);
  if (speechJob) speechJob.wake = () => { clearTimeout(timer); resolve(); };
});

/*
  一覧に出さない声(12月22日に、MacとWindowsで声ごとに測って決めた)
  ・オンラインの声(Windowsの「七海 Online」など): 2倍より速くならず、途中に間が入ることもあった
  ・Macの下の8つ: 速さも音量も変えられず、読みも不自然
  外すと声が1つも残らないときは、外さずに出す
*/
const UNUSABLE_MAC_VOICES = ["Eddy", "Flo", "Grandma", "Grandpa", "Reed", "Rocko", "Sandy", "Shelley"];
const isUsableVoice = (v) => v.localService && !UNUSABLE_MAC_VOICES.includes(v.name.split(" (")[0].trim());

function loadVoices() {
  if (!speechSupported) return;
  const all = speechSynthesis.getVoices();
  const japanese = all.filter((v) => v.lang.toLowerCase().replace("_", "-").startsWith("ja"));
  const usable = japanese.filter(isUsableVoice);
  //日本語の声が1つもない環境(言語パックが入っていないWindowsなど)では、すべての声を出す
  voices = usable.length ? usable : japanese.length ? japanese : all;
  const select = $("setVoice");
  if (!voices.length) {
    select.innerHTML = `<option value="">(声が見つかりません)</option>`;
  } else {
    select.innerHTML = voices.map((v) => {
      const id = voiceIdOf(v);
      return `<option value="${esc(id)}">${esc(v.name)}${v.localService ? "" : "(オンライン)"}${japanese.length ? "" : `(${esc(v.lang)})`}</option>`;
    }).join("");
    select.value = currentVoice() ? voiceIdOf(currentVoice()) : "";
  }
  $("setKanaFrom").value = kanaFromDigits();
  showSpeechModel();
  showMeasureBanner();
}

//「大きい桁とみなす桁数」(声が数字を一桁ずつ読み始める桁数)は、声ごとに違う。
//12月22日に測ったところ、MacのKyokoは16桁、Windowsの声(Microsoft…)はどれも17桁からだった。
//16にしておけば読み間違いは起きないが、17から一桁ずつ読む声では、16桁の数を不必要にひらがなにする
function defaultKanaFromDigits(voice) {
  return voice && /microsoft/i.test(voice.name) ? 17 : 16;
}

//千の位の1を「せん」と読ませるか(11,000を「いちまんせん」)。Windowsの声(Microsoft…)だけで使う。
//12月22日に聞き比べたところ、MacのKyokoは「千」のあとに間が入り、数字のまま渡すより不自然だった
function usesSenReading(voice = currentVoice()) {
  return Boolean(voice) && /microsoft/i.test(voice.name);
}

function kanaFromDigits(voice = currentVoice()) {
  const saved = settings.speech_kana_from_digits_by_voice[voiceIdOf(voice)];
  return Number.isInteger(saved) ? saved : defaultKanaFromDigits(voice);
}

//保存してある声ごとの桁数を読む。声ごとに持つ前(12月21日まで)に16から変えていた人は、
//その値を、そのとき選んでいた声のものとして引き継ぐ
function loadKanaFromDigitsByVoice(saved) {
  const result = {};
  const source = saved.speech_kana_from_digits_by_voice;
  if (source && typeof source === "object") {
    for (const [voiceId, value] of Object.entries(source)) {
      const digits = typeof value === "number" ? clampSetting("speech_kana_from_digits", value) : null;
      if (digits !== null) result[voiceId] = digits;
    }
  } else if (typeof saved.speech_kana_from_digits === "number" && saved.speech_kana_from_digits !== 16 && saved.speech_voice_name) {
    const digits = clampSetting("speech_kana_from_digits", saved.speech_kana_from_digits);
    if (digits !== null) result[saved.speech_voice_name] = digits;
  }
  return result;
}

//設定の声。保存した声がこのPCにない場合は、一覧の先頭(日本語の声)を使う
function currentVoice() {
  return voices.find((v) => voiceIdOf(v) === settings.speech_voice_name) || voices[0] || null;
}

function speechOptions() {
  return {
    style: settings.speech_reading_style,
    kana_from_digits: kanaFromDigits(),
    sen_reading: usesSenReading(),
    voice_id: voiceIdOf(currentVoice()),
    auto_rate: settings.auto_rate,
    rate: speechRate,
    target_seconds: settings.speech_target_seconds,
    pause_seconds: settings.pause_seconds,
    answer_rate: settings.speech_answer_rate,
  };
}

/*
  1フレーズを読み、終わるまで待つ。
  戻り値: {ok, seconds(指示してから読み終わるまで), latency(声が出るまで), speech(話した時間)}
  ブラウザによっては、終わりの知らせ(onend)が来ないことがあるので、
  timeoutSeconds たっても終わらなければ失敗として扱う。
*/
//voice: 読む声(省略すると設定の声)。volume: 音量(0で音を出さない。速さの表を自動で測るときに使う)
function speakOnce(text, rate, timeoutSeconds = 20, { voice = currentVoice(), volume = 1 } = {}) {
  return new Promise((resolve) => {
    const utterance = new SpeechSynthesisUtterance(text);
    if (voice) { utterance.voice = voice; utterance.lang = voice.lang; } else { utterance.lang = "ja-JP"; }
    utterance.rate = rate;
    utterance.volume = volume;
    const started = performance.now();
    let voiceStarted = null;
    let finished = false;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (speechJob) { speechJob.utterance = null; speechJob.abortSpeak = null; }
      resolve(result);
    };
    const timer = setTimeout(() => { speechSynthesis.cancel(); finish({ ok: false, error: "読み上げが終わりませんでした" }); }, timeoutSeconds * 1000);
    utterance.onstart = () => { voiceStarted = performance.now(); };
    utterance.onend = () => {
      const ended = performance.now();
      const begin = voiceStarted ?? started;
      finish({ ok: true, seconds: (ended - started) / 1000, latency: (begin - started) / 1000, speech: (ended - begin) / 1000 });
    };
    utterance.onerror = (e) => finish({ ok: false, error: e.error || "不明なエラー" });
    //読み終わる前に片付けられて、終わりの知らせが来なくなるのを防ぐため、仕事に持たせておく。
    //中断したときに知らせが来ないブラウザもあるので、待つのをやめる関数も預けておく
    if (speechJob) {
      speechJob.utterance = utterance;
      speechJob.abortSpeak = () => finish({ ok: false, error: "中断" });
    }
    speechSynthesis.speak(utterance);
  });
}

//読み上げ・測定を始める準備。ほかの仕事が動いていればfalse
async function beginSpeechJob(job) {
  if (!speechSupported) {
    setStatus("このブラウザは読み上げに対応していません。EdgeかChrome、Safariで開いてください", "error");
    return false;
  }
  if (speechJob) return false;
  speechJob = { cancelled: false, wake: null, utterance: null, abortSpeak: null, ...job };
  speechSynthesis.cancel();          //前の読み残しを消す
  await new Promise((r) => setTimeout(r, 50));   //消した直後に読むと、読み落とすブラウザがあるため
  updatePlayButtons();
  return true;
}

function endSpeechJob() {
  speechJob = null;
  updatePlayButtons();
  if (currentRecord) measureCarryScales(currentRecord);   //読み上げの間は休んでいた
}

//いま動いている読み上げ・測定(声の速さをまとめて測っている間も含める。その間は再生できない)
const busySpeech = () => speechJob;
//問題などを読み上げている(声の速さをまとめて測っている間は含めない)
const readingNow = () => Boolean(speechJob) && !isAutoMeasuring();

//読み上げ・測定を止める(何も動いていなければ何もしない)。答えを待っていたら、それもやめる
//読み上げ・測定を止める。声の速さをまとめて測っているときは、帯の「やめる」(stopMeasuring)でだけ止める
//(新しく作った・記録を開いた・タブを移ったときに、測定まで止めないため)
function stopReading({ stopMeasuring = false } = {}) {
  dropPendingAnswer();
  if (!speechJob || (isAutoMeasuring() && !stopMeasuring)) return;
  speechJob.cancelled = true;
  if (speechJob.wake) speechJob.wake();
  if (speechSupported) speechSynthesis.cancel();
  if (speechJob.abortSpeak) speechJob.abortSpeak();
}

//再生時間の欄の文字。この画面で読んだ結果があればそれを、なければ記録の再生時間を出す
function durationText(problem, index) {
  if (durationNotes[index] !== undefined) return durationNotes[index];
  return problem.playback_time != null ? `再生時間: ${Number(problem.playback_time).toFixed(2)}秒` : "";
}

//record: 読み上げを始めたときの記録。別のタブに移っていても、戻ったときに出るよう覚えておく
function setDurationNote(record, index, text) {
  const tab = tabs.find((t) => t.record === record);
  if (tab) tab.durationNotes[index] = text;
  if (record !== currentRecord) return;
  const el = $("problems").querySelector(`[data-duration="${index}"]`);
  if (el) el.textContent = text;
}

//再生ボタンの表示。読み上げ中は、その問題のボタンだけを「中止」にして、ほかは押せなくする。
//答えを待っている問題のボタンは「答えを読む」にする
function updatePlayButtons() {
  for (const button of $("problems").querySelectorAll(".play-btn")) {
    const playing = speechJob && speechJob.kind === "problem" && currentRecord
      && speechJob.recordKey === viewKey(currentRecord) && speechJob.index === Number(button.dataset.play);
    const answer = isAnswerPending(Number(button.dataset.play));
    button.textContent = playing ? "■ 中止" : answer ? "答えを読む" : "▶\uFE0E 再生";
    button.classList.toggle("answer", answer);
    button.classList.toggle("playing", Boolean(playing));
    button.disabled = !speechSupported || (Boolean(busySpeech()) && !playing);
    button.title = isAutoMeasuring() ? MEASURING_MESSAGE : "";
  }
  const busy = busySpeech();
  $("btnVoiceTry").disabled = Boolean(busy) && busy.kind !== "try";
  $("btnVoiceTry").textContent = busy && busy.kind === "try" ? "止める" : "試しに読む";
  $("btnRateMeasure").disabled = Boolean(busy) && busy.kind !== "measure";
  $("btnRateMeasure").textContent = busy && busy.kind === "measure" ? "測定を中断" : "この声の速さを測る";
  showMeasureBanner();
}

function showRate() {
  $("setRate").value = speechRate.toFixed(2);
  $("setRate").disabled = settings.auto_rate;
  syncSliders();
}

/* ---------- 答えの読み上げ ---------- */
//設定の「答えを読む」が自動なら、問題を読み終えたあと、間をおいて続けて読む。
//「Enterキーで読む」なら、その問題の答えを待つ状態(pendingAnswer)にして、ボタンかEnterで読む。
//答えは、目標秒数・再生時間・速さの学び直しには含めない。隠している問題は、読んでも隠したままにする。

//{recordKey, index, parts, predicted, rate, message(ステータスバーに出した案内)}。待っていなければnull
let pendingAnswer = null;

const isAnswerPending = (index) => Boolean(pendingAnswer && currentRecord)
  && pendingAnswer.recordKey === viewKey(currentRecord) && pendingAnswer.index === index;

//答えを読まずに、待つのをやめる
function dropPendingAnswer() {
  if (!pendingAnswer) return;
  if ($("status").textContent === pendingAnswer.message) resetStatus();   //「Enterキーか…」の案内を消す
  pendingAnswer = null;
  updatePlayButtons();
}

//「ただいまの答え」「◯◯円」と読む(読み上げの仕事の中で呼ぶ)。
//戻り値: 読み終えたら"done"、止められたら"cancelled"、失敗したら"failed: 理由"
async function speakAnswer(job, answer, waitSeconds) {
  if (waitSeconds > 0) await speechSleep(waitSeconds);
  for (let i = 0; i < answer.parts.length; i++) {
    if (i > 0 && settings.speech_answer_gap_seconds > 0) await speechSleep(settings.speech_answer_gap_seconds);
    if (job.cancelled) return "cancelled";
    const result = await speakOnce(answer.parts[i], answer.rate, 5 + answer.predicted[i] * 4);
    if (job.cancelled) return "cancelled";
    if (!result.ok) return `failed: ${result.error}`;
  }
  return "done";
}

function showAnswerResult(index, outcome) {
  if (outcome === "done") setStatus(`${index + 1}問目の答えを読みました`, "success");
  else if (outcome === "cancelled") setStatus("答えの読み上げを中止しました");
  else setStatus(`答えの読み上げに失敗しました: ${outcome.replace("failed: ", "")}`, "error");
}

//待っている答えを読む
async function readPendingAnswer() {
  const answer = pendingAnswer;
  if (busySpeech() || !answer) return;
  pendingAnswer = null;
  if (!(await beginSpeechJob({ kind: "problem", recordKey: answer.recordKey, index: answer.index }))) return;
  const job = speechJob;
  setStatus(`${answer.index + 1}問目の答えを読み上げています…`, "info", null);
  const outcome = await speakAnswer(job, answer, 0);
  endSpeechJob();
  showAnswerResult(answer.index, outcome);
}

//Escで待つのをやめる(作成結果を見ているときだけ。Enterで読むのは「キー操作」のplayByKey())
function onAnswerKey(e) {
  if (e.key !== "Escape" || !pendingAnswer || busySpeech() || !isResultShown() || document.querySelector("dialog[open]") || isImeKey(e)) return;
  e.preventDefault();   //問題の選択は外さない
  dropPendingAnswer();
  setStatus("答えを読まずに終わりました");
}

//設定の、いまの「答えを読む」では使わない間の欄を押せなくする
function showAnswerSettings() {
  $("setAnswerWait").disabled = settings.speech_answer_mode !== "auto";
  for (const id of ["setAnswerRate", "setAnswerGap"]) $(id).disabled = settings.speech_answer_mode === "none";
  syncSliders();
}

/* ---------- 問題の読み上げ ---------- */

async function playProblem(index) {
  if (!currentRecord) return;
  if (isAutoMeasuring()) { setStatus(MEASURING_MESSAGE, "error"); return; }
  if (!busySpeech() && isAnswerPending(index)) { readPendingAnswer(); return; }
  if (busySpeech()) {
    //読み上げ中の問題のボタン(「中止」)を押したら止める
    if (speechJob.kind === "problem" && speechJob.recordKey === viewKey(currentRecord) && speechJob.index === index) {
      stopReading();
      setStatus("読み上げを中止しています…", "info", null);
    } else {
      setStatus("ほかの読み上げ中です。終わってからもう一度お試しください", "error");
    }
    return;
  }
  const record = currentRecord;
  const problem = record.problems[index];
  if (!problem) return;
  pendingAnswer = null;   //前の問題の答えを待っていたら、やめる
  markProblem(index);
  if (!(await beginSpeechJob({ kind: "problem", recordKey: viewKey(record), index }))) return;
  const job = speechJob;
  const options = speechOptions();

  let elapsed = null;        //「願いましては」を除いた再生時間(最後まで読めたときだけ)
  let bodyStarted = null;
  let bodySeconds = null;    //止めたところまでの時間(「願いましては」を除く)
  let errorMessage = null;
  let readingStatus = null;
  let answer = null;         //このあと読む答え(読まないときはnull)
  const observations = [];   //学び直しの呼び出し(終わったあとにまとめて待つ)
  try {
    const plan = JSON.parse(await callPy("plan_reading", JSON.stringify(problem.terms), JSON.stringify(options)));
    const rate = plan.rate;
    if (settings.auto_rate) { speechRate = rate; showRate(); }
    readingStatus = `${index + 1}問目を読み上げています…(速さ ${rate.toFixed(2)}倍・見積もり ${plan.predicted_total.toFixed(1)}秒)`;
    setStatus(readingStatus, "info", null);
    setDurationNote(record, index, "読み上げ中…");

    for (let i = 0; i < plan.parts.length && !job.cancelled; i++) {
      const phrase = plan.parts[i];
      if (i === 1) bodyStarted = performance.now();
      const result = await speakOnce(phrase, rate, 5 + plan.predicted[i] * 4);
      if (job.cancelled) break;
      if (!result.ok) { errorMessage = result.error; break; }
      if (i === 0) {
        //「願いましては」は学び直しに使わない。あとの間(設定)は、再生時間に含めない(次の数を読み始めてから測る)
        if (settings.speech_opening_pause_seconds > 0) await speechSleep(settings.speech_opening_pause_seconds);
        continue;
      }
      observations.push(callPy("observe_phrase", phrase, result.seconds, rate, options.voice_id, options.style, options.kana_from_digits));
      if (i < plan.parts.length - 1 && settings.pause_seconds > 0) await speechSleep(settings.pause_seconds);
    }
    if (bodyStarted !== null) bodySeconds = (performance.now() - bodyStarted) / 1000;
    if (!job.cancelled && !errorMessage) elapsed = bodySeconds;
    if (elapsed !== null && settings.speech_answer_mode !== "none") {
      answer = { recordKey: viewKey(record), index, parts: plan.answer_parts, predicted: plan.answer_predicted, rate: options.answer_rate };
    }
  } catch (e) {
    errorMessage = errorText(e);
  }

  try {
    await Promise.all(observations);
    //再生時間は、記録なら記録に、お気に入りならお気に入りのコピーに書く
    const targetId = record.kind === "favorite" ? record.favorite_id : record.record_id;
    await callPy("finish_reading", record.kind, targetId, index, elapsed === null ? "" : elapsed.toFixed(2));
    if (elapsed !== null) problem.playback_time = Math.round(elapsed * 100) / 100;
  } catch (e) {
    console.warn("再生時間・補正値を保存できませんでした:", e);
  }
  if (job.cancelled) answer = null;   //保存を待つ間に止められた
  if (answer && settings.speech_answer_mode === "auto") {
    setDurationNote(record, index, `再生時間: ${elapsed.toFixed(2)}秒`);
    setStatus(`再生時間 ${elapsed.toFixed(2)}秒。続けて答えを読みます…`, "info", null);
    const outcome = await speakAnswer(job, answer, settings.speech_answer_wait_seconds);
    endSpeechJob();
    showSpeechModel();
    if (record === currentRecord) showAnswerResult(index, outcome);
    else resetStatus();
    return;
  }
  pendingAnswer = answer;
  endSpeechJob();
  showSpeechModel();

  let message;
  if (errorMessage) {
    setDurationNote(record, index, "");
    message = [`読み上げに失敗しました: ${errorMessage}`, "error"];
  } else if (elapsed === null) {
    //「願いましては」の途中で止めたときは、時間を出さない
    setDurationNote(record, index, bodySeconds === null ? "中止" : `中止(${bodySeconds.toFixed(2)}秒)`);
    message = ["読み上げを中止しました"];
  } else {
    setDurationNote(record, index, `再生時間: ${elapsed.toFixed(2)}秒`);
    const target = settings.auto_rate ? `(目標 ${settings.speech_target_seconds}秒)` : "";
    message = answer ? [`再生時間 ${elapsed.toFixed(2)}秒${target}。Enterキーか「答えを読む」で、答えを読みます`, "success", null]
      : [`読み上げが完了しました。再生時間 ${elapsed.toFixed(2)}秒${target}`, "success", 8000];
  }
  if (answer) answer.message = message[0];
  //別のタブに移った・新しく作ったために止まった場合は、「読み上げています」を消すだけにする
  if (record === currentRecord) setStatus(...message);
  else if ($("status").textContent === readingStatus) resetStatus();
}

//今の声・速さ・読ませ方で短い問題を読む(声の聞こえ方を確かめる)
async function tryVoice() {
  if (isAutoMeasuring()) { setStatus(MEASURING_MESSAGE, "error"); return; }
  if (busySpeech()) { if (speechJob.kind === "try") stopReading(); return; }
  if (!(await beginSpeechJob({ kind: "try" }))) return;
  const job = speechJob;
  try {
    for (const phrase of VOICE_TRY_TEXT) {
      const result = await speakOnce(phrase, speechRate);
      if (job.cancelled || !result.ok) break;
      const pause = phrase === VOICE_TRY_TEXT[0] ? settings.speech_opening_pause_seconds : settings.pause_seconds;
      if (pause > 0) await speechSleep(pause);
    }
  } finally {
    endSpeechJob();
  }
}

//この声の速さの表を作る(倍率ごとに同じフレーズを読んで、話した時間を測る)
//1つの声を、倍率を変えて読み、[[倍率, 話した秒数], ...]を返す。止めた・読めなかったときは {error}。
//その声で最初の1回は遅くなりやすい(12月22日の測定)ので、測る前に1回読んで捨てる
async function readRateSamples(job, voice, volume, onProgress) {
  const formatted = JSON.parse(await callPy("format_number", MEASURE_NUMBER, settings.speech_reading_style, kanaFromDigits(voice)));
  const phrase = formatted.text + "円なり";
  const warmup = await speakOnce(phrase, 1.0, 20, { voice, volume });
  if (job.cancelled) return { error: "cancelled", phrase };
  if (!warmup.ok) return { error: warmup.error, phrase };
  await speechSleep(0.3);
  const rows = [];
  for (const rate of MEASURE_RATES) {
    const speeches = [];
    for (let k = 0; k < MEASURE_REPEAT; k++) {
      onProgress(rate, k);
      const result = await speakOnce(phrase, rate, 20, { voice, volume });
      if (job.cancelled) return { error: "cancelled", phrase };
      if (!result.ok) return { error: result.error, phrase };
      speeches.push(result.speech);
      await speechSleep(0.3);
    }
    rows.push([rate, speeches.reduce((a, b) => a + b, 0) / speeches.length]);
  }
  return { rows, phrase };
}

async function measureRateCurve() {
  if (busySpeech()) {
    if (speechJob.kind === "measure") stopReading();
    return;
  }
  if (!(await beginSpeechJob({ kind: "measure" }))) return;
  const job = speechJob;
  const message = $("rateMeasureMsg");
  message.hidden = false;
  const voice = currentVoice();
  const voiceId = voiceIdOf(voice);
  try {
    message.textContent = "測っています…";
    const sample = await readRateSamples(job, voice, 1, (rate, k) => {
      message.textContent = `測っています: 倍率 ${rate.toFixed(1)}(${k + 1}/${MEASURE_REPEAT}回目)…`;
    });
    if (sample.error === "cancelled") { message.textContent = "測定を中断しました。速さの表は変わっていません。"; return; }
    if (sample.error) { message.textContent = `読み上げに失敗したため、測定をやめました(${sample.error})。速さの表は変わっていません。`; return; }
    const { rows, phrase } = sample;
    const fit = JSON.parse(await callPy("measure_rate_curve_and_save", voiceId, JSON.stringify(rows)));
    if (!fit.error) measuredVoiceIds.add(voiceId);
    message.textContent = `読んだ文: ${phrase}\n倍率\t話した時間\n`
      + rows.map(([rate, seconds]) => `${rate.toFixed(1)}\t${seconds.toFixed(2)}秒`).join("\n")
      + (fit.error ? `\n\n${fit.error}` : "\n\nこの声の速さの表を記録しました。これまでの補正の集計は捨てて、次の読み上げから学び直します。");
    setStatus(fit.error ? "速さの表を作れませんでした" : "この声の速さの表を記録しました", fit.error ? "error" : "success");
  } catch (e) {
    message.textContent = "測定に失敗しました: " + errorText(e);
  } finally {
    endSpeechJob();
    showSpeechModel();
  }
}

/* ---------- 速さの表を、音を出さずにまとめて測る ---------- */
//速さの表がまだない声を、音量0で1つずつ測る(1つの声に約1分。選んでいる声が先)。
//12月22日にMacとWindowsで確かめたところ、一覧に出す声はどれも音量0で音が出ず、
//話す時間も音ありと同じだった(音が出てしまうMacの8つの声は、一覧から外している)。
//・まだ測っていない声があると、ホームの上の帯で「測りますか」と聞く(「あとで」なら、次に開いたときにまた聞く)。
//  設定の「読み上げ」のボタンからも始められる
//・測っている間は、読み上げを再生できない(帯の「やめる」でやめられる。測り終えた声の表は残る)
//・「はい」を押したことが、ブラウザの「ページを操作するまで読み上げを許さない」決まりへの操作にもなる
let measuredVoiceIds = new Set();    //速さの表がある声のID
const skippedVoiceIds = new Set();   //このページを開いている間は測らない声(測れなかった・表を消した)
let measureBannerDismissed = false;  //「あとで」・「やめる」を押した(次に開いたときにまた聞く)
let measureProgress = null;          //測っている間の進み具合 {done, total, index, count, voiceName}
const MEASURE_READS_PER_VOICE = MEASURE_RATES.length * MEASURE_REPEAT;
const MEASURE_SECONDS_PER_VOICE = 60;   //1つの声にかかる時間の目安(帯の「約◯分」に使う)
const MEASURING_MESSAGE = "声の速さを測っています。測り終えると再生できます(ホームの「やめる」で、測るのをやめられます)";

const isAutoMeasuring = () => Boolean(speechJob && speechJob.kind === "auto-measure");

async function refreshMeasuredVoices() {
  try {
    measuredVoiceIds = new Set(JSON.parse(await callPy("measured_voices")));
  } catch (e) {
    console.warn("速さの表を測った声を読み込めませんでした:", e);
  }
}

//まだ測っていない声。選んでいる声を先にする
function voicesToMeasure() {
  const waiting = voices.filter((v) => !measuredVoiceIds.has(voiceIdOf(v)) && !skippedVoiceIds.has(voiceIdOf(v)));
  const selected = currentVoice();
  return waiting.includes(selected) ? [selected, ...waiting.filter((v) => v !== selected)] : waiting;
}

//ホームの帯と、設定の「まだ測っていない声を測る」ボタン
function showMeasureBanner() {
  const measuring = isAutoMeasuring() && Boolean(measureProgress);
  const waiting = speechSupported && callPy ? voicesToMeasure() : [];
  const button = $("btnRateMeasureAll");
  button.textContent = measuring ? "測るのをやめる" : waiting.length ? `まだ測っていない声を測る(${waiting.length}つ)` : "どの声も測ってあります";
  button.disabled = !measuring && (!waiting.length || Boolean(speechJob));
  const banner = $("measureBanner");
  banner.hidden = !measuring && (measureBannerDismissed || !waiting.length);
  if (banner.hidden) return;
  $("btnMeasureYes").hidden = $("btnMeasureLater").hidden = measuring;
  $("btnMeasureStop").hidden = !measuring;
  $("measureBannerBar").hidden = !measuring;
  if (measuring) {
    const p = measureProgress;
    const restMinutes = Math.max(1, Math.round((p.total - p.done) / MEASURE_READS_PER_VOICE * MEASURE_SECONDS_PER_VOICE / 60));
    $("measureBannerTitle").textContent = `声の速さを測っています(${p.index + 1}/${p.count}: ${p.voiceName})`;
    $("measureBannerDetail").textContent = `音は出ません。あと約${restMinutes}分。測っている間は、読み上げを再生できません`;
    $("measureBannerBar").firstElementChild.style.width = `${Math.round(p.done / p.total * 100)}%`;
  } else {
    $("measureBannerTitle").textContent = measuredVoiceIds.size
      ? `まだ速さを測っていない声が${waiting.length}つあります。測っておきますか？`
      : "この端末の声の速さを、音を出さずに測っておきますか？";
    $("measureBannerDetail").textContent = `読み上げを、目標秒数に合わせやすくなります。測る声は${waiting.length}つで、約${Math.ceil(waiting.length * MEASURE_SECONDS_PER_VOICE / 60)}分かかります。測っている間は、読み上げを再生できません`;
  }
}

async function measureAllVoices() {
  if (isAutoMeasuring()) { stopReading({ stopMeasuring: true }); return; }
  const targets = voicesToMeasure();
  if (!targets.length || speechJob) return;
  //Safariは、最初の読み上げを、ボタンを押した処理の中で始めないと読まないことがあるので、音のない短い読み上げを先に通す
  const unlock = new SpeechSynthesisUtterance(" ");
  unlock.volume = 0;
  speechSynthesis.speak(unlock);
  measureProgress = { done: 0, total: targets.length * MEASURE_READS_PER_VOICE, index: 0, count: targets.length, voiceName: targets[0].name };
  if (!(await beginSpeechJob({ kind: "auto-measure" }))) { measureProgress = null; return; }
  const job = speechJob;
  let measured = 0;
  let notAllowed = false;
  const failed = [];
  try {
    for (const [index, voice] of targets.entries()) {
      Object.assign(measureProgress, { index, voiceName: voice.name, done: index * MEASURE_READS_PER_VOICE });
      job.voice = voice;
      showMeasureBanner();
      showSpeechModel();
      const voiceId = voiceIdOf(voice);
      const sample = await readRateSamples(job, voice, 0, () => { measureProgress.done++; showMeasureBanner(); });
      if (sample.error === "cancelled") break;
      if (sample.error === "not-allowed") { notAllowed = true; break; }   //ブラウザが読み上げを許していない
      let fit = null;
      if (!sample.error) {
        try { fit = JSON.parse(await callPy("measure_rate_curve_and_save", voiceId, JSON.stringify(sample.rows))); } catch (e) { console.warn(e); }
      }
      if (fit && !fit.error) {
        measuredVoiceIds.add(voiceId);
        measured++;
      } else {
        console.warn(`「${voice.name}」の速さを測れませんでした:`, sample.error || (fit && fit.error));
        skippedVoiceIds.add(voiceId);
        failed.push(voice.name);
      }
    }
  } finally {
    const cancelled = job.cancelled;
    measureProgress = null;
    endSpeechJob();
    showSpeechModel();
    if (cancelled) {
      measureBannerDismissed = true;
      setStatus(`声の速さを測るのをやめました${measured ? `(${measured}つの声は測り終えています)` : ""}。次に開いたときに、また聞きます`);
    } else if (notAllowed) {
      setStatus("ブラウザが読み上げを許しませんでした。もう一度「はい」を押してください", "error");
    } else if (failed.length) {
      setStatus(`${measured}つの声の速さを測りました。測れなかった声: ${failed.join("・")}`, "warn");
    } else {
      setStatus(`声の速さを測りました(${measured}つの声)`, "success", 8000);
    }
    showMeasureBanner();
  }
}

function bindMeasureBanner() {
  $("btnMeasureYes").addEventListener("click", measureAllVoices);
  $("btnMeasureStop").addEventListener("click", measureAllVoices);
  $("btnRateMeasureAll").addEventListener("click", measureAllVoices);
  $("btnMeasureLater").addEventListener("click", () => {
    measureBannerDismissed = true;
    showMeasureBanner();
    setStatus("あとで測ります。設定の「読み上げ」からも測れます");
  });
}

//速さの表・補正値を消す操作の共通部分。fnは、元に戻すためのデータを返すPythonの関数
async function changeCalibration(fn, args, message, label) {
  try {
    const undo = await callPy(fn, ...args);
    offerUndo(message, label, async () => {
      await callPy("restore_voice_calibration", undo);
      showSpeechModel();
    });
  } catch (e) {
    setStatus("速さの表・補正値を変えられませんでした: " + errorText(e), "error");
  }
  showSpeechModel();
}

function clearRateCurve() {
  skippedVoiceIds.add(voiceIdOf(currentVoice()));   //消した声は、このページを開いている間はまとめて測る対象にしない
  measuredVoiceIds.delete(voiceIdOf(currentVoice()));
  return changeCalibration("clear_rate_curve_and_save", [voiceIdOf(currentVoice())],
    "この声の速さの表を消しました", "速さの表を消す操作");
}

function resetTimingModel() {
  return changeCalibration("reset_timing_model_and_save", [voiceIdOf(currentVoice()), settings.speech_reading_style, kanaFromDigits()],
    "補正値を初期値に戻しました", "補正値のリセット");
}

//今の声・読ませ方の補正値と、速さの表を測ったかどうかを出す
async function showSpeechModel() {
  if (!callPy) return;
  try {
    const model = JSON.parse(await callPy("timing_model", voiceIdOf(currentVoice()), settings.speech_reading_style, kanaFromDigits()));
    const voice = currentVoice();
    const autoMeasuring = speechJob && speechJob.kind === "auto-measure" && speechJob.voice === voice;
    $("speechModel").innerHTML = `<span>声: <b>${esc(voice ? voice.name : "(既定)")}</b></span>`
      + `<span>速さの表: <b>${model.curve ? "測定済み" : autoMeasuring ? "音を出さずに測っています…" : "未測定"}</b>${model.curve || autoMeasuring ? "" : "(倍率に反比例とみなす)"}</span>`
      + `<span>固定分 <b>${model.fixed_seconds.toFixed(3)}</b>秒</span>`
      + `<span>1拍あたり <b>${model.seconds_per_mora.toFixed(3)}</b>秒(倍率1.0)</span>`
      + `<span class="muted">学んだ実測の重み ${model.weight}${model.weight ? "" : "(まだ実測なし)"}</span>`;
  } catch (e) {
    $("speechModel").textContent = "補正値を読み込めませんでした: " + errorText(e);
  }
}

//保存した補正値と、最後に使った速さを読み込む(起動時)
async function loadSpeechState() {
  try {
    const state = JSON.parse(await callPy("load_speech_state"));
    if (Number.isFinite(state.rate) && state.rate > 0) speechRate = state.rate;
  } catch (e) {
    console.warn("読み上げの補正値を読み込めませんでした:", e);
  }
  showRate();
}

async function saveRate(value) {
  let rate = Number(value);
  if (!Number.isFinite(rate) || value === "") rate = speechRate;
  speechRate = Math.min(3, Math.max(0.3, Math.round(rate * 100) / 100));
  showRate();
  try {
    await callPy("save_speech_state", String(speechRate));
    setSavedStatus("設定を保存しました");
  } catch (e) {
    setStatus("設定の保存に失敗しました: " + errorText(e), "error");
  }
}

function bindSpeechSettings() {
  $("problems").addEventListener("click", (e) => {
    const button = e.target.closest(".play-btn");
    if (button) playProblem(Number(button.dataset.play));
  });
  //Escで読み上げ・測定を止める(印刷の設定やキーの一覧が開いているときは、それを閉じるだけ)
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && readingNow() && !document.querySelector("dialog[open]")) {
      e.preventDefault();   //問題の選択は外さない(キー操作のEscより先に動く)
      stopReading();
      setStatus("読み上げを中止しています…", "info", null);
    }
  });
  document.addEventListener("keydown", onAnswerKey);
  for (const radio of document.querySelectorAll('input[name="answerMode"]')) {
    radio.addEventListener("change", () => {
      dropPendingAnswer();
      saveSetting("speech_answer_mode", radio.value);
      showAnswerSettings();
    });
  }

  $("setVoice").addEventListener("change", (e) => {
    $("rateMeasureMsg").hidden = true;   //前の声の測定結果は消す
    saveSetting("speech_voice_name", e.target.value);
    $("setKanaFrom").value = kanaFromDigits();   //大きい桁とみなす桁数は声ごと
  });
  for (const [id, key] of [["setTarget", "speech_target_seconds"], ["setPause", "pause_seconds"], ["setOpeningPause", "speech_opening_pause_seconds"],
    ["setAnswerRate", "speech_answer_rate"], ["setAnswerWait", "speech_answer_wait_seconds"], ["setAnswerGap", "speech_answer_gap_seconds"]]) {
    $(id).addEventListener("change", (e) => {
      const value = clampSetting(key, e.target.value);
      e.target.value = value === null ? settings[key] : value;
      if (value !== null) saveSetting(key, value);
    });
  }
  //大きい桁とみなす桁数は、いま選んでいる声のものとして保存する
  $("setKanaFrom").addEventListener("change", (e) => {
    const value = clampSetting("speech_kana_from_digits", e.target.value);
    e.target.value = value === null ? kanaFromDigits() : value;
    if (value === null) return;
    const byVoice = { ...settings.speech_kana_from_digits_by_voice, [voiceIdOf(currentVoice())]: value };
    saveSetting("speech_kana_from_digits_by_voice", byVoice);
  });
  $("setAutoRate").addEventListener("change", (e) => { saveSetting("auto_rate", e.target.checked); showRate(); });
  $("setRate").addEventListener("change", (e) => saveRate(e.target.value));
  $("setReadingStyle").addEventListener("change", (e) => saveSetting("speech_reading_style", e.target.value));
  $("btnVoiceTry").addEventListener("click", tryVoice);
  $("btnRateMeasure").addEventListener("click", measureRateCurve);
  $("btnRateClear").addEventListener("click", clearRateCurve);
  $("btnModelReset").addEventListener("click", resetTimingModel);

  if (speechSupported) {
    loadVoices();
    speechSynthesis.addEventListener("voiceschanged", loadVoices);
    bindMeasureBanner();
  } else {
    $("speechUnsupported").hidden = false;
    $("setVoice").innerHTML = `<option value="">(読み上げに対応していません)</option>`;
    for (const id of ["setVoice", "btnVoiceTry", "btnRateMeasure", "btnRateClear", "btnModelReset"]) $(id).disabled = true;
  }
}


/* ============================================================
   記録の書き出し・読み込み
   ============================================================ */

//今日の日時を「20261211_093000」の形にする(ファイル名用。端末の時刻で)
function localStamp() {
  const d = new Date();
  const two = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}_${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
}

//記録・お気に入りを書き換えるPythonの関数。呼んだあとに「未書き出し」の表示を更新する
const DATA_CHANGING_FUNCTIONS = new Set([
  "generate_and_save", "update_memo", "update_record_name_and_tags", "delete_record", "restore_record",
  "finish_reading", "toggle_favorite", "remove_favorite", "restore_favorite", "update_favorite_name_and_tags",
  "update_favorite_memo", "import_files", "mark_exported",
]);

//書き出すもの。選び忘れに気づかないと困るので選択は覚えず、開くたびにすべて選んだ状態から始める
const exportKindBoxes = [...document.querySelectorAll('input[name="exportKind"]')];
//保存先を選べるブラウザか(EdgeとChromeは選べる。Safariは選べないので、そのボタンを出さない)。
//選ぶ画面にはブラウザが警告を出し、消せないので、ふだんの「書き出す」では使わない
const canPickSaveFile = typeof window.showSaveFilePicker === "function";
let unexportedCount = 0;

//ブラウザは、空き容量が足りなくなると、ページの保存領域を自動で消すことがある。消さないように頼む。
//認めるかどうかはブラウザが決める(確認が出るブラウザもあるので、記録を作る・変えるなどしてから、1回だけ頼む)
let protectionAsked = false;

async function askStorageProtection() {
  if (protectionAsked || !navigator.storage || !navigator.storage.persist) return;
  protectionAsked = true;
  try {
    if (!(await navigator.storage.persisted())) await navigator.storage.persist();
  } catch (e) {
    console.warn("保存領域を消さないように頼めませんでした:", e);
  }
  showEngineInfo();
}

//「未書き出し:あり/なし」と、書き出しの画面の件数を更新する
async function refreshExportStatus() {
  try {
    const status = JSON.parse(await callPy("export_status"));
    const { records, favorites } = status;
    unexportedCount = records.unexported + favorites.unexported;
    $("unexportedText").textContent = `未書き出し：${unexportedCount ? "あり" : "なし"}`;
    $("btnUnexported").classList.toggle("pending", unexportedCount > 0);
    $("btnUnexported").title = unexportedCount
      ? `まだ書き出していない記録${records.unexported}件・お気に入り${favorites.unexported}件(押すと書き出しの画面を開きます)`
      : "すべて書き出し済みです(押すと書き出し・読み込みの画面を開きます)";

    const last = (at) => (at ? `前回の書き出し ${at.slice(0, 16).replace("T", " ")}` : "まだ書き出していません");
    const counts = (s) => `全${s.total}件・未書き出し${s.unexported}件(${last(s.exported_at)})`;
    $("exportInfoRecords").textContent = counts(records);
    $("exportInfoFavorites").textContent = counts(favorites);
    $("exportInfoSettings").textContent = last(status.settings.exported_at);
  } catch (e) {
    console.warn("未書き出しの状態を読み込めませんでした:", e);
  }
}

//保存先を選ぶ画面を出す。戻り値: 選んだファイル / "cancel"(やめた) / null(選べないのでダウンロードにする)
async function pickSaveFile(fileName) {
  if (!canPickSaveFile) return null;
  try {
    return await window.showSaveFilePicker({
      suggestedName: fileName,
      types: [{ description: "Y-Genの書き出しファイル", accept: { "application/json": [".json"] } }],
    });
  } catch (e) {
    if (e.name === "AbortError") return "cancel";
    console.warn("保存先を選ぶ画面を出せませんでした:", e);
    return null;
  }
}

function downloadText(fileName, text) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

//chooseFile: trueなら保存先を選ぶ画面を出す。falseならダウンロードに保存する
async function exportBackup(chooseFile) {
  const kinds = exportKindBoxes.filter((box) => box.checked).map((box) => box.value);
  if (!kinds.length) {
    showInputError("書き出すものを1つ以上選んでください");
    return;
  }
  $("btnBackupExport").disabled = $("btnBackupExportTo").disabled = true;
  try {
    //保存先を選ぶ画面は、ボタンを押した直後でないと出せないので、中身を作るより先に出す
    const file = chooseFile ? await pickSaveFile(`ygen_backup_${localStamp()}.json`) : null;
    if (file === "cancel") { setStatus("書き出しをやめました"); return; }
    setStatus("書き出しています…", "info", null);
    const backup = JSON.parse(await callPy("export_backup", JSON.stringify(kinds)));
    let savedAs = `ygen_backup_${localStamp()}.json`;
    if (file) {
      const writable = await file.createWritable();
      await writable.write(backup.text);
      await writable.close();
      savedAs = file.name;
    } else {
      downloadText(savedAs, backup.text);
    }
    await callPy("mark_exported", JSON.stringify(kinds), backup.revision);
    setStatus(file ? `書き出しました(${savedAs})` : `ダウンロードに書き出しました(${savedAs})`, "success", 8000);
  } catch (e) {
    setStatus("書き出しに失敗しました: " + errorText(e), "error");
  } finally {
    $("btnBackupExport").disabled = $("btnBackupExportTo").disabled = false;
  }
}

async function importFiles(fileList) {
  if (!fileList.length) return;
  setStatus("読み込んでいます…", "info", null);
  try {
    const files = [];
    for (const file of fileList) files.push({ name: file.name, text: await file.text() });
    const result = JSON.parse(await callPy("import_files", JSON.stringify(files), $("importSettings").checked));
    if (result.settings_loaded) {
      await loadSettings();
      await loadSpeechState();
      if (speechSupported) loadVoices();
      applyStopwatchSize();
      showGenerationSummary();
      if (currentRecord) renderResult(currentRecord);
    }
    const skipped = (n) => (n ? `(すでにある${n}件は除く)` : "");
    const parts = [`記録を${result.added}件${skipped(result.skipped)}`];
    if (result.favorites_added || result.favorites_skipped) parts.push(`お気に入りを${result.favorites_added}件${skipped(result.favorites_skipped)}`);
    let message = parts.join("、") + "取り込みました。";
    if (result.settings_loaded) message += "設定と速さの表も読み込みました。";
    else if (result.settings_found) message += "ファイルには設定と速さの表も入っていますが、読み込んでいません。";
    if (result.errors.length) {
      message += `読み込めなかったもの: ${result.errors[0]}` + (result.errors.length > 1 ? ` ほか${result.errors.length - 1}件` : "");
    }
    setStatus(message, result.errors.length ? "error" : "success", null);
  } catch (e) {
    setStatus("読み込みに失敗しました: " + errorText(e), "error");
  }
}

function bindExport() {
  $("exportToRow").hidden = !canPickSaveFile;
  $("btnBackupExport").addEventListener("click", () => exportBackup(false));
  $("btnBackupExportTo").addEventListener("click", () => exportBackup(true));
  $("btnBackupImport").addEventListener("click", () => $("fileImport").click());
  $("fileImport").addEventListener("change", async (e) => {
    await importFiles(e.target.files);
    e.target.value = "";
  });
  //未書き出し(か、ブラウザの中に残せていない変更・メモ)があるときだけ、タブを閉じる前にブラウザ標準の確認を出す(文面は変えられない)
  window.addEventListener("beforeunload", (e) => {
    saveAllMemos();
    if (!unexportedCount && !saveFailed && !unsavedMemos.size) return;
    e.preventDefault();
    e.returnValue = "未書き出しの記録があります";   //古いブラウザ用
  });
}


/* ============================================================
   詳細条件
   ============================================================ */
//problem_generator.pyのconfigの任意項目を、詳細条件の画面から指定する。
//settings.jsonの "generation_options" に、既定から変えた項目だけを、configと同じ名前で保存する。
//作成のときは、すべての条件(行)に同じものを渡す。計算モードに合わない項目はPython側
//(condition_rows.py)が外す。行ごとに変えられる項目(ROW_OPTIONS)は、ここの値が行の初期値になる。

let generationOptions = {};

//既定値(problem_generator.DEFAULT_CONFIG_VALUESとnormalize_config()に合わせる)
const GEN_DEFAULT_CROSSINGS_MIN = 1;    //マイナス算の「正から負に変わる回数」の最小
const GEN_DEFAULT_MARGIN = 3;
const GEN_DEFAULT_TIME = 3;
const GEN_DEFAULT_AUTO_MIN = 20;        //割合が自動のときの範囲(%)
const GEN_DEFAULT_AUTO_MAX = 40;
const GEN_DEFAULT_RUN = 2;              //引き算を続けてよい口数

//連続・一括の最長: [下限の欄, 上限の欄, 下限の項目, 上限の項目, 名前]
const RUN_FIELDS = [
  ["gSeqMin", "gSeqMax", "SEQ_MIN", "SEQ_MAX", "連続の最長"],
  ["gBurstMin", "gBurstMax", "BURST_MIN", "BURST_MAX", "一括の最長"],
];

//保存してある値をフォームに出す
function applyGenerationForm() {
  const o = generationOptions;
  setRadio("gRatioMode", o.NEGATIVE_RATIO == null ? "auto" : "fixed");
  $("gRatio").value = o.NEGATIVE_RATIO ?? 30;
  $("gAutoMin").value = o.AUTO_NEGATIVE_RATIO_MIN ?? GEN_DEFAULT_AUTO_MIN;
  $("gAutoMax").value = o.AUTO_NEGATIVE_RATIO_MAX ?? GEN_DEFAULT_AUTO_MAX;
  $("gRun").value = o.MAX_CONSECUTIVE_NEGATIVES ?? GEN_DEFAULT_RUN;
  $("gLeadByLength").checked = o.LEADING_DIGIT_BY_LENGTH !== false;
  $("gLeadPrev").checked = o.LEADING_DIGIT_AVOID_PREVIOUS !== false;
  $("gCrossTerm").checked = o.CROSS_TERM_DIGIT_RULE !== false;
  $("gLast").checked = Boolean(o.ALLOW_NEGATIVE_LAST);
  $("gFirst").checked = Boolean(o.ALLOW_NEGATIVE_FIRST);
  $("gCrossMin").value = o.CROSSINGS_MIN ?? GEN_DEFAULT_CROSSINGS_MIN;
  $("gCrossMax").value = o.CROSSINGS_MAX ?? "";
  setRadio("gSign", o.FINAL_SIGN || "any");
  setRadio("gDepth", o.CROSSING_DEPTH || "same");
  setRadio("gExtend", o.COMPLEMENT_EXTENSION || "forbid");
  setRadio("gCarry", o.CARRY_LEVEL || "");
  for (const [minId, maxId, minKey, maxKey] of RUN_FIELDS) {
    $(minId).value = o[minKey] ?? "";
    $(maxId).value = o[maxKey] ?? "";
  }
  setRadio("gCoverage", o.DIGIT_COVERAGE || "all");
  setRadio("gSameMode", o.SAME_DIGIT_MODE || "strict");
  setRadio("gCapMode", o.SAME_DIGIT_CAP != null ? "fixed" : "auto");
  $("gCap").value = o.SAME_DIGIT_CAP ?? 2;
  $("gMargin").value = o.SAME_DIGIT_MARGIN ?? GEN_DEFAULT_MARGIN;
  setRadio("gRelaxed", o.ALLOW_RELAXED === false ? "false" : "true");
  $("gTime").value = o.TIME_LIMIT_SECONDS ?? GEN_DEFAULT_TIME;
  showGenerationFormState();
  syncSliders();
}

//自動/固定などに合わせて、使わない入力欄をしまう
function showGenerationFormState() {
  const fixedRatio = radioValue("gRatioMode") === "fixed";
  $("gRatioWrap").hidden = !fixedRatio;
  $("gAutoWrap").hidden = fixedRatio;
  const fixed = radioValue("gCapMode") === "fixed";
  $("gCapWrap").hidden = !fixed;
  $("gMarginWrap").hidden = fixed;
}

//整数の入力欄を読む(空欄はnull)。範囲外・整数でないときはErrorにする
function readGenInt(id, label, min, max, allowEmpty = false) {
  const input = $(id);
  input.classList.remove("invalid");
  const text = input.value.trim();
  if (text === "" && allowEmpty) return null;
  const value = Number(text);
  if (text === "" || !Number.isInteger(value) || value < min || value > max) {
    input.classList.add("invalid");
    throw new Error(`「${label}」は${min}〜${max}の整数にしてください`);
  }
  return value;
}

//フォームから、既定から変えた項目だけを集める(正しくなければErrorを投げる)
function readGenerationForm() {
  const o = {};
  if (radioValue("gRatioMode") === "fixed") {
    o.NEGATIVE_RATIO = readGenInt("gRatio", "引き算の割合", 1, 100);
  } else {
    const autoMin = readGenInt("gAutoMin", "引き算の割合(自動の最小)", 1, 100);
    const autoMax = readGenInt("gAutoMax", "引き算の割合(自動の最大)", 1, 100);
    if (autoMin > autoMax) {
      $("gAutoMin").classList.add("invalid");
      $("gAutoMax").classList.add("invalid");
      throw new Error("「引き算の割合(自動)」は、最小を最大以下にしてください");
    }
    if (autoMin !== GEN_DEFAULT_AUTO_MIN) o.AUTO_NEGATIVE_RATIO_MIN = autoMin;
    if (autoMax !== GEN_DEFAULT_AUTO_MAX) o.AUTO_NEGATIVE_RATIO_MAX = autoMax;
  }
  const run = readGenInt("gRun", "引き算を続けてよい口数", 1, 60);
  if (run !== GEN_DEFAULT_RUN) o.MAX_CONSECUTIVE_NEGATIVES = run;
  if (!$("gLeadByLength").checked) o.LEADING_DIGIT_BY_LENGTH = false;
  if (!$("gLeadPrev").checked) o.LEADING_DIGIT_AVOID_PREVIOUS = false;
  if (!$("gCrossTerm").checked) o.CROSS_TERM_DIGIT_RULE = false;
  if ($("gLast").checked) o.ALLOW_NEGATIVE_LAST = true;
  if ($("gFirst").checked) o.ALLOW_NEGATIVE_FIRST = true;
  const crossMin = readGenInt("gCrossMin", "正から負に変わる回数(最小)", 0, 60);
  const crossMax = readGenInt("gCrossMax", "正から負に変わる回数(最大)", 0, 60, true);
  if (crossMax !== null && crossMax < crossMin) {
    $("gCrossMin").classList.add("invalid");
    $("gCrossMax").classList.add("invalid");
    throw new Error("「正から負に変わる回数」の最大は、最小以上にしてください");
  }
  for (const [minId, maxId, minKey, maxKey, label] of RUN_FIELDS) {
    const shortest = readGenInt(minId, `${label}(下限)`, 2, LIMITS.digits, true);
    const longest = readGenInt(maxId, `${label}(上限)`, 1, LIMITS.digits, true);
    if (shortest !== null && longest !== null && shortest > longest) {
      $(minId).classList.add("invalid");
      $(maxId).classList.add("invalid");
      throw new Error(`「${label}」は、下限を上限以下にしてください`);
    }
    if (shortest !== null) o[minKey] = shortest;
    if (longest !== null) o[maxKey] = longest;
  }
  if (crossMin !== GEN_DEFAULT_CROSSINGS_MIN) o.CROSSINGS_MIN = crossMin;
  if (crossMax !== null) o.CROSSINGS_MAX = crossMax;
  if (radioValue("gSign") !== "any") o.FINAL_SIGN = radioValue("gSign");
  if (radioValue("gDepth") !== "same") o.CROSSING_DEPTH = radioValue("gDepth");
  if (radioValue("gExtend") === "allow") o.COMPLEMENT_EXTENSION = "allow";
  if (radioValue("gCarry")) o.CARRY_LEVEL = radioValue("gCarry");
  if (radioValue("gCoverage") === "ends") o.DIGIT_COVERAGE = "ends";
  if (radioValue("gSameMode") === "loose") o.SAME_DIGIT_MODE = "loose";
  if (radioValue("gCapMode") === "fixed") {
    o.SAME_DIGIT_CAP = readGenInt("gCap", "同じ数字の上限(回)", 1, 9);
  } else {
    const margin = readGenInt("gMargin", "余裕", 0, 9);
    if (margin !== GEN_DEFAULT_MARGIN) o.SAME_DIGIT_MARGIN = margin;
  }
  if (radioValue("gRelaxed") === "false") o.ALLOW_RELAXED = false;
  const timeInput = $("gTime");
  timeInput.classList.remove("invalid");
  const seconds = Number(timeInput.value);
  if (!Number.isFinite(seconds) || seconds < 0.5 || seconds > 30) {
    timeInput.classList.add("invalid");
    throw new Error("「1問にかけてよい時間」は0.5〜30秒にしてください");
  }
  if (seconds !== GEN_DEFAULT_TIME) o.TIME_LIMIT_SECONDS = seconds;
  return o;
}

//作問条件と詳細条件の画面に、いま効いている条件を短く出す
//(行ごとに変えられる項目は、作問条件の画面では行のほうに出すので、ここでは除く)
async function showGenerationSummary() {
  try {
    const modes = MODES.filter((mode) => genRows.some((row) => row.modes.includes(mode)));
    const forMode = await callPy("describe_conditions", JSON.stringify({ ...commonOptions(), SUBS: modes }));
    $("genNote").hidden = !forMode;
    $("genNoteText").textContent = forMode;
    const all = await callPy("describe_conditions", JSON.stringify({ SUB: -1, ...generationOptions }));
    $("genSummary").textContent = all ? `既定から変えた条件: ${all}` : "すべて既定のままです";
  } catch (e) {
    console.warn("作問条件の説明を作れませんでした:", e);
  }
}

async function onGenerationFormChange() {
  showGenerationFormState();
  let options;
  try {
    options = readGenerationForm();
  } catch (e) {
    showInputError(e.message);   //欄の印はreadGenerationForm()が付けている
    return;
  }
  generationOptions = options;
  await saveSetting("generation_options", options);
  showGenerationSummary();
  showAllRowStates();
}

//誤りのある欄を残したままタブを移るときは、保存してある値に戻す(見えない欄のエラーで、ほかの欄が保存できなくなるため)
function cancelInvalidOptions() {
  const invalid = $("genOptions").querySelectorAll(".invalid");
  if (!invalid.length) return;
  for (const input of invalid) input.classList.remove("invalid");
  applyGenerationForm();
  resetStatus();
}

async function setGenerationOptions(options) {
  generationOptions = options;
  applyGenerationForm();
  await saveSetting("generation_options", options);
  showGenerationSummary();
  showAllRowStates();
}

async function resetGenerationOptions() {
  cancelInvalidOptions();
  const before = generationOptions;
  if (!Object.keys(before).length) { setStatus("詳細条件は、すべて既定のままです"); return; }
  await setGenerationOptions({});
  offerUndo("詳細条件を既定に戻しました", "詳細条件のリセット", () => setGenerationOptions(before));
}

//保存されていた条件を受け取る(知らない項目・型の違う値は捨てる)
function loadGenerationOptions(saved) {
  const o = {};
  if (!saved || typeof saved !== "object") return o;
  const isInt = (v) => Number.isInteger(v);
  if (isInt(saved.NEGATIVE_RATIO) && saved.NEGATIVE_RATIO >= 1 && saved.NEGATIVE_RATIO <= 100) o.NEGATIVE_RATIO = saved.NEGATIVE_RATIO;
  const percent = (v) => isInt(v) && v >= 1 && v <= 100;
  const autoMin = percent(saved.AUTO_NEGATIVE_RATIO_MIN) ? saved.AUTO_NEGATIVE_RATIO_MIN : GEN_DEFAULT_AUTO_MIN;
  const autoMax = percent(saved.AUTO_NEGATIVE_RATIO_MAX) ? saved.AUTO_NEGATIVE_RATIO_MAX : GEN_DEFAULT_AUTO_MAX;
  if (autoMin <= autoMax) {
    if (autoMin !== GEN_DEFAULT_AUTO_MIN) o.AUTO_NEGATIVE_RATIO_MIN = autoMin;
    if (autoMax !== GEN_DEFAULT_AUTO_MAX) o.AUTO_NEGATIVE_RATIO_MAX = autoMax;
  }
  if (isInt(saved.MAX_CONSECUTIVE_NEGATIVES) && saved.MAX_CONSECUTIVE_NEGATIVES >= 1 && saved.MAX_CONSECUTIVE_NEGATIVES <= 60) o.MAX_CONSECUTIVE_NEGATIVES = saved.MAX_CONSECUTIVE_NEGATIVES;
  for (const key of ["LEADING_DIGIT_BY_LENGTH", "LEADING_DIGIT_AVOID_PREVIOUS", "CROSS_TERM_DIGIT_RULE"]) {
    if (saved[key] === false) o[key] = false;
  }
  if (saved.ALLOW_NEGATIVE_LAST === true) o.ALLOW_NEGATIVE_LAST = true;
  if (saved.ALLOW_NEGATIVE_FIRST === true) o.ALLOW_NEGATIVE_FIRST = true;
  if (isInt(saved.CROSSINGS_MIN) && saved.CROSSINGS_MIN >= 0) o.CROSSINGS_MIN = saved.CROSSINGS_MIN;
  if (isInt(saved.CROSSINGS_MAX) && saved.CROSSINGS_MAX >= (o.CROSSINGS_MIN ?? GEN_DEFAULT_CROSSINGS_MIN)) o.CROSSINGS_MAX = saved.CROSSINGS_MAX;
  if (["positive", "negative"].includes(saved.FINAL_SIGN)) o.FINAL_SIGN = saved.FINAL_SIGN;
  if (["any", "digits", "shallow"].includes(saved.CROSSING_DEPTH)) o.CROSSING_DEPTH = saved.CROSSING_DEPTH;
  if (saved.COMPLEMENT_EXTENSION === "allow") o.COMPLEMENT_EXTENSION = "allow";
  if (["low", "mid", "high"].includes(saved.CARRY_LEVEL)) o.CARRY_LEVEL = saved.CARRY_LEVEL;
  for (const [, , minKey, maxKey] of RUN_FIELDS) {
    if (isInt(saved[minKey]) && saved[minKey] >= 2) o[minKey] = saved[minKey];
    if (isInt(saved[maxKey]) && saved[maxKey] >= (o[minKey] ?? 1)) o[maxKey] = saved[maxKey];
  }
  if (saved.DIGIT_COVERAGE === "ends") o.DIGIT_COVERAGE = "ends";
  if (saved.SAME_DIGIT_MODE === "loose") o.SAME_DIGIT_MODE = "loose";
  if (isInt(saved.SAME_DIGIT_CAP) && saved.SAME_DIGIT_CAP >= 1) o.SAME_DIGIT_CAP = saved.SAME_DIGIT_CAP;
  else if (isInt(saved.SAME_DIGIT_MARGIN) && saved.SAME_DIGIT_MARGIN >= 0) o.SAME_DIGIT_MARGIN = saved.SAME_DIGIT_MARGIN;
  if (saved.ALLOW_RELAXED === false) o.ALLOW_RELAXED = false;
  if (Number.isFinite(saved.TIME_LIMIT_SECONDS) && saved.TIME_LIMIT_SECONDS >= 0.5 && saved.TIME_LIMIT_SECONDS <= 30) o.TIME_LIMIT_SECONDS = saved.TIME_LIMIT_SECONDS;
  return o;
}

function bindGenerationOptions() {
  for (const el of $("genOptions").querySelectorAll("input:not([type=range])")) {
    el.addEventListener("change", onGenerationFormChange);
  }
  $("btnGenReset").addEventListener("click", resetGenerationOptions);
  $("btnGenNoteOpen").addEventListener("click", () => showPanel("conditions"));
}


/* ============================================================
   ストップウォッチ
   ============================================================ */
//Tkinter版のstopwatch.pyと同じ動き: 1つだけ、どの画面からでも開ける、
//閉じても計測は続く、表示は「秒:100分の1秒」(例 03:89)。
//別ウィンドウはブラウザに止められやすいので、ページの上に浮かぶパネルにした。

const stopwatch = {
  running: false,
  startedAt: 0,        //直近で開始した時刻(performance.now())
  elapsedBefore: 0,    //一時停止までに積み上がった秒数
  frame: null,         //表示を更新する予約(requestAnimationFrame)
};

//経過秒数を「秒:100分の1秒」の文字にする(Tkinter版のformat_elapsed_timeと同じ)
function formatStopwatch(seconds) {
  const total = Math.round(seconds * 100);
  const secs = Math.floor(total / 100);
  const centis = total % 100;
  return `${String(secs).padStart(2, "0")}:${String(centis).padStart(2, "0")}`;
}

function stopwatchElapsed() {
  return stopwatch.elapsedBefore + (stopwatch.running ? (performance.now() - stopwatch.startedAt) / 1000 : 0);
}

/*
  時間の文字を、1文字ずつ同じ幅の枠に入れて出す。
  字体によっては数字ごとに幅が少し違い、数字が変わるたびに全体が左右に揺れて見えるため。
*/
function setStopwatchText(el, text) {
  const rebuilt = el.childElementCount !== text.length;
  if (rebuilt) {
    el.innerHTML = [...text].map((ch) => `<span class="${ch === ":" ? "sw-colon" : "sw-digit"}"></span>`).join("");
  }
  [...text].forEach((ch, i) => { if (el.children[i].textContent !== ch) el.children[i].textContent = ch; });
  //桁が増えた(100秒を超えた)ときは、パネルに入るように数字の大きさを決め直す
  if (rebuilt && el.id === "stopwatchTime") fitStopwatchTime();
}

//パネルとサイドバーの時間を書き換える。動いている間は、画面の書き換えのたびに続ける
//(閉じている間も、サイドバーの「ストップウォッチ」の下に時間を出すため)
function drawStopwatch() {
  const text = formatStopwatch(stopwatchElapsed());
  const open = !$("stopwatch").hidden;
  if (open) {
    setStopwatchText($("stopwatchTime"), text);
    $("stopwatchTime").classList.toggle("running", stopwatch.running);
  }
  //閉じているときだけ、サイドバーに出す。一時停止中は薄く、リセットしたら消す
  const nav = $("navStopwatchTime");
  nav.hidden = open || !(stopwatch.running || stopwatch.elapsedBefore > 0);
  nav.classList.toggle("running", stopwatch.running);
  if (!nav.hidden) setStopwatchText($("navStopwatchClock"), text);
  $("moreStopwatchTime").textContent = nav.hidden ? "" : text;
  stopwatch.frame = stopwatch.running ? requestAnimationFrame(drawStopwatch) : null;
}

function showStopwatchButtons() {
  const button = $("btnStopwatchToggle");
  button.textContent = stopwatch.running ? "一時停止" : "開始";
  button.className = stopwatch.running ? "btn neutral" : "btn primary";
}

function toggleStopwatch() {
  if (stopwatch.running) {
    stopwatch.elapsedBefore += (performance.now() - stopwatch.startedAt) / 1000;
    stopwatch.running = false;
  } else {
    stopwatch.startedAt = performance.now();
    stopwatch.running = true;
  }
  showStopwatchButtons();
  if (stopwatch.frame) cancelAnimationFrame(stopwatch.frame);
  drawStopwatch();
}

function resetStopwatch() {
  stopwatch.running = false;
  stopwatch.elapsedBefore = 0;
  showStopwatchButtons();
  if (stopwatch.frame) cancelAnimationFrame(stopwatch.frame);
  drawStopwatch();
}

/*
  パネルの大きさ(幅・高さ)は自由に変えられる。右下をつまんで大きさを変え、
  離したときに stopwatch_width・stopwatch_height に保存する。
  中身(数字・ボタン・すき間)は、元の大きさ(320×260)を1として、同じ割合で拡大・縮小する
  (割合 = 幅の比と高さの比の小さい方。12月20日、ユーザーが選択)。数字とボタンは、ひとかたまりで上下のまん中に置く。
*/
const STOPWATCH_MIN = { width: STOPWATCH_MIN_WIDTH, height: STOPWATCH_MIN_HEIGHT };

//パネルの大きさを決め、数字をそれに合わせる。画面より大きくはしない
function applyStopwatchSize(width = settings.stopwatch_width, height = settings.stopwatch_height) {
  const panel = $("stopwatch");
  panel.style.width = `${Math.max(STOPWATCH_MIN.width, Math.min(width, window.innerWidth - 16))}px`;
  panel.style.height = `${Math.max(STOPWATCH_MIN.height, Math.min(height, window.innerHeight - 16))}px`;
  fitStopwatchTime();
  keepStopwatchInView();
}

/*
  中身の大きさを決める。ボタンとすき間はCSSの --sw-scale(割合)から、数字はここで決める。
  数字は元の大きさで64px。桁が増えて(1000秒を超えるなど)幅に入らないときだけ小さくする。
  1文字の幅は数字0.6・コロン0.34(文字の大きさに対する割合。setStopwatchText()の枠と同じ)
*/
const STOPWATCH_BASE = { width: 320, height: 260, digitPx: 64 };

function fitStopwatchTime() {
  const panel = $("stopwatch");
  const time = $("stopwatchTime");
  if (panel.hidden) return;
  const scale = Math.min(panel.clientWidth / STOPWATCH_BASE.width, panel.clientHeight / STOPWATCH_BASE.height);
  panel.style.setProperty("--sw-scale", scale.toFixed(3));
  const text = time.textContent || "00:00";
  const widthEm = [...text].reduce((sum, ch) => sum + (ch === ":" ? 0.34 : 0.6), 0);
  const size = Math.min(STOPWATCH_BASE.digitPx * scale, (panel.clientWidth - 32) / widthEm);
  time.style.fontSize = `${Math.floor(size)}px`;
}

//右下をつまんで大きさを変える(幅と高さは別々に変わる)。離したときに保存する
function bindStopwatchResize() {
  const panel = $("stopwatch");
  const grip = $("stopwatchResize");
  let resize = null;
  grip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    //右からの位置で置いてあると左へ広がるので、左上を固定する
    const rect = panel.getBoundingClientRect();
    panel.style.left = `${rect.left}px`;
    panel.style.top = `${rect.top}px`;
    panel.style.right = "auto";
    resize = { x: e.clientX, y: e.clientY, width: rect.width, height: rect.height };
    grip.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  grip.addEventListener("pointermove", (e) => {
    if (!resize) return;
    resize.newWidth = Math.round(Math.max(STOPWATCH_MIN.width, resize.width + e.clientX - resize.x));
    resize.newHeight = Math.round(Math.max(STOPWATCH_MIN.height, resize.height + e.clientY - resize.y));
    applyStopwatchSize(resize.newWidth, resize.newHeight);
  });
  const end = async () => {
    if (!resize) return;
    const { newWidth, newHeight } = resize;
    resize = null;
    if (newWidth === undefined) return;   //動かさずに離した
    await saveSetting("stopwatch_width", newWidth);
    await saveSetting("stopwatch_height", newHeight);
  };
  grip.addEventListener("pointerup", end);
  grip.addEventListener("pointercancel", end);
}

//開く/閉じる。閉じても計測は続く(開いたときに続きの時間を出す)。
//focus: 開いたときにパネルへフォーカスを移すか(Sキーでは移さず、問題の操作を続けられるようにする)
function setStopwatchOpen(open, focus = true) {
  const panel = $("stopwatch");
  panel.hidden = !open;
  $("navStopwatch").setAttribute("aria-pressed", String(open));
  if (open) applyStopwatchSize();
  if (stopwatch.frame) cancelAnimationFrame(stopwatch.frame);
  drawStopwatch();
  if (open && focus) $("btnStopwatchToggle").focus();
}

//画面の外にはみ出さないようにする(ウィンドウを縮めたとき・文字を大きくしたとき)
function keepStopwatchInView() {
  const panel = $("stopwatch");
  if (panel.hidden || !panel.style.left) return;
  const rect = panel.getBoundingClientRect();
  const left = Math.min(Math.max(0, rect.left), Math.max(0, window.innerWidth - rect.width));
  const top = Math.min(Math.max(0, rect.top), Math.max(0, window.innerHeight - rect.height));
  panel.style.left = `${left}px`;
  panel.style.top = `${top}px`;
}

//上の帯をつまんで動かす
function bindStopwatchDrag() {
  const panel = $("stopwatch");
  const head = $("stopwatchHead");
  let drag = null;
  head.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest("button")) return;
    const rect = panel.getBoundingClientRect();
    drag = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
    panel.style.right = "auto";
    head.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  head.addEventListener("pointermove", (e) => {
    if (!drag) return;
    panel.style.left = `${e.clientX - drag.dx}px`;
    panel.style.top = `${e.clientY - drag.dy}px`;
    keepStopwatchInView();
  });
  const end = () => { drag = null; };
  head.addEventListener("pointerup", end);
  head.addEventListener("pointercancel", end);
  window.addEventListener("resize", keepStopwatchInView);
}

function bindStopwatch() {
  $("navStopwatch").addEventListener("click", () => setStopwatchOpen($("stopwatch").hidden));
  $("btnStopwatchClose").addEventListener("click", () => setStopwatchOpen(false));
  $("btnStopwatchToggle").addEventListener("click", toggleStopwatch);
  $("btnStopwatchReset").addEventListener("click", resetStopwatch);
  //パネルの中で、スペースキーで開始/一時停止(押していたボタンに関係なく)、Backspaceキーでリセット。
  //パネルの外でのスペースキーは「キー操作」の表にある
  $("stopwatch").addEventListener("keydown", (e) => {
    if (e.key === " " || e.code === "Space") {
      e.preventDefault();
      if (!e.repeat) toggleStopwatch();
    } else if (e.key === "Backspace") {
      e.preventDefault();
      if (!e.repeat) resetStopwatch();
    }
  });
  //パネルの余白を押しても、上のキーが効くようにする
  $("stopwatch").tabIndex = -1;
  $("stopwatch").addEventListener("pointerdown", (e) => {
    if (!e.target.closest("button")) $("stopwatch").focus({ preventScroll: true });
  });
  //設定の「元の大きさに戻す」
  $("btnStopwatchSizeReset").addEventListener("click", async () => {
    await saveSetting("stopwatch_width", STOPWATCH_DEFAULT_SIZE.width);
    await saveSetting("stopwatch_height", STOPWATCH_DEFAULT_SIZE.height);
    if (!$("stopwatch").hidden) applyStopwatchSize();
  });
  window.addEventListener("resize", () => { if (!$("stopwatch").hidden) applyStopwatchSize(); });
  bindStopwatchDrag();
  bindStopwatchResize();
  showStopwatchButtons();
  drawStopwatch();
}


/* ============================================================
   印刷・PDF(ブラウザの印刷機能を使う)
   ============================================================ */
//印刷用のページを組み立てて印刷画面を開き、送信先の「PDFに保存」で保存してもらう。
//数値は記録の文字列をそのまま並べる(計算はしない)。

const PAPER_MM = { landscape: [297, 210], portrait: [210, 297] };
const PRINT = {
  marginMm: 12,          //用紙の端からの余白
  headMm: 9,             //見出し(名前・条件・ページ番号)の高さ
  headFontPt: 10,        //見出しの文字の大きさ。1行に入らなければ、minHeadFontPtまで小さくする
  minHeadFontPt: 7,      //これでも入らなければ、名前と条件の終わりを「…」にする
  headGapMm: 4,          //名前・条件・ページ番号の間
  gapYmm: 6,             //表と表の縦の間隔
  spareMm: 2,            //枠線の太さなどの分、下に残しておく高さ
  noColumnMm: 9,         //左端の、項の番号の列の幅
  cellPaddingMm: 2.2,    //マスの左右の余白
  maxFontPt: 20,         //問題の文字の大きさ。ページ数が増えない範囲で、いちばん大きくする
  baseFontPt: 10.5,      //ページ数を決めるときの大きさ。1問が1ページに入らなければ、さらに小さくする
  minFontPt: 6,
  lineHeight: 1.4,       //行の高さ(文字の大きさの何倍か)
  tightLineHeight: 1.25, //1.4ではページが増えるときの、行の高さ
  maxLineHeight: 2,      //下が空くときに、広げてよい行の高さ
  maxStretch: 1.8,       //横が空くときに、列の幅を必要な幅の何倍まで広げてよいか
  headRows: 1,           //問題の番号の行の高さ(項の行を1とする)
  answerRows: 1.3,       //答の行の高さ
  groupLines: 5,         //何口ごとに細い線を入れるか
  answerFontPt: 11,      //解答ページの文字の大きさ
};
const PT_TO_MM = 25.4 / 72;
const ANSWER_MODES = ["below", "separate", "none"];
const ORIENTATIONS = ["landscape", "portrait"];

let pdfRecord = null;    //出力しようとしている記録
let pdfPendingRows = null;   //作問条件の「印刷」: 印刷の設定を閉じたあとで作る条件(readRows()の結果)
let savedTitle = null;   //印刷中に書き換えたページタイトル(PDFの既定のファイル名になる)

//文字の幅をmmで測る。印刷と同じ字体で実際に並べて測る(字体が入っていないPCでは代わりの字体になるため)。
//kind: "number"(問題の数字の字体)か "label"(番号などの字体)
function textWidthMm(text, fontPt, kind) {
  const probe = document.createElement("span");
  probe.className = kind === "number" ? "print-measure number" : "print-measure";
  probe.style.fontSize = `${fontPt}pt`;
  probe.textContent = text;
  document.body.appendChild(probe);
  const width = probe.getBoundingClientRect().width;
  probe.remove();
  return width * 25.4 / 96;
}

//PDFの見出しに出す条件(Tkinter版のPDFと同じ並び)。複数の条件なら「他n条件 計m問」を付ける
function describeRowsForPrint(rows) {
  const { MIN, MAX, UNIT, NUM } = rows[0];
  const text = `${MIN === MAX ? `${MAX}桁` : `${MIN}〜${MAX}桁`} ${UNIT}口 ${NUM}問 ${modeText(rows[0])}`;
  return rows.length > 1 ? `${text} ${otherRowsText(rows)}` : text;
}

/*
  問題のページ割りを決める。
  問題を横に並べて、1つの表にする(番号の行 + 項の行 + 答の行)。1段に入らなければ、次の段を新しい表にする。
  口数が変わる所でも表を分ける(空欄ができないように)。

  文字の大きさは、まず10.5ptで何ページになるかを数え、そのページ数のまま、いちばん大きくできる値にする。
  そのあと、余った高さと幅を、行の高さと列の幅に分ける。
  戻り値のpagesは、ページごとの表のリスト。表は {items: [{p, no}], lines: 口数, columnMm: 1問の幅}
*/
function planProblemPages(record, orientation) {
  const [paperW, paperH] = PAPER_MM[orientation];
  const innerW = paperW - PRINT.marginMm * 2;
  const innerH = paperH - PRINT.marginMm * 2 - PRINT.headMm - PRINT.spareMm;

  //口数が同じ問題が続くところを、ひとまとまりにする
  const groups = [];
  record.problems.forEach((p, i) => {
    const last = groups[groups.length - 1];
    if (last && last.lines === p.terms.length) last.items.push({ p, no: i + 1 });
    else groups.push({ lines: p.terms.length, items: [{ p, no: i + 1 }] });
  });
  for (const group of groups) {
    //いちばん長い項・答え(カンマ込み)の、1ptあたりの幅。文字数のいちばん多いものだけを測る(数字の幅はそろっているため)
    const texts = group.items.flatMap(({ p }) => [...p.terms, p.answer]).map(withCommas);
    const longest = texts.reduce((a, b) => (b.length > a.length ? b : a), "");
    group.widthPerPt = textWidthMm(longest, 100, "number") / 100;
    group.rowUnits = PRINT.headRows + group.lines + PRINT.answerRows;   //表の高さ(項の行を1とする)
  }

  //文字の大きさと行の高さを決めたときの並べ方。1問が紙に入らなければnull
  const layout = (fontPt, lineHeight) => {
    const lineMm = fontPt * PT_TO_MM * lineHeight;
    const pages = [];
    let left = 0;   //いまのページに残っている高さ
    for (const group of groups) {
      const needed = group.widthPerPt * fontPt + PRINT.cellPaddingMm * 2;
      const mostColumns = Math.floor((innerW - PRINT.noColumnMm) / needed);
      const tableMm = group.rowUnits * lineMm;
      if (mostColumns < 1 || tableMm > innerH) return null;
      //段の数を変えずに、各段の問題数をなるべくそろえる(9問と1問ではなく、5問と5問にする)
      const bands = Math.ceil(group.items.length / mostColumns);
      const columns = Math.ceil(group.items.length / bands);
      const columnMm = Math.min((innerW - PRINT.noColumnMm) / columns, needed * PRINT.maxStretch);
      for (const items of chunk(group.items, columns)) {
        if (!pages.length || left < PRINT.gapYmm + tableMm) {
          pages.push([]);
          left = innerH + PRINT.gapYmm;
        }
        pages[pages.length - 1].push({ items, lines: group.lines, columnMm });
        left -= PRINT.gapYmm + tableMm;
      }
    }
    return { fontPt, lineMm, pages };
  };

  let basePt = PRINT.baseFontPt;
  while (basePt > PRINT.minFontPt && !layout(basePt, PRINT.tightLineHeight)) basePt -= 0.5;
  let plan = layout(basePt, PRINT.tightLineHeight);
  if (!plan) throw new Error("1問が用紙に入りきりません");
  const pageCount = plan.pages.length;
  search:
  for (const lineHeight of [PRINT.lineHeight, PRINT.tightLineHeight]) {
    for (let fontPt = PRINT.maxFontPt; fontPt >= basePt; fontPt -= 0.5) {
      const found = layout(fontPt, lineHeight);
      if (found && found.pages.length <= pageCount) { plan = found; break search; }
    }
  }

  //余った高さを、行の高さに分ける(いちばん詰まったページに合わせ、どのページも同じ高さにする)
  const rowUnits = (table) => PRINT.headRows + table.lines + PRINT.answerRows;
  const roomMm = Math.min(...plan.pages.map((tables) =>
    (innerH - PRINT.gapYmm * (tables.length - 1)) / tables.reduce((sum, table) => sum + rowUnits(table), 0)));
  plan.lineMm = Math.max(plan.lineMm, Math.min(roomMm, plan.fontPt * PT_TO_MM * PRINT.maxLineHeight));
  return { paperW, paperH, ...plan };
}

//問題の表1つ。answerModeが"below"のときだけ、答の欄に答えを入れる(ほかは、書き込めるように空けておく)
function problemTableHtml(table, plan, answerMode) {
  const { items, lines, columnMm } = table;
  const labelPt = Math.min(10, plan.fontPt * 0.8);
  const row = (kind, heightMm, label, cells) => `<tr${kind ? ` class="${kind}"` : ""} style="height:${heightMm.toFixed(2)}mm"><th>${label}</th>${cells.join("")}</tr>`;
  const rows = [row("print-numbers", plan.lineMm * PRINT.headRows, "No.", items.map(({ no }) => `<th>${no}</th>`))];
  for (let line = 0; line < lines; line++) {
    const kind = line > 0 && line % PRINT.groupLines === 0 ? "print-group" : "";
    rows.push(row(kind, plan.lineMm, line + 1, items.map(({ p }) => `<td>${esc(withCommas(p.terms[line]))}</td>`)));
  }
  rows.push(row("print-total", plan.lineMm * PRINT.answerRows, "答",
    items.map(({ p }) => `<td>${answerMode === "below" ? esc(withCommas(p.answer)) : ""}</td>`)));
  return `<table class="print-table" style="width:${(PRINT.noColumnMm + columnMm * items.length).toFixed(2)}mm;`
    + `--cell-padding:${PRINT.cellPaddingMm}mm;--label-size:${labelPt}pt;font-size:${plan.fontPt}pt">`
    + `<colgroup><col style="width:${PRINT.noColumnMm}mm">${`<col style="width:${columnMm.toFixed(2)}mm">`.repeat(items.length)}</colgroup>`
    + `<tbody>${rows.join("")}</tbody></table>`;
}

//解答ページのページ割り(「番号 答え」を縦に並べ、入りきらなければ右の列へ)
function planAnswerPages(record, orientation) {
  const [paperW, paperH] = PAPER_MM[orientation];
  const innerW = paperW - PRINT.marginMm * 2;
  const innerH = paperH - PRINT.marginMm * 2 - PRINT.headMm;
  const fontPt = PRINT.answerFontPt;
  const lineMm = fontPt * PT_TO_MM * 1.6;
  const longest = record.problems.map((p) => withCommas(p.answer)).reduce((a, b) => (b.length > a.length ? b : a), "");
  const columnMm = textWidthMm(longest, fontPt, "number") + textWidthMm("100.", fontPt, "label") + 6;
  const columns = Math.max(1, Math.floor((innerW + 10) / (columnMm + 10)));
  const rows = Math.max(1, Math.floor(innerH / lineMm));
  return { fontPt, lineMm, columnMm, columns, rows, perPage: columns * rows };
}

function chunk(list, size) {
  const pages = [];
  for (let i = 0; i < list.length; i += size) pages.push(list.slice(i, i + size));
  return pages;
}

//見出しが1行に入る文字の大きさを決める
function headFontPt(texts, widthMm) {
  const room = widthMm - PRINT.headGapMm * (texts.length - 1);
  //太字の名前は少し幅が広いので、余裕を見る
  const widthPerPt = texts.reduce((sum, text) => sum + textWidthMm(text, 100, "label"), 0) / 100 * 1.05;
  const fits = Math.floor(room / widthPerPt * 2) / 2;   //0.5ptきざみ
  return Math.min(PRINT.headFontPt, Math.max(PRINT.minHeadFontPt, fits));
}

//mark: 名前のあとに付ける、省略しない文字(「(解答)」など)
function pageHtml(paperW, paperH, title, mark, subtitle, pageLabel, body) {
  const fontPt = headFontPt([title + mark, subtitle, pageLabel], paperW - PRINT.marginMm * 2);
  //高さをわずかに小さくして、端数で白紙のページが挟まらないようにする
  return `<section class="print-page" style="width:${paperW}mm;height:${paperH - 0.5}mm;padding:${PRINT.marginMm}mm">
    <header class="print-head" style="height:${PRINT.headMm - 2}mm;margin-bottom:2mm;font-size:${fontPt}pt;column-gap:${PRINT.headGapMm}mm">
      <span class="print-title"><span class="print-cut">${esc(title)}</span>${mark ? `<span>${esc(mark)}</span>` : ""}</span><span class="print-condition print-cut">${esc(subtitle)}</span><span>${esc(pageLabel)}</span>
    </header>${body}</section>`;
}

//印刷用のページを組み立てる。answerMode: "below"/"separate"/"none"
function buildPrintPages(record, answerMode, orientation) {
  const title = record.display_name || "問題";
  const condition = describeRowsForPrint(record.rows) + (record.rows.length === 1 && record.rows[0].conditions ? ` ${record.rows[0].conditions}` : "");
  const plan = planProblemPages(record, orientation);
  const numbered = record.problems.map((p, i) => ({ p, no: i + 1 }));

  let answerPages = [];
  let answerPlan = null;
  if (answerMode === "separate") {
    answerPlan = planAnswerPages(record, orientation);
    answerPages = chunk(numbered, answerPlan.perPage);
  }
  const total = plan.pages.length + answerPages.length;
  let pageNo = 0;
  const html = [];

  for (const tables of plan.pages) {
    pageNo++;
    const body = tables.map((table) => problemTableHtml(table, plan, answerMode)).join("");
    html.push(pageHtml(plan.paperW, plan.paperH, title, "", condition, `${pageNo} / ${total}`,
      `<div class="print-tables" style="row-gap:${PRINT.gapYmm}mm">${body}</div>`));
  }

  for (const items of answerPages) {
    pageNo++;
    //縦に並べて、下まで行ったら右の列へ
    const cells = items.map(({ p, no }) => `<div class="print-answer"><span class="print-no">${no}.</span><span>${esc(withCommas(p.answer))}</span></div>`).join("");
    const grid = `<div class="print-answers" style="grid-template-columns:repeat(${answerPlan.columns},${answerPlan.columnMm.toFixed(1)}mm);`
      + `grid-template-rows:repeat(${Math.min(answerPlan.rows, items.length)},${answerPlan.lineMm.toFixed(2)}mm);grid-auto-flow:column;column-gap:10mm;`
      + `font-size:${answerPlan.fontPt}pt;line-height:${answerPlan.lineMm.toFixed(2)}mm">${cells}</div>`;
    html.push(pageHtml(plan.paperW, plan.paperH, title, "(解答)", condition, `${pageNo} / ${total}`, grid));
  }
  return { html: html.join(""), fontPt: plan.fontPt, pages: total };
}

/*
  印刷の設定ダイアログを開く。
  record: 印刷する記録。rowsを渡したとき(作問条件の「印刷」)は、recordの代わりに、OKのあとでrowsのとおりに作る
*/
function openPdfDialog(record, rows = null) {
  if (!record && !rows) {
    setStatus("印刷する問題がありません。先に問題を作成するか、作問記録から記録を開いてください", "error");
    return;
  }
  pdfRecord = record;
  pdfPendingRows = rows;
  if (rows) {
    const name = $("genName").value.trim();
    const conditions = describeRowsForPrint(rows.map((row) => ({ ...row, modes: row.SUBS })));
    $("pdfTarget").textContent = `入力中の条件で作ります: ${name ? `${name}(${conditions})` : conditions}`;
  } else {
    $("pdfTarget").textContent = `${record.display_name || "問題"}(${describeRowsForPrint(record.rows)})`;
  }
  $("btnPdfOk").textContent = rows ? "作って印刷画面を開く" : "印刷画面を開く";
  document.querySelector(`input[name="pdfAnswer"][value="${settings.pdf_answer_mode}"]`).checked = true;
  document.querySelector(`input[name="pdfOrientation"][value="${settings.pdf_orientation}"]`).checked = true;
  const dialog = $("pdfDialog");
  dialog.returnValue = "";
  dialog.showModal();
}

async function onPdfDialogClosed() {
  const rows = pdfPendingRows;
  pdfPendingRows = null;
  if ($("pdfDialog").returnValue !== "ok" || (!pdfRecord && !rows)) return;
  const answerMode = document.querySelector('input[name="pdfAnswer"]:checked').value;
  const orientation = document.querySelector('input[name="pdfOrientation"]:checked').value;
  //選んだ内容は次回の既定にする
  if (answerMode !== settings.pdf_answer_mode) await saveSetting("pdf_answer_mode", answerMode);
  if (orientation !== settings.pdf_orientation) await saveSetting("pdf_orientation", orientation);
  if (!rows) {
    printRecord(pdfRecord, answerMode, orientation);
    return;
  }
  //作問条件の「印刷」: ここで作る。作れなかったときは、作成のときと同じお知らせが出ている
  if ($("btnCreate").disabled) return;
  const created = await createFromRows(rows);
  if (created) printRecord(created.result, answerMode, orientation, created);
}

/*
  印刷用のページを組み立てて、印刷画面を開く。
  created: 作問条件の「印刷」で作った直後なら、作ったときのお知らせ({message, kind})。印刷のお知らせの前に付ける
*/
function printRecord(record, answerMode, orientation, created = null) {
  const built = buildPrintPages(record, answerMode, orientation);
  $("printArea").innerHTML = built.html;
  $("printPageStyle").textContent = `@page { size: A4 ${orientation}; margin: 0; }`;
  //PDFの既定のファイル名は、ページタイトルから付けられる
  savedTitle = document.title;
  document.title = (record.display_name || "ygen_problems").replace(/[\\/:*?"<>|]/g, "_");
  const shrunk = built.fontPt < PRINT.baseFontPt ? `(口数が多いため、文字を${built.fontPt}ptに縮めました)` : "";
  const printed = `印刷画面を開きました(${built.pages}ページ)。送信先で「PDFに保存」を選んでください${shrunk}`;
  //妥協した問題があったときは、その注意を残す(次のお知らせまで)
  if (created && created.kind !== "success") setStatus(`${created.message}。${printed}`, created.kind);
  else setStatus(created ? `${created.message}。${printed}` : printed, "info", 10000);
  //印刷画面が開くまでに、組み立てたページを描かせる
  setTimeout(() => window.print(), 50);
}

function cleanupPrint() {
  $("printArea").innerHTML = "";
  if (savedTitle !== null) { document.title = savedTitle; savedTitle = null; }
}

async function exportSelectedRecordPdf() {
  const entry = requireSelected("印刷する記録を選んでください");
  if (!entry) return;
  try {
    openPdfDialog(await loadSelectedEntry(entry));
  } catch (e) {
    setStatus("記録の読み込みに失敗しました: " + errorText(e), "error");
  }
}

function bindPdfExport() {
  const pageStyle = document.createElement("style");
  pageStyle.id = "printPageStyle";
  document.head.appendChild(pageStyle);
  $("btnPrintCreated").addEventListener("click", printFromConditions);
  $("btnResultPdf").addEventListener("click", () => openPdfDialog(currentRecord));
  $("btnRecPdf").addEventListener("click", exportSelectedRecordPdf);
  $("pdfDialog").addEventListener("close", onPdfDialogClosed);
  window.addEventListener("afterprint", cleanupPrint);
}


/* ============================================================
   キー操作
   ============================================================ */
//画面ごとのキーを、この表1つにまとめる。動き・Hキーの一覧・「使い方」の説明は、すべてここから作る。
//  label: 表示するキー / text: できること
//  keys:  押されたキー(e.key、文字は小文字)。runがないものは説明だけで、動きは各画面の処理にある
//  run:   動き((e, key) => …) / button: 同じ働きのボタンのid(重ねたときの説明にキーを足す)
//  repeat: trueなら、押し続けたときも繰り返す

const SHORTCUTS = {
  main: {
    title: "作問条件",
    items: [
      { label: "M", text: "作成", keys: ["m"], run: () => createProblems(), button: "btnCreate" },
      { label: "P", text: "入力中の条件で作って印刷", keys: ["p"], run: printFromConditions, button: "btnPrintCreated" },
      { label: "C", text: "クリア", keys: ["c"], run: () => clearInputs(), button: "btnClear" },
      { label: "B", text: "作ったときに隠すかを切り替え", keys: ["b"], run: () => toggleBlindOnCreate() },
      { label: "Enter", text: "次の欄へ(最後の欄では作成)" },
      { label: "Tab・Shift+Tab", text: "次・前の項目へ" },
      { label: "← → ↑ ↓", text: "隣の欄へ・計算モードを選ぶ" },
    ],
  },
  records: {
    title: "作問記録",
    items: [
      { label: "↑ ↓", text: "記録を選ぶ", keys: ["ArrowUp", "ArrowDown"], run: (e, key) => moveRecordSelection(key === "ArrowDown" ? 1 : -1), repeat: true },
      { label: "O・Enter", text: "開く", keys: ["o", "Enter"], run: () => openSelectedRecord(), button: "btnRecOpen" },
      { label: "P", text: "印刷", keys: ["p"], run: () => exportSelectedRecordPdf(), button: "btnRecPdf" },
      { label: "Backspace", text: "削除(お気に入りでは外す)", keys: ["Backspace"], run: () => deleteSelectedRecord() },
      { label: "F", text: "記録とお気に入りを切り替え", keys: ["f"], run: toggleRecordView },
      { label: "R", text: "再読み込み", keys: ["r"], run: () => $("btnRecRefresh").click(), button: "btnRecRefresh" },
      { label: "/", text: "検索欄へ(Enterで一覧に戻る)", keys: ["/"], run: () => $("recSearch").focus() },
    ],
  },
  result: {
    title: "作成結果",
    items: [
      { label: "← →", text: "問題を選ぶ", keys: ["ArrowLeft", "ArrowRight"], run: (e, key) => moveProblemSelection(key === "ArrowRight" ? 1 : -1), repeat: true },
      { label: "Enter", text: "選んだ問題を再生・中止、答えを読む", keys: ["Enter"], run: playByKey },
      { label: "B", text: "選んだ問題を隠す・出す", keys: ["b"], run: withSelectedProblem(toggleBlind) },
      { label: "F", text: "選んだ問題をお気に入りに登録・外す", keys: ["f"], run: withSelectedProblem(favoriteByKey) },
      { label: "/", text: "選んだ問題のメモへ(Enterで戻る)", keys: ["/"], run: withSelectedProblem(focusMemo) },
      { label: "P", text: "印刷", keys: ["p"], run: () => openPdfDialog(currentRecord), button: "btnResultPdf" },
      { label: "Esc", text: "問題の選択を外す(読み上げ中は、まず中止)", keys: ["Escape"], run: clearProblemSelection, when: () => selectedProblem() !== null },
    ],
  },
  common: {
    title: "どの画面でも",
    items: [
      { label: "H", text: "キー操作の一覧を出す・閉じる", keys: ["h"], run: showKeyHelp, button: "btnKeyHelp" },
      { label: "S", text: "ストップウォッチを開く・閉じる", keys: ["s"], run: () => setStopwatchOpen($("stopwatch").hidden, false), button: "navStopwatch" },
      { label: "スペース", text: "ストップウォッチの開始・一時停止(開いているとき)", keys: [" "], run: () => toggleStopwatch(), when: () => !$("stopwatch").hidden },
      { label: "Backspace", text: "ストップウォッチのリセット(パネルを押したあと)" },
      { label: "Esc", text: "読み上げを中止・開いた欄を閉じる" },
    ],
  },
};

const activePanelName = () => document.querySelector(".panel.active").id.replace("panel-", "");

//文字を打つ欄か(数字だけの桁・口・問の欄は別に扱う)
const isTypingField = (el) => el.matches("textarea, select, input:not([type=radio]):not([type=checkbox]):not([type=range])");

//押されたキーを、表のkeysの書き方にそろえる。日本語入力がオンなどで文字にならないときは、キーの位置から決める
function shortcutKey(e) {
  if (e.key === " " || e.code === "Space") return " ";
  if (/^[\x21-\x7e]$/.test(e.key)) return e.key.toLowerCase();
  if (/^Key[A-Z]$/.test(e.code)) return e.code.slice(3).toLowerCase();
  if (e.code === "Slash") return "/";
  return e.key;
}

//そのキーを、いまフォーカスのあるものに任せるか
function belongsToFocus(el, key) {
  if (el.closest(".record-editor, #recFilter")) return true;        //編集欄・詳細絞り込みの中
  //桁・口・問の欄は数字しか使わないので、文字のキーは画面の操作にする
  if (isTypingField(el)) return !(el.matches(".gen-field") && /^[a-z]$/.test(key));
  if (key.startsWith("Arrow")) return el.matches("input");            //ラジオボタン・スライダー
  if (key === "Enter") return Boolean(el.closest("button, a, summary, input"));
  if (key === " ") return el.matches("input");                        //ボタンの上でもストップウォッチを優先する
  return false;
}

function onShortcut(e) {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || isImeKey(e)) return;
  if (!$("splash").classList.contains("done") || document.querySelector("dialog[open]")) return;
  const key = shortcutKey(e);
  const panel = SHORTCUTS[activePanelName()];
  const item = [...(panel ? panel.items : []), ...SHORTCUTS.common.items]
    .find((i) => i.run && i.keys.includes(key) && (!i.when || i.when()));
  if (!item || belongsToFocus(e.target, key)) return;
  e.preventDefault();
  if (!e.repeat || item.repeat) item.run(e, key);
}

/* ---------- キーから呼ぶ動き ---------- */

function toggleRecordView() {
  const view = isFavoritesView() ? "records" : "favorites";
  setRadio("recView", view);
  setRecordView(view);
}

//選んでいる問題(なければ1問目を選ぶ)に対する動きを作る
function withSelectedProblem(action) {
  return () => {
    if (!currentRecord) return;
    if (selectedProblem() === null) selectProblem(0);
    action(selectedProblem());
  };
}

//読み上げ中なら中止。そうでなければ、選んだ問題を再生する(答えを待っている問題なら、答えを読む)
function playByKey() {
  if (speechJob && speechJob.kind === "problem" && currentRecord && speechJob.recordKey === viewKey(currentRecord)) playProblem(speechJob.index);
  else withSelectedProblem(playProblem)();
}

function favoriteByKey(index) {
  const button = $("problems").querySelector(`[data-fav="${index}"]`);
  if (!button) setStatus("お気に入りを開いています。外すには、作問記録の「☆ お気に入り」で「外す」を押してください", "error");
  else if (!button.disabled) toggleFavorite(button);
}

function focusMemo(index) {
  const memo = $("problems").querySelector(`.memo-input[data-index="${index}"]`);
  if (memo) memo.focus();
  else setStatus("メモ欄は、設定の「表示」で隠しています", "error");
}

/* ---------- 一覧と説明 ---------- */

function shortcutTableHtml({ title, items }) {
  return `<h3 class="key-title">${esc(title)}</h3>
    <dl class="key-list">${items.map(({ label, text }) => `<dt>${label.split("・").map((key) => `<kbd>${esc(key)}</kbd>`).join(" ")}</dt><dd>${esc(text)}</dd>`).join("")}</dl>`;
}

//一覧を出すときに、いまの画面のキーを上に並べる
function showKeyHelp() {
  const panel = SHORTCUTS[activePanelName()];
  $("keyHelpBody").innerHTML = [panel, SHORTCUTS.common].filter(Boolean).map(shortcutTableHtml).join("");
  $("keyDialog").showModal();
}

function bindShortcuts() {
  document.addEventListener("keydown", onShortcut);
  $("btnKeyHelp").addEventListener("click", showKeyHelp);
  $("keyDialog").addEventListener("keydown", (e) => {
    if (shortcutKey(e) === "h" && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); $("keyDialog").close(); }
  });
  $("keyGuide").innerHTML = Object.values(SHORTCUTS).map(shortcutTableHtml).join("");
  for (const { label, text, button } of Object.values(SHORTCUTS).flatMap(({ items }) => items)) {
    if (button) $(button).title = `${$(button).title || text}(${label.split("・")[0]}キー)`;
  }
  //マウスで押したボタンにフォーカスが残ると、次のEnterや矢印キーがそのボタンに効いてしまうので、外しておく
  document.addEventListener("click", (e) => {
    if (e.detail === 0 || !e.target.closest) return;   //キーで押したとき
    const button = e.target.closest(".nav, .unexported, .rec-view input, #resultView button");
    if (!button || document.querySelector("dialog[open]")) return;
    if (button.closest("#resultView") && selectedProblem() !== null) focusSelectedProblem();
    else button.blur();
  });
}


/* ============================================================
   起動
   ============================================================ */

function bindEvents() {
  bindMoreMenu();
  bindSaveAlert();
  for (const button of document.querySelectorAll("button[data-panel]")) {
    button.addEventListener("click", () => showPanel(button.dataset.panel));
  }
  //ホームの大きなボタン
  for (const button of document.querySelectorAll("[data-goto]")) {
    button.addEventListener("click", () => {
      showPanel(button.dataset.goto);
      if (button.dataset.gotoTab) showTab(button.dataset.goto, button.dataset.gotoTab);
      if (button.dataset.goto === "main" && !phoneLayout.matches) focusFirstField();   //スマホでは、キーボードが出て画面が隠れるので動かさない
    });
  }
  $("btnUndo").addEventListener("click", runUndo);
  bindInputErrorClear();
  bindGeneration();

  bindMemos();

  $("setFontSize").addEventListener("change", (e) => {
    const value = clampSetting("font_size", e.target.value);
    e.target.value = value === null ? settings.font_size : value;
    if (value !== null) saveSetting("font_size", value);
    drawFontSamples();
  });
  $("setBlindOnOpen").addEventListener("change", (e) => saveSetting("blind_on_open", e.target.checked));
  bindFontSamples();
  bindBlind();
  bindProblemSelection();
  bindTabs();
  $("setShowDuration").addEventListener("change", (e) => saveSetting("show_duration", e.target.checked));
  $("setShowDigits").addEventListener("change", (e) => saveSetting("show_digit_distribution", e.target.checked));
  $("setShowBeads").addEventListener("change", (e) => saveSetting("show_beads", e.target.checked));
  $("setShowGauges").addEventListener("change", (e) => saveSetting("show_gauges", e.target.checked));
  $("setShowMemo").addEventListener("change", (e) => saveSetting("show_memo", e.target.checked));

  bindSpeechSettings();
  bindPdfExport();
  bindStopwatch();
  bindGenerationOptions();

  bindRecordList();
  bindExport();
  bindPageTabs();
  bindSliders();
  bindShortcuts();
}

//Ver.情報。履歴(versions.js)のいちばん上を今の版として出す。履歴がないあいだは「開発版」とし、
//更新日は読み込んだファイルの版番号(?v=20261215a など)の日付にする
//ホームと情報の両方に出す(js-version-name・js-version-date・js-version-historyの付いた場所)
async function showVersions() {
  const dateText = (text) => text.replace(/^(\d{4})-?(\d{2})-?(\d{2}).*$/, (_, year, month, day) => `${year}年${Number(month)}月${Number(day)}日`);
  const fill = (className, html) => { for (const el of document.querySelectorAll("." + className)) el.innerHTML = html; };
  fill("js-version-date", esc(dateText(VERSION_QUERY.replace("?v=", ""))));
  try {
    await loadScript("versions.js" + VERSION_QUERY);
    const versions = window.YGEN_VERSIONS;
    if (!versions.length) return;
    fill("js-version-history", `<table class="version-table">
      <thead><tr><th scope="col">Ver.</th><th scope="col">更新日</th><th scope="col">概要</th></tr></thead>
      <tbody>${versions.map(({ version, date, summary }) =>
        `<tr><td>${esc(version)}</td><td>${esc(dateText(date))}</td><td><ul>${summary.map((text) => `<li>${esc(text)}</li>`).join("")}</ul></td></tr>`).join("")}</tbody></table>`);
    //ホームには、版の番号と日付だけを新しい順に並べる
    fill("js-version-list", `<ol class="home-version-list">${versions.map(({ version, date }) =>
      `<li><b>${esc(version)}</b><span>${esc(dateText(date))}</span></li>`).join("")}</ol>`);
    fill("js-version-name", esc(versions[0].version));
    fill("js-version-date", esc(dateText(versions[0].date)));
  } catch (e) {
    console.warn("Ver.履歴を読み込めませんでした:", e);
    fill("js-version-history", `<p class="muted">Ver.履歴を読み込めませんでした。</p>`);
  }
}

//情報の「動作環境」
async function showEngineInfo() {
  let storage = "記録はページを閉じると消えます";
  if (engineInfo.persistent) {
    let isProtected = false;
    try { isProtected = await navigator.storage.persisted(); } catch (e) { /* 調べられない古いブラウザ */ }
    storage = `記録の保護 ${isProtected ? "あり" : "なし"}`;
  }
  $("specEngine").textContent = `Pyodide ${engineInfo.pyodide}(Python ${engineInfo.python})・${engineInfo.mode}で動作・起動 ${engineInfo.totalSeconds.toFixed(1)}秒・${storage}`;
}

async function start() {
  bindEvents();
  showPanel("home");
  showVersions();
  await waitForOnlyTab();
  try {
    engineInfo = await startEngine();
  } catch (e) {
    $("splash").classList.add("error");
    setSplashProgress(`Pythonを読み込めませんでした。\n${errorText(e)}\n\nページを再読み込みしても直らない場合は、ネットワークにつながっているか確かめてください。`);
    return;
  }
  //記録を書き換える関数を呼んだら、「未書き出し」の表示も更新する
  const callPyDirect = callPy;
  callPy = async (fn, ...args) => {
    const result = await callPyDirect(fn, ...args);
    if (DATA_CHANGING_FUNCTIONS.has(fn)) {
      refreshExportStatus();
      askStorageProtection();
    }
    return result;
  };
  await refreshExportStatus();
  await loadSettings();
  showGenerationSummary();
  await loadSpeechState();
  await restoreTabs();
  await refreshMeasuredVoices();
  if (speechSupported) loadVoices();   //保存した声を一覧で選び直す(速さの表がない声があれば、ホームで測るか聞く)
  $("persistWarning").hidden = engineInfo.persistent;
  showEngineInfo();
  $("btnCreate").disabled = $("btnPrintCreated").disabled = false;
  $("splashBar").style.width = "100%";
  $("splash").classList.add("done");
  if (!engineInfo.persistent) setStatus("このブラウザでは記録を保存できません。左下の「未書き出し」から書き出してください", "error");
}

start();
}
