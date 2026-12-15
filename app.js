/*
  Y-Gen Web版の画面の動き。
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
const LIMITS = { digits: 20, unit: 60, num: 100 };

//index.htmlの <script src="app.js?v=…"> の「?v=…」。worker.js・py-boot.jsも同じ番号で読み込み、
//更新したのに前の版のファイルがブラウザに残って、新旧が混ざるのを防ぐ
const VERSION_QUERY = new URL(document.currentScript.src).search;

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
  const engine = await ygenBootPython((t) => setSplashProgress("[画面内] " + t), location.href);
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
  for (const panel of document.querySelectorAll(".panel")) panel.classList.toggle("active", panel.id === "panel-" + name);
  for (const button of document.querySelectorAll("button[data-panel]")) button.classList.toggle("active", button.dataset.panel === name);
  if (name === "main" && callPy) refreshTagChoices();
  if (name === "records" && callPy) refreshRecords();
  if (name === "export" && callPy) refreshExportStatus();
}


/* ============================================================
   設定(設定パネル)
   ============================================================ */
//Tkinter版のsettings.jsonと同じ名前の項目で保存する

const settings = {
  font_size: 14, show_index: false, show_duration: true, show_digit_distribution: true, show_memo: true,
  //読み上げ(速さの倍率だけはsettings.jsonの補正値の中に保存する。loadSpeechState()を参照)
  speech_voice_name: "",            //声のID(「名前|言語」)。空なら日本語の声の先頭
  speech_target_seconds: 30,
  pause_seconds: 0,
  auto_rate: true,
  speech_reading_style: "mixed",
  speech_kana_from_digits: 16,
  //PDF出力(前回選んだもの)
  pdf_answer_mode: "below",         //below: 問題の下 / separate: 最後に解答ページ / none: 載せない
  pdf_orientation: "landscape",     //landscape: A4横 / portrait: A4縦
  stopwatch_font_size: 44,          //ストップウォッチの文字の大きさ(Tkinter版と同じ名前・既定値)
  blind_on_open: false,             //記録を開いたときに全問を隠しておく(Web版で追加)
  blind_on_create: false,           //作ったときに全問を隠しておく(作問条件の目のアイコン)
};

//数値の設定の範囲(Tkinter版と同じ)。[最小, 最大, 整数か]
const NUMBER_SETTINGS = {
  font_size: [8, 40, true],
  stopwatch_font_size: [8, 120, true],
  speech_target_seconds: [5, 180, true],
  pause_seconds: [0, 5, false],
  speech_kana_from_digits: [2, 72, true],
};
const READING_STYLES = ["mixed", "auto", "digits", "kana"];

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
  $("setStopwatchFont").value = settings.stopwatch_font_size;
  $("setShowIndex").checked = settings.show_index;
  $("setShowDuration").checked = settings.show_duration;
  $("setShowDigits").checked = settings.show_digit_distribution;
  $("setShowMemo").checked = settings.show_memo;
  $("setBlindOnOpen").checked = settings.blind_on_open;
  $("setTarget").value = settings.speech_target_seconds;
  $("setPause").value = settings.pause_seconds;
  $("setAutoRate").checked = settings.auto_rate;
  $("setReadingStyle").value = settings.speech_reading_style;
  $("setKanaFrom").value = settings.speech_kana_from_digits;
  showRate();
  applyGenerationForm();
  renderRows();
  renderGenTags();
  showBlindOnCreate();
  drawFontSamples();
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
    for (const key of ["show_index", "show_duration", "show_digit_distribution", "show_memo", "auto_rate", "blind_on_open"]) {
      if (typeof saved[key] === "boolean") settings[key] = saved[key];
    }
    //目のアイコンができる前は、blind_on_openが「作ったとき」も兼ねていたので、その値を引き継ぐ
    settings.blind_on_create = typeof saved.blind_on_create === "boolean" ? saved.blind_on_create : settings.blind_on_open;
    if (READING_STYLES.includes(saved.speech_reading_style)) settings.speech_reading_style = saved.speech_reading_style;
    if (ANSWER_MODES.includes(saved.pdf_answer_mode)) settings.pdf_answer_mode = saved.pdf_answer_mode;
    if (ORIENTATIONS.includes(saved.pdf_orientation)) settings.pdf_orientation = saved.pdf_orientation;
    //Tkinter版の声の名前(「既定の音声」「Kyoko」など)はブラウザの声と合わないので、見つからなければ既定の声を使う
    if (typeof saved.speech_voice_name === "string") settings.speech_voice_name = saved.speech_voice_name;
    generationOptions = loadGenerationOptions(saved.generation_options);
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
    setStatus("設定を保存しました", "success");
  } catch (e) {
    setStatus("設定の保存に失敗しました: " + errorText(e), "error");
  }
  if (currentRecord) renderResult(currentRecord);
  if (key.startsWith("speech_")) showSpeechModel();
  if (key === "show_index") drawFontSamples();
}

//フォントサイズの見本(設定)。valueを渡すと、保存する前の入力中の値で描く
const SAMPLE_PROBLEM = { terms: ["7264815", "39058", "-580926", "18093742", "-46173"], answer: "24770516" };
const SAMPLE_DIGIT_MAX = 8;

function drawFontSamples(problemPt = settings.font_size, stopwatchPt = settings.stopwatch_font_size) {
  const problem = $("fontSampleProblem");
  problem.textContent = formatProblem(SAMPLE_PROBLEM, 1, SAMPLE_DIGIT_MAX);
  problem.style.fontSize = `${problemPt}pt`;
  $("fontSampleStopwatch").style.fontSize = `${stopwatchPt}pt`;
}

//入力中の値(範囲外でも範囲に収めて)を見本に映す。保存は欄を確定(change)したとき
function bindFontSamples() {
  $("setFontSize").addEventListener("input", (e) => {
    const value = clampSetting("font_size", e.target.value);
    if (value !== null) drawFontSamples(value, undefined);
  });
  $("setStopwatchFont").addEventListener("input", (e) => {
    const value = clampSetting("stopwatch_font_size", e.target.value);
    if (value !== null) drawFontSamples(undefined, value);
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
let tagChoices = [];       //ボタンとして並べるタグ(記録で使われているものと、⊕で作ったもの)
let lastCreatedId = null;  //最後に作った記録(「印刷」で使う)

//[項目名, 単位, 入力例]。入力欄の並び順
const ROW_FIELDS = [["min", "桁", "4"], ["max", "桁", "7"], ["unit", "口", "10"], ["num", "問", "5"]];

//行ごとに変えられる条件。choicesは[値, ボタンの文字, 行に出す短い説明]。"none"は「指定しない」
const ROW_OPTIONS = [
  { key: "CARRY_LEVEL", label: "繰り上がり・繰り下がり", minusOnly: false,
    choices: [["high", "多", "繰上:多"], ["mid", "中", "繰上:中"], ["low", "少", "繰上:少"], ["none", "指定しない", ""]] },
  { key: "FINAL_SIGN", label: "答えの正負", minusOnly: true,
    choices: [["positive", "＋", "答え正"], ["negative", "−", "答え負"], ["none", "指定しない", ""]] },
];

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
  $("genTotal").textContent = genRows.length > 1 ? `${genRows.length}条件・計${total}問(合計${LIMITS.num}問まで)` : "";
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

function bindRows() {
  const box = $("genRows");
  box.addEventListener("input", (e) => {
    if (!e.target.matches(".gen-field")) return;
    rowOfElement(e.target)[e.target.dataset.field] = e.target.value;
    showRowTotal();
    saveInputsLater();
  });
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

//タグのボタンを作り直す。選んでいるタグは、ほかで使われていなくても並べる
function renderGenTags() {
  tagChoices = [...new Set([...tagChoices, ...genTags])];
  $("genTagChips").innerHTML = tagChoices.map((tag) => {
    const on = genTags.includes(tag);
    return `<button class="tag-chip ${on ? "on" : ""}" data-tag="${esc(tag)}" aria-pressed="${on}">${esc(tag)}</button>`;
  }).join("");
}

//記録・お気に入りで使われているタグを読み込む。まだ使っていない、⊕で作ったタグは後ろに残す
async function refreshTagChoices() {
  try {
    tagChoices = [...new Set([...JSON.parse(await callPy("list_tags")), ...tagChoices])];
    renderGenTags();
  } catch (e) {
    console.warn("タグの一覧を読み込めませんでした:", e);
  }
}

function toggleGenTag(tag) {
  const index = genTags.indexOf(tag);
  if (index >= 0) genTags.splice(index, 1); else genTags.push(tag);
  renderGenTags();
  $("genTagChips").querySelector(`[data-tag="${CSS.escape(tag)}"]`).focus();
  saveInputsLater();
}

//⊕で開いた欄に書いたタグを足して、選んだ状態にする(「、」か「,」で区切れば一度に複数)
function commitNewTag() {
  const input = $("genTagNew");
  if (input.hidden) return;
  for (const tag of splitTags(input.value)) if (!genTags.includes(tag)) genTags.push(tag);
  closeNewTag();
  renderGenTags();
  saveInputsLater();
}

function closeNewTag() {
  $("genTagNew").value = "";
  $("genTagNew").hidden = true;
}

function bindGenTags() {
  $("genTagChips").addEventListener("click", (e) => {
    const chip = e.target.closest(".tag-chip");
    if (chip) toggleGenTag(chip.dataset.tag);
  });
  //欄が開いているときに押したら、書いたものを確定する(押した時点で欄からフォーカスが外れて閉じるのを防ぐ)
  $("btnTagAdd").addEventListener("pointerdown", (e) => e.preventDefault());
  $("btnTagAdd").addEventListener("click", () => {
    if (!$("genTagNew").hidden) { commitNewTag(); return; }
    $("genTagNew").hidden = false;
    $("genTagNew").focus();
  });
  $("genTagNew").addEventListener("keydown", (e) => {
    if (isImeKey(e)) return;
    if (e.key === "Enter") { e.preventDefault(); commitNewTag(); $("btnTagAdd").focus(); }
    if (e.key === "Escape") { closeNewTag(); $("btnTagAdd").focus(); }
  });
  $("genTagNew").addEventListener("blur", commitNewTag);
}

//目のアイコン: 作ったときに、はじめから全問を隠しておくか
function showBlindOnCreate() {
  const on = settings.blind_on_create;
  $("btnBlindOnCreate").setAttribute("aria-pressed", String(on));
  $("btnBlindOnCreate").title = on ? "作ったときに隠す: オン" : "作ったときに隠す: オフ";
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
  for (const el of allFields()) el.classList.remove("invalid");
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
  if (!rows) return;
  const rowsJson = JSON.stringify(rows);
  const oneLine = (text) => text.split("\n").join(" / ");

  $("btnCreate").disabled = true;
  setStatus("問題を生成しています…", "info", null);
  let started = false;   //作成結果の画面を「生成中」にしたか
  try {
    //実現できない条件なら、画面を変えずに知らせる
    const check = JSON.parse(await callPy("check_rows", rowsJson));
    if (check.errors.length) {
      setStatus("この条件では作れません: " + oneLine(check.errors.join("\n")), "error");
      return;
    }
    started = true;
    stopReading();
    $("resultTitle").textContent = "生成中…";
    $("resultInfo").textContent = describeRows(rows.map((row) => ({ ...row, modes: row.SUBS })));
    $("resultTags").innerHTML = "";
    $("resultRows").hidden = true;
    $("problems").className = "problems placeholder";
    $("problems").textContent = "問題を作っています…";
    $("navResult").disabled = false;
    showPanel("result");

    const result = JSON.parse(await callPy("generate_and_save", rowsJson, $("genName").value, JSON.stringify(genTags)));
    if (result.error) throw new Error(oneLine(result.error));
    showRecord(result, settings.blind_on_create);
    setLastCreated(result.record_id);
    $("genName").value = "";   //続けて作ったときに、同じ名前の記録が増えないように

    const count = result.problems.length;
    if (result.notes.length) {
      setStatus(`${count}問を生成し、記録に保存しました。条件を満たせず、いちばん近い形で作った問題が${result.notes.length}問あります(その問題に「妥協」と出ています)`, "warn");
    } else {
      setStatus(`${count}問を生成し、記録に保存しました` + (result.warnings.length ? `(注意: ${result.warnings[0]})` : ""), "success", 8000);
    }
  } catch (e) {
    if (started) cancelCreating();
    setStatus("問題の生成に失敗しました: " + errorText(e), "error");
  } finally {
    $("btnCreate").disabled = false;
  }
}

//作れなかったとき: 作成結果の画面を作る前に戻して、作問条件に戻る
function cancelCreating() {
  if (currentRecord) renderResult(currentRecord);
  else $("navResult").disabled = true;
  showPanel("main");
}

function setLastCreated(recordId) {
  lastCreatedId = recordId;
  $("btnPrintCreated").disabled = !recordId;
}

//「印刷」: 最後に作った問題を印刷する。名前の変更などが反映されるよう、記録を読み直す
async function printLastCreated() {
  try {
    openPdfDialog(JSON.parse(await callPy("load_record", lastCreatedId)));
  } catch (e) {
    setStatus("最後に作った問題を読み込めませんでした: " + errorText(e), "error");
  }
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
   作成結果の表示
   ============================================================ */

let currentRecord = null;   //いま表示している記録(web_bridge._record_view()の形)
let blinded = new Set();    //ブラインド中の問題の番号(0始まり)。設定の変更などで描き直しても保つ

//別の記録を表示する(読み上げ中なら止める)。blind: はじめから全問を隠しておくか
function showRecord(record, blind = settings.blind_on_open) {
  stopReading();
  durationNotes = {};
  currentRecord = record;
  blinded = new Set(blind ? record.problems.map((_, i) => i) : []);
  renderResult(record);
}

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

//1問ぶんを、Tkinter版のformat_problem()と同じ並び(項、区切り線、答え)の文字にする
function formatProblem(problem, number, digitMax) {
  const lines = [];
  if (settings.show_index) lines.push(`${number}問目`);
  for (const term of problem.terms) lines.push(withCommas(term));
  lines.push("-".repeat(digitMax + 2));
  lines.push(withCommas(problem.answer));
  return lines.join("\n");
}

//いま表示している記録・お気に入りを区別する値(読み上げ中の問題を見分けるのに使う)
const viewKey = (record) => (record ? (record.kind === "favorite" ? "fav:" + record.favorite_id : "rec:" + record.record_id) : "");

function renderResult(record) {
  const isFavorite = record.kind === "favorite";
  $("resultTitle").textContent = (isFavorite ? "★ " : "") + (record.display_name || "作成結果");
  $("resultTags").innerHTML = record.tags.map((tag) => `<span class="tag-label">${esc(tag)}</span>`).join("");
  $("resultInfo").textContent = (isFavorite ? `お気に入り(出典: ${record.source.record_name} の${record.source.problem_number}問目)  ` : "")
    + describeRows(record.rows);
  $("resultRows").hidden = record.rows.length === 1;
  $("resultRowList").innerHTML = record.rows.map((row) => `<li>${esc(describeRow(row))}</li>`).join("");
  //区切り線の長さは、その問題の条件の最大桁数に合わせる
  const digitMax = (p) => Math.max(record.rows[p.row].MAX || 0, record.rows[p.row].MIN || 0);
  const label = (p) => problemLabel(record, p);
  const box = $("problems");
  box.className = "problems";
  box.innerHTML = record.problems.map((p, i) => `
    <article class="problem" data-problem="${i}" tabindex="-1">
      ${label(p) ? `<div class="problem-label">${esc(label(p))}</div>` : ""}
      <div class="problem-body ${blinded.has(i) ? "blinded" : ""}">
        <pre class="problem-text" style="font-size:${settings.font_size}pt">${esc(formatProblem(p, i + 1, digitMax(p)))}</pre>
      </div>
      <button class="btn primary play-btn" data-play="${i}">▶ 再生</button>
      ${blindButtonHtml(i)}
      ${settings.show_duration ? `<div class="problem-duration" data-duration="${i}">${esc(durationText(p, i))}</div>` : ""}
      ${p.relaxed.length ? `<div class="problem-note">妥協: ${p.relaxed.map(esc).join("、")}</div>` : ""}
      ${settings.show_digit_distribution ? `<div class="problem-digits" ${blinded.has(i) ? "hidden" : ""}>${esc(p.digits)}</div>` : ""}
      ${settings.show_memo ? `<input class="memo-input" data-index="${i}" placeholder="メモ" value="${esc(p.memo)}">` : ""}
      ${isFavorite ? "" : favoriteButtonHtml(p, i)}
    </article>`).join("");
  updatePlayButtons();
}

/* ---------- ブラインド(問題ごとに項と答えを隠す) ---------- */
//切り替えは「隠す/表示」ボタンか、問題の枠を押してからBキー。数字の出現割合も中身の手がかりになるので一緒に隠す

function blindButtonHtml(index) {
  const on = blinded.has(index);
  return `<button class="btn neutral blind-btn ${on ? "on" : ""}" data-blind="${index}" aria-pressed="${on}" title="Bキーでも切り替えられます">${on ? "表示" : "隠す"}</button>`;
}

function toggleBlind(index) {
  if (!currentRecord || !currentRecord.problems[index]) return;
  if (blinded.has(index)) blinded.delete(index); else blinded.add(index);
  const card = $("problems").querySelector(`[data-problem="${index}"]`);
  if (!card) return;
  const on = blinded.has(index);
  card.querySelector(".problem-body").classList.toggle("blinded", on);
  const digits = card.querySelector(".problem-digits");
  if (digits) digits.hidden = on;
  const button = card.querySelector(".blind-btn");
  button.textContent = on ? "表示" : "隠す";
  button.classList.toggle("on", on);
  button.setAttribute("aria-pressed", String(on));
}

function bindBlind() {
  $("problems").addEventListener("click", (e) => {
    const button = e.target.closest(".blind-btn");
    if (button) toggleBlind(Number(button.dataset.blind));
  });
  //枠を押したら枠にフォーカスを移す(Bキーで切り替える問題を決めるため。ボタン・メモ欄はそのまま)
  $("problems").addEventListener("pointerdown", (e) => {
    const card = e.target.closest(".problem");
    if (card && !e.target.closest("button, input")) card.focus({ preventScroll: true });
  });
  $("problems").addEventListener("keydown", (e) => {
    if (e.key !== "b" && e.key !== "B") return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing || e.target.matches("input, textarea, select")) return;
    const card = e.target.closest(".problem");
    if (!card) return;
    e.preventDefault();
    toggleBlind(Number(card.dataset.problem));
  });
}

//お気に入りボタン(登録済みなら★、未登録なら☆。Tkinter版と同じ表示)
function favoriteButtonHtml(problem, index) {
  return `<button class="btn neutral fav-btn ${problem.favorite ? "on" : ""}" data-fav="${index}" aria-pressed="${problem.favorite}">${problem.favorite ? "★ お気に入り" : "☆ お気に入り"}</button>`;
}

async function toggleFavorite(button) {
  if (!currentRecord || currentRecord.kind !== "record") return;
  const index = Number(button.dataset.fav);
  const problem = currentRecord.problems[index];
  button.disabled = true;
  try {
    const result = JSON.parse(await callPy("toggle_favorite", currentRecord.record_id, index));
    problem.favorite = result.favorite;
    button.outerHTML = favoriteButtonHtml(problem, index);
    if (result.favorite) setStatus(`${index + 1}問目をお気に入りに登録しました`, "success");
    else offerFavoriteUndo(`${index + 1}問目をお気に入りから外しました`, result.undo);
    if (recordView === "favorites") refreshRecords();
  } catch (e) {
    button.disabled = false;
    setStatus("お気に入りの更新に失敗しました: " + errorText(e), "error");
  }
}

//ほかの画面でお気に入りを外した・戻したとき、開いている記録の★を合わせる
//origin: お気に入りの出典 {record_id, problem_number}
function showFavoriteMark(origin, favorite) {
  if (!currentRecord || currentRecord.kind !== "record" || currentRecord.record_id !== origin.record_id) return;
  const index = origin.problem_number - 1;
  const button = $("problems").querySelector(`[data-fav="${index}"]`);
  if (!button) return;
  currentRecord.problems[index].favorite = favorite;
  button.outerHTML = favoriteButtonHtml(currentRecord.problems[index], index);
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

async function saveMemo(input) {
  if (!currentRecord) return;
  const index = Number(input.dataset.index);
  const problem = currentRecord.problems[index];
  if (!problem || problem.memo === input.value) return;
  try {
    if (currentRecord.kind === "favorite") {
      await callPy("update_favorite_memo", currentRecord.favorite_id, input.value);
    } else {
      await callPy("update_memo", currentRecord.record_id, index, input.value);
    }
    problem.memo = input.value;
    setStatus(currentRecord.kind === "favorite" ? "お気に入りのメモを保存しました" : `${index + 1}問目のメモを保存しました`, "success");
  } catch (e) {
    setStatus("メモの保存に失敗しました: " + errorText(e), "error");
  }
}


/* ============================================================
   作問記録パネル(記録/お気に入りの切り替え)
   ============================================================ */
//一覧の1行は {id, display_name, summary, tags}。idは記録ならファイル名、お気に入りならお気に入りのID。

let recordView = "records";    //"records"(記録)か "favorites"(お気に入り)
let recordEntries = [];
let selectedRecordId = null;
const isFavoritesView = () => recordView === "favorites";
const VIEW_WORDS = { records: "記録", favorites: "お気に入り" };

async function refreshRecords() {
  try {
    const criteria = currentCriteria();
    const view = recordView;
    const result = JSON.parse(await callPy(view === "favorites" ? "list_favorites" : "list_records", JSON.stringify(criteria)));
    if (view !== recordView) return;   //待っている間に表示を切り替えた
    recordEntries = result.entries.map((e) => ({ ...e, id: view === "favorites" ? e.favorite_id : e.record_id }));
    if (!recordEntries.some((e) => e.id === selectedRecordId)) selectedRecordId = null;
    renderRecordList();
    const filtering = criteria.text || result.filter_text;
    $("recFilterInfo").textContent = (filtering ? `${recordEntries.length}件ヒットしました(全${result.total}件)` : `全${result.total}件`)
      + (result.filter_text ? `  絞り込み中: ${result.filter_text}` : "");
    showFilterSummary(result.filter_text);
    $("recAllTags").textContent = "使われているタグ: " + (result.all_tags.length ? result.all_tags.join("、") : "(なし)");
    renderTagChips(result.all_tags);
  } catch (e) {
    setStatus("一覧の読み込みに失敗しました: " + errorText(e), "error");
  }
}

function renderRecordList() {
  const list = $("recList");
  if (!recordEntries.length) {
    const filtering = Object.keys(recordFilter).length || $("recSearch").value.trim();
    list.innerHTML = filtering
      ? `<div class="record-empty">条件に合う${VIEW_WORDS[recordView]}はありません。</div>`
      : isFavoritesView()
        ? `<div class="record-empty">お気に入りはまだありません。作成結果の「☆ お気に入り」で登録できます。</div>`
        : `<div class="record-empty">記録はまだありません。</div>`;
    return;
  }
  list.innerHTML = recordEntries.map((e) => `
    <div class="record-row ${e.id === selectedRecordId ? "selected" : ""}" role="option" aria-selected="${e.id === selectedRecordId}" data-id="${esc(e.id)}">
      <span class="record-name">${isFavoritesView() ? "★ " : ""}${esc(e.display_name)}</span>
      <span class="record-summary">${esc(e.summary)}</span>
      ${e.tags.length ? `<span class="record-tags">[${e.tags.map(esc).join(", ")}]</span>` : ""}
    </div>`).join("");
}

//「記録 / お気に入り」の切り替え。使えるボタンも切り替える(Tkinter版と同じく、お気に入りは名前を変えられない)
function setRecordView(view) {
  recordView = view;
  selectedRecordId = null;
  $("recTags").value = "";
  const favorites = isFavoritesView();
  $("btnRecDelete").textContent = favorites ? "お気に入りから外す" : "削除";
  $("btnRecRename").disabled = favorites;
  $("recRename").disabled = favorites;
  $("recRename").placeholder = favorites ? "(お気に入りは名前を変えられません)" : "例: 9月分の見取算セット";
  $("recList").setAttribute("aria-label", favorites ? "お気に入りの一覧" : "記録の一覧");
  //お気に入りは1問ずつなので、問題数では絞り込まない
  for (const id of ["fNumFrom", "fNumTo"]) $(id).disabled = favorites;
  $("fNumLabel").classList.toggle("muted", favorites);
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
  const entry = recordEntries.find((e) => e.id === entryId);
  $("recTags").value = entry ? entry.tags.join("、") : "";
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
    showRecord(await loadSelectedEntry(entry));
    $("navResult").disabled = false;
    showPanel("result");
    setStatus(`「${entry.display_name}」を開きました`, "success");
  } catch (e) {
    setStatus(`「${entry.display_name}」を開けませんでした: ${errorText(e)}`, "error");
  }
}

//いま開いているものが消えたら、作成結果を閉じる。
//戻り値: 「元に戻す」のときに、閉じたものをもう一度見られるようにする関数
function closeResultIfShowing(key) {
  if (!currentRecord || viewKey(currentRecord) !== key) return () => {};
  const closed = currentRecord;
  stopReading();
  currentRecord = null;
  $("navResult").disabled = true;
  return () => {
    if (currentRecord) return;   //そのあと別のものを開いた
    showRecord(closed);
    $("navResult").disabled = false;
  };
}

async function deleteSelectedRecord() {
  if (isFavoritesView()) return removeSelectedFavorite();
  const entry = requireSelected("削除する記録を選んでください");
  if (!entry) return;
  selectedRecordId = null;   //続けて押しても、同じものを2回消さないように
  try {
    const undo = await callPy("delete_record", entry.id);
    const reopen = closeResultIfShowing("rec:" + entry.id);
    const wasLastCreated = entry.id === lastCreatedId;
    if (wasLastCreated) setLastCreated(null);
    offerUndo(`「${entry.display_name}」を削除しました`, `「${entry.display_name}」の削除`, async () => {
      await callPy("restore_record", undo);
      reopen();
      if (wasLastCreated && !lastCreatedId) setLastCreated(entry.id);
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
  try {
    const result = JSON.parse(await callPy("remove_favorite", entry.id));
    showFavoriteMark(result, false);
    offerFavoriteUndo(`「${entry.display_name}」をお気に入りから外しました`, result.undo, closeResultIfShowing("fav:" + entry.id));
    await refreshRecords();
  } catch (e) {
    setStatus("お気に入りの更新に失敗しました: " + errorText(e), "error");
  }
}

async function setSelectedTags() {
  const entry = requireSelected("タグを付ける記録を選んでください");
  if (!entry) return;
  try {
    const fn = isFavoritesView() ? "set_favorite_tags" : "set_record_tags";
    const tags = JSON.parse(await callPy(fn, entry.id, $("recTags").value));
    await refreshRecords();
    setStatus(tags.length ? "タグを設定しました" : "タグを外しました", "success");
  } catch (e) {
    setStatus("タグの保存に失敗しました: " + errorText(e), "error");
  }
}

async function renameSelectedRecord() {
  if (isFavoritesView()) {
    setStatus("お気に入りの名前は変更できません", "error");
    return;
  }
  const entry = requireSelected("名前を変更する記録を選んでください");
  if (!entry) return;
  const newName = $("recRename").value.trim();
  if (!newName) {
    showInputError("新しい名前を入力してください", $("recRename"));
    return;
  }
  try {
    await callPy("rename_record", entry.id, newName);
    $("recRename").value = "";
    if (currentRecord && viewKey(currentRecord) === "rec:" + entry.id) {
      currentRecord.display_name = newName;
      $("resultTitle").textContent = newName;
    }
    await refreshRecords();
    setStatus(`記録の名前を「${newName}」に変更しました`, "success");
  } catch (e) {
    setStatus("名前の変更に失敗しました: " + errorText(e), "error");
  }
}

/* ---------- 詳細絞り込み ---------- */
//条件はrecords_search.pyのcriteria形式(文字の検索欄は別。一覧を作るときに足す)。
//記録とお気に入りで同じ条件を使う(Tkinter版と同じ)。問題数はお気に入りでは使わない。

let recordFilter = {};

//[入力欄の下限, 上限, criteriaの下限キー, 上限キー, 項目名, 種類]
const FILTER_RANGES = [
  ["fDigitFrom", "fDigitTo", "digit_from", "digit_to", "桁数", "int"],
  ["fUnitFrom", "fUnitTo", "unit_from", "unit_to", "口数", "int"],
  ["fNumFrom", "fNumTo", "num_from", "num_to", "問題数", "int"],
  ["fCarryFrom", "fCarryTo", "carry_from", "carry_to", "繰り上がり回数", "float"],
  ["fCrossFrom", "fCrossTo", "crossings_from", "crossings_to", "マイナスになる回数", "float"],
  ["fDateFrom", "fDateTo", "date_from", "date_to", "作成日", "date"],
];

//入力欄の値を読む。空欄はnull。正しくなければErrorにする(欄に印を付ける)
function readFilterValue(input, label, kind) {
  input.classList.remove("invalid");
  if (input.validity && input.validity.badInput) {
    input.classList.add("invalid");
    throw new Error(`「${label}」の入力が正しくありません`);
  }
  const text = input.value.trim();
  if (text === "") return null;
  if (kind === "date") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) { input.classList.add("invalid"); throw new Error(`「${label}」の入力が正しくありません: ${text}`); }
    return text;
  }
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0 || (kind === "int" && !Number.isInteger(value))) {
    input.classList.add("invalid");
    throw new Error(`「${label}」には${kind === "int" ? "0以上の整数" : "0以上の数"}を入れてください: ${text}`);
  }
  return value;
}

//フォームから条件を作る(正しくなければErrorを投げる)
function readFilterForm() {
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
  const modes = [...document.querySelectorAll('input[name="fMode"]:checked')].map((box) => Number(box.value));
  if (modes.length) criteria.modes = modes;
  const tags = $("fTags").value.trim();
  if (tags) criteria.tags = tags;   //区切り方はPython側(records_store.parse_tags)に任せる
  if ($("fMemo").value) criteria.has_memo = $("fMemo").value === "true";
  if ($("fPlayed").value) criteria.played = $("fPlayed").value === "true";
  if ($("fRelaxed").checked) criteria.has_relaxed = true;
  return criteria;
}

//一覧を作るときの条件(文字の検索欄を足し、お気に入りでは問題数を外す)
function currentCriteria() {
  const criteria = { ...recordFilter, text: $("recSearch").value.trim() };
  if (isFavoritesView()) { delete criteria.num_from; delete criteria.num_to; }
  return criteria;
}

async function applyFilter(event) {
  if (event) event.preventDefault();
  try {
    recordFilter = readFilterForm();
  } catch (e) {
    showInputError(e.message);   //欄の印はreadFilterForm()が付けている
    return;
  }
  await refreshRecords();
  setStatus(Object.keys(recordFilter).length ? "条件で絞り込みました" : "絞り込みの条件はありません", "info");
}

function clearFilter() {
  $("recFilterForm").reset();
  for (const input of $("recFilterForm").querySelectorAll(".invalid")) input.classList.remove("invalid");
  recordFilter = {};
  renderTagChips(lastAllTags);
  refreshRecords();
  setStatus("絞り込みの条件をすべて外しました", "info");
}

//「詳細絞り込み」の見出しに、いまの条件を短く出す
function showFilterSummary(filterText) {
  const summary = $("recFilterSummary");
  summary.textContent = filterText ? `絞り込み中: ${filterText}` : "条件なし";
  summary.classList.toggle("active", Boolean(filterText));
}

//使われているタグを押せるボタンにする(押すとタグ欄に足す/外す。絞り込むのは「絞り込む」で)
let lastAllTags = [];
function splitTags(text) {
  return text.split(/[、,，]/).map((t) => t.trim()).filter(Boolean);
}
function renderTagChips(allTags) {
  lastAllTags = allTags;
  const chosen = new Set(splitTags($("fTags").value).map((t) => t.toLowerCase()));
  $("fTagChips").innerHTML = allTags.length
    ? allTags.map((tag) => `<button type="button" class="tag-chip ${chosen.has(tag.toLowerCase()) ? "on" : ""}" data-tag="${esc(tag)}" aria-pressed="${chosen.has(tag.toLowerCase())}">${esc(tag)}</button>`).join("")
    : `<span class="muted small">(タグはまだありません)</span>`;
}
function toggleTagChip(tag) {
  const tags = splitTags($("fTags").value);
  const index = tags.findIndex((t) => t.toLowerCase() === tag.toLowerCase());
  if (index >= 0) tags.splice(index, 1); else tags.push(tag);
  $("fTags").value = tags.join("、");
  renderTagChips(lastAllTags);
}

function bindRecordFilter() {
  $("recFilterForm").addEventListener("submit", applyFilter);
  $("btnFilterClear").addEventListener("click", clearFilter);
  $("fTagChips").addEventListener("click", (e) => {
    const chip = e.target.closest(".tag-chip");
    if (chip) toggleTagChip(chip.dataset.tag);
  });
  $("fTags").addEventListener("input", () => renderTagChips(lastAllTags));
}


function bindRecordList() {
  const list = $("recList");
  list.addEventListener("click", (e) => {
    const row = e.target.closest(".record-row");
    if (row) selectRecord(row.dataset.id);
  });
  list.addEventListener("dblclick", (e) => {
    const row = e.target.closest(".record-row");
    if (!row) return;
    selectRecord(row.dataset.id);
    openSelectedRecord();
  });
  list.addEventListener("keydown", (e) => {
    if (!recordEntries.length) return;
    const index = recordEntries.findIndex((r) => r.id === selectedRecordId);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = index < 0 ? 0 : Math.min(recordEntries.length - 1, Math.max(0, index + (e.key === "ArrowDown" ? 1 : -1)));
      selectRecord(recordEntries[next].id);
    } else if (e.key === "Enter" && index >= 0) {
      e.preventDefault();
      openSelectedRecord();
    }
  });
  bindRecordFilter();
  for (const radio of document.querySelectorAll('input[name="recView"]')) {
    radio.addEventListener("change", () => { if (radio.checked) setRecordView(radio.value); });
  }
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
const VOICE_TRY_TEXT = ["願いましては", "7240000円なり", "ひいては538円では"];

let voices = [];              //選べる声(SpeechSynthesisVoice)
let speechRate = 1.0;         //今の速さ(倍率)。自動のときは最後に使った値
let speechJob = null;         //読み上げ中の仕事 {kind, recordId, index, cancelled, wake}
let durationNotes = {};       //問題番号 -> 再生時間の欄に出す文字(この画面で読んだ結果)

const voiceIdOf = (voice) => (voice ? `${voice.name}|${voice.lang}` : "");
const speechSleep = (seconds) => new Promise((resolve) => {
  //中断されたらすぐ起きられるよう、起こす関数を今の仕事に預けておく
  const timer = setTimeout(resolve, seconds * 1000);
  if (speechJob) speechJob.wake = () => { clearTimeout(timer); resolve(); };
});

function loadVoices() {
  if (!speechSupported) return;
  const all = speechSynthesis.getVoices();
  const japanese = all.filter((v) => v.lang.toLowerCase().replace("_", "-").startsWith("ja"));
  //日本語の声が1つもない環境(言語パックが入っていないWindowsなど)では、すべての声を出す
  voices = japanese.length ? japanese : all;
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
  showSpeechModel();
}

//設定の声。保存した声がこのPCにない場合は、一覧の先頭(日本語の声)を使う
function currentVoice() {
  return voices.find((v) => voiceIdOf(v) === settings.speech_voice_name) || voices[0] || null;
}

function speechOptions() {
  return {
    style: settings.speech_reading_style,
    kana_from_digits: settings.speech_kana_from_digits,
    voice_id: voiceIdOf(currentVoice()),
    auto_rate: settings.auto_rate,
    rate: speechRate,
    target_seconds: settings.speech_target_seconds,
    pause_seconds: settings.pause_seconds,
  };
}

/*
  1フレーズを読み、終わるまで待つ。
  戻り値: {ok, seconds(指示してから読み終わるまで), latency(声が出るまで), speech(話した時間)}
  ブラウザによっては、終わりの知らせ(onend)が来ないことがあるので、
  timeoutSeconds たっても終わらなければ失敗として扱う。
*/
function speakOnce(text, rate, timeoutSeconds = 20) {
  return new Promise((resolve) => {
    const utterance = new SpeechSynthesisUtterance(text);
    const voice = currentVoice();
    if (voice) { utterance.voice = voice; utterance.lang = voice.lang; } else { utterance.lang = "ja-JP"; }
    utterance.rate = rate;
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
}

//読み上げ・測定を止める(何も動いていなければ何もしない)
function stopReading() {
  if (!speechJob) return;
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

//record: 読み上げを始めたときの記録。別の記録に切り替わっていたら何もしない
function setDurationNote(record, index, text) {
  if (record !== currentRecord) return;
  durationNotes[index] = text;
  const el = $("problems").querySelector(`[data-duration="${index}"]`);
  if (el) el.textContent = text;
}

//再生ボタンの表示。読み上げ中は、その問題のボタンだけを「中断」にして、ほかは押せなくする
function updatePlayButtons() {
  for (const button of $("problems").querySelectorAll(".play-btn")) {
    const playing = speechJob && speechJob.kind === "problem" && currentRecord
      && speechJob.recordKey === viewKey(currentRecord) && speechJob.index === Number(button.dataset.play);
    button.textContent = playing ? "⏹ 中断" : "▶ 再生";
    button.classList.toggle("playing", Boolean(playing));
    button.disabled = !speechSupported || (Boolean(speechJob) && !playing);
  }
  $("btnVoiceTry").disabled = Boolean(speechJob) && speechJob.kind !== "try";
  $("btnVoiceTry").textContent = speechJob && speechJob.kind === "try" ? "止める" : "試しに読む";
  $("btnRateMeasure").disabled = Boolean(speechJob) && speechJob.kind !== "measure";
  $("btnRateMeasure").textContent = speechJob && speechJob.kind === "measure" ? "測定を中断" : "この声の速さを測る";
}

function showRate() {
  $("setRate").value = speechRate.toFixed(2);
  $("setRate").disabled = settings.auto_rate;
}

async function playProblem(index) {
  if (!currentRecord) return;
  if (speechJob) {
    //読み上げ中の問題のボタン(「中断」)を押したら止める
    if (speechJob.kind === "problem" && speechJob.recordKey === viewKey(currentRecord) && speechJob.index === index) {
      stopReading();
      setStatus("読み上げを中断しています…", "info", null);
    } else {
      setStatus("ほかの読み上げ中です。終わってからもう一度お試しください", "error");
    }
    return;
  }
  const record = currentRecord;
  const problem = record.problems[index];
  if (!problem) return;
  if (!(await beginSpeechJob({ kind: "problem", recordKey: viewKey(record), index }))) return;
  const job = speechJob;
  const options = speechOptions();

  let elapsed = null;        //「願いましては」を除いた再生時間(最後まで読めたときだけ)
  let bodyStarted = null;
  let errorMessage = null;
  const observations = [];   //学び直しの呼び出し(終わったあとにまとめて待つ)
  try {
    const plan = JSON.parse(await callPy("plan_reading", JSON.stringify(problem.terms), JSON.stringify(options)));
    const rate = plan.rate;
    if (settings.auto_rate) { speechRate = rate; showRate(); }
    setStatus(`${index + 1}問目を読み上げています…(速さ ${rate.toFixed(2)}倍・見積もり ${plan.predicted_total.toFixed(1)}秒)`, "info", null);
    setDurationNote(record, index, "読み上げ中…");

    for (let i = 0; i < plan.parts.length && !job.cancelled; i++) {
      const phrase = plan.parts[i];
      if (i === 1) bodyStarted = performance.now();
      const result = await speakOnce(phrase, rate, 5 + plan.predicted[i] * 4);
      if (job.cancelled) break;
      if (!result.ok) { errorMessage = result.error; break; }
      if (i === 0) continue;   //「願いましては」は学び直しにも間にも使わない
      observations.push(callPy("observe_phrase", phrase, result.seconds, rate, options.voice_id, options.style, options.kana_from_digits));
      if (i < plan.parts.length - 1 && settings.pause_seconds > 0) await speechSleep(settings.pause_seconds);
    }
    if (!job.cancelled && !errorMessage) elapsed = (performance.now() - bodyStarted) / 1000;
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
  endSpeechJob();
  showSpeechModel();
  //別の記録を開いた・作ったために止まった場合は、知らせを出さない
  if (record !== currentRecord) return;

  if (errorMessage) {
    setDurationNote(record, index, "");
    setStatus(`読み上げに失敗しました: ${errorMessage}`, "error");
  } else if (elapsed === null) {
    //「願いましては」の途中で止めたときは、時間を出さない
    setDurationNote(record, index, bodyStarted ? `中断(${((performance.now() - bodyStarted) / 1000).toFixed(2)}秒)` : "中断");
    setStatus("読み上げを中断しました");
  } else {
    setDurationNote(record, index, `再生時間: ${elapsed.toFixed(2)}秒`);
    const target = settings.auto_rate ? `(目標 ${settings.speech_target_seconds}秒)` : "";
    setStatus(`読み上げが完了しました。再生時間 ${elapsed.toFixed(2)}秒${target}`, "success", 8000);
  }
}

//今の声・速さ・読ませ方で短い問題を読む(声の聞こえ方を確かめる)
async function tryVoice() {
  if (speechJob) { if (speechJob.kind === "try") stopReading(); return; }
  if (!(await beginSpeechJob({ kind: "try" }))) return;
  const job = speechJob;
  try {
    for (const phrase of VOICE_TRY_TEXT) {
      const result = await speakOnce(phrase, speechRate);
      if (job.cancelled || !result.ok) break;
      if (settings.pause_seconds > 0) await speechSleep(settings.pause_seconds);
    }
  } finally {
    endSpeechJob();
  }
}

//この声の速さの表を作る(倍率ごとに同じフレーズを読んで、話した時間を測る)
async function measureRateCurve() {
  if (speechJob) {
    if (speechJob.kind === "measure") stopReading();
    return;
  }
  if (!(await beginSpeechJob({ kind: "measure" }))) return;
  const job = speechJob;
  const message = $("rateMeasureMsg");
  message.hidden = false;
  const voiceId = voiceIdOf(currentVoice());
  try {
    const formatted = JSON.parse(await callPy("format_number", MEASURE_NUMBER, settings.speech_reading_style, settings.speech_kana_from_digits));
    const phrase = formatted.text + "円なり";
    const rows = [];
    for (const rate of MEASURE_RATES) {
      const speeches = [];
      for (let k = 0; k < MEASURE_REPEAT; k++) {
        message.textContent = `測っています: 倍率 ${rate.toFixed(1)}(${k + 1}/${MEASURE_REPEAT}回目)…`;
        const result = await speakOnce(phrase, rate);
        if (job.cancelled) { message.textContent = "測定を中断しました。速さの表は変わっていません。"; return; }
        if (!result.ok) { message.textContent = `読み上げに失敗したため、測定をやめました(${result.error})。速さの表は変わっていません。`; return; }
        speeches.push(result.speech);
        await speechSleep(0.3);
      }
      rows.push([rate, speeches.reduce((a, b) => a + b, 0) / speeches.length]);
    }
    const fit = JSON.parse(await callPy("measure_rate_curve_and_save", voiceId, JSON.stringify(rows)));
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
  return changeCalibration("clear_rate_curve_and_save", [voiceIdOf(currentVoice())],
    "この声の速さの表を消しました", "速さの表を消す操作");
}

function resetTimingModel() {
  return changeCalibration("reset_timing_model_and_save", [voiceIdOf(currentVoice()), settings.speech_reading_style, settings.speech_kana_from_digits],
    "補正値を初期値に戻しました", "補正値のリセット");
}

//今の声・読ませ方の補正値と、速さの表を測ったかどうかを出す
async function showSpeechModel() {
  if (!callPy) return;
  try {
    const model = JSON.parse(await callPy("timing_model", voiceIdOf(currentVoice()), settings.speech_reading_style, settings.speech_kana_from_digits));
    const voice = currentVoice();
    $("speechModel").innerHTML = `<span>声: <b>${esc(voice ? voice.name : "(既定)")}</b></span>`
      + `<span>速さの表: <b>${model.curve ? "測定済み" : "未測定"}</b>${model.curve ? "" : "(倍率に反比例とみなす)"}</span>`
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
    setStatus("設定を保存しました", "success");
  } catch (e) {
    setStatus("設定の保存に失敗しました: " + errorText(e), "error");
  }
}

function bindSpeechSettings() {
  $("problems").addEventListener("click", (e) => {
    const button = e.target.closest(".play-btn");
    if (button) playProblem(Number(button.dataset.play));
  });
  //Escで読み上げ・測定を止める(印刷の設定が開いているときは、それを閉じるだけ)
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && speechJob && !$("pdfDialog").open) {
      stopReading();
      setStatus("読み上げを中断しています…", "info", null);
    }
  });

  $("setVoice").addEventListener("change", (e) => {
    $("rateMeasureMsg").hidden = true;   //前の声の測定結果は消す
    saveSetting("speech_voice_name", e.target.value);
  });
  for (const [id, key] of [["setTarget", "speech_target_seconds"], ["setPause", "pause_seconds"], ["setKanaFrom", "speech_kana_from_digits"]]) {
    $(id).addEventListener("change", (e) => {
      const value = clampSetting(key, e.target.value);
      e.target.value = value === null ? settings[key] : value;
      if (value !== null) saveSetting(key, value);
    });
  }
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
  "generate_and_save", "update_memo", "rename_record", "set_record_tags", "delete_record", "restore_record",
  "finish_reading", "toggle_favorite", "remove_favorite", "restore_favorite", "set_favorite_tags",
  "update_favorite_memo", "import_files", "mark_exported",
]);

//書き出すもの。選び忘れに気づかないと困るので選択は覚えず、開くたびにすべて選んだ状態から始める
const exportKindBoxes = [...document.querySelectorAll('input[name="exportKind"]')];
//保存先を選べるブラウザか(EdgeとChromeは選べる。Safariはダウンロードに保存する)
const canPickSaveFile = typeof window.showSaveFilePicker === "function";
let unexportedCount = 0;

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

async function exportBackup() {
  const kinds = exportKindBoxes.filter((box) => box.checked).map((box) => box.value);
  if (!kinds.length) {
    showInputError("書き出すものを1つ以上選んでください");
    return;
  }
  $("btnBackupExport").disabled = true;
  try {
    //保存先を選ぶ画面は、ボタンを押した直後でないと出せないので、中身を作るより先に出す
    const file = await pickSaveFile(`ygen_backup_${localStamp()}.json`);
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
    $("btnBackupExport").disabled = false;
  }
}

async function importFiles(fileList) {
  const files = [];
  for (const file of fileList) files.push({ name: file.name, text: await file.text() });
  if (!files.length) return;
  setStatus("読み込んでいます…", "info", null);
  try {
    const result = JSON.parse(await callPy("import_files", JSON.stringify(files), $("importSettings").checked));
    if (result.settings_loaded) {
      await loadSettings();
      await loadSpeechState();
      if (speechSupported) loadVoices();
      applyStopwatchFont();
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
  $("btnBackupExport").textContent = canPickSaveFile ? "保存先を選んで書き出す" : "書き出す";
  $("exportHow").textContent = canPickSaveFile ? "USBメモリなどにも直接保存できます。" : "このブラウザでは、ダウンロードに保存します。";
  $("btnBackupExport").addEventListener("click", exportBackup);
  $("btnBackupImport").addEventListener("click", () => $("fileImport").click());
  $("fileImport").addEventListener("change", async (e) => {
    await importFiles(e.target.files);
    e.target.value = "";
  });
  //未書き出しがあるときだけ、タブを閉じる前にブラウザ標準の確認を出す(文面は変えられない)
  window.addEventListener("beforeunload", (e) => {
    if (!unexportedCount) return;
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

//保存してある値をフォームに出す
function applyGenerationForm() {
  const o = generationOptions;
  $("gRatioAuto").checked = o.NEGATIVE_RATIO == null;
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
  $("gSign").value = o.FINAL_SIGN || "any";
  $("gCarry").value = o.CARRY_LEVEL || "";
  $("gCoverage").value = o.DIGIT_COVERAGE || "all";
  $("gSameMode").value = o.SAME_DIGIT_MODE || "strict";
  $("gCapMode").value = o.SAME_DIGIT_CAP != null ? "fixed" : "auto";
  $("gCap").value = o.SAME_DIGIT_CAP ?? 2;
  $("gMargin").value = o.SAME_DIGIT_MARGIN ?? GEN_DEFAULT_MARGIN;
  $("gRelaxed").value = o.ALLOW_RELAXED === false ? "false" : "true";
  $("gTime").value = o.TIME_LIMIT_SECONDS ?? GEN_DEFAULT_TIME;
  showGenerationFormState();
}

//自動/固定などに合わせて、使わない入力欄を押せなくする
function showGenerationFormState() {
  $("gRatio").hidden = $("gRatioAuto").checked;
  $("gAutoWrap").hidden = !$("gRatioAuto").checked;
  const fixed = $("gCapMode").value === "fixed";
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
  if (!$("gRatioAuto").checked) {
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
  if (crossMin !== GEN_DEFAULT_CROSSINGS_MIN) o.CROSSINGS_MIN = crossMin;
  if (crossMax !== null) o.CROSSINGS_MAX = crossMax;
  if ($("gSign").value !== "any") o.FINAL_SIGN = $("gSign").value;
  if ($("gCarry").value) o.CARRY_LEVEL = $("gCarry").value;
  if ($("gCoverage").value === "ends") o.DIGIT_COVERAGE = "ends";
  if ($("gSameMode").value === "loose") o.SAME_DIGIT_MODE = "loose";
  if ($("gCapMode").value === "fixed") {
    o.SAME_DIGIT_CAP = readGenInt("gCap", "同じ数字の上限(回)", 1, 9);
  } else {
    const margin = readGenInt("gMargin", "余裕", 0, 9);
    if (margin !== GEN_DEFAULT_MARGIN) o.SAME_DIGIT_MARGIN = margin;
  }
  if ($("gRelaxed").value === "false") o.ALLOW_RELAXED = false;
  const timeInput = $("gTime");
  timeInput.classList.remove("invalid");
  const seconds = Number(timeInput.value);
  if (!Number.isFinite(seconds) || seconds < 0.5 || seconds > 30) {
    timeInput.classList.add("invalid");
    throw new Error("「1問あたりの制限時間」は0.5〜30秒にしてください");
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

async function resetGenerationOptions() {
  for (const input of $("genOptions").querySelectorAll(".invalid")) input.classList.remove("invalid");
  generationOptions = {};
  applyGenerationForm();
  await saveSetting("generation_options", {});
  showGenerationSummary();
  showAllRowStates();
  setStatus("詳細条件を既定に戻しました", "info");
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
  if (["low", "mid", "high"].includes(saved.CARRY_LEVEL)) o.CARRY_LEVEL = saved.CARRY_LEVEL;
  if (saved.DIGIT_COVERAGE === "ends") o.DIGIT_COVERAGE = "ends";
  if (saved.SAME_DIGIT_MODE === "loose") o.SAME_DIGIT_MODE = "loose";
  if (isInt(saved.SAME_DIGIT_CAP) && saved.SAME_DIGIT_CAP >= 1) o.SAME_DIGIT_CAP = saved.SAME_DIGIT_CAP;
  else if (isInt(saved.SAME_DIGIT_MARGIN) && saved.SAME_DIGIT_MARGIN >= 0) o.SAME_DIGIT_MARGIN = saved.SAME_DIGIT_MARGIN;
  if (saved.ALLOW_RELAXED === false) o.ALLOW_RELAXED = false;
  if (Number.isFinite(saved.TIME_LIMIT_SECONDS) && saved.TIME_LIMIT_SECONDS >= 0.5 && saved.TIME_LIMIT_SECONDS <= 30) o.TIME_LIMIT_SECONDS = saved.TIME_LIMIT_SECONDS;
  return o;
}

function bindGenerationOptions() {
  for (const el of $("genOptions").querySelectorAll("input, select")) {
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

function drawStopwatch() {
  $("stopwatchTime").textContent = formatStopwatch(stopwatchElapsed());
  $("stopwatchTime").classList.toggle("running", stopwatch.running);
  stopwatch.frame = stopwatch.running && !$("stopwatch").hidden ? requestAnimationFrame(drawStopwatch) : null;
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

function applyStopwatchFont() {
  $("stopwatchTime").style.fontSize = `${settings.stopwatch_font_size}pt`;
  keepStopwatchInView();
}

//開く/閉じる。閉じても計測は続く(開いたときに続きの時間を出す)
function setStopwatchOpen(open) {
  const panel = $("stopwatch");
  panel.hidden = !open;
  $("navStopwatch").setAttribute("aria-pressed", String(open));
  if (open) {
    applyStopwatchFont();
    if (stopwatch.frame) cancelAnimationFrame(stopwatch.frame);
    drawStopwatch();
    $("btnStopwatchToggle").focus();
  }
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
  //パネルの中でスペースキーを押したら開始/一時停止(押していたボタンに関係なく)
  $("stopwatch").addEventListener("keydown", (e) => {
    if (e.key === " " || e.code === "Space") {
      e.preventDefault();
      if (!e.repeat) toggleStopwatch();
    }
  });
  //パネルの余白を押しても、スペースキーが効くようにする
  $("stopwatch").tabIndex = -1;
  $("stopwatch").addEventListener("pointerdown", (e) => {
    if (!e.target.closest("button")) $("stopwatch").focus({ preventScroll: true });
  });
  $("setStopwatchFont").addEventListener("change", (e) => {
    const value = clampSetting("stopwatch_font_size", e.target.value);
    e.target.value = value === null ? settings.stopwatch_font_size : value;
    if (value !== null) {
      saveSetting("stopwatch_font_size", value);
      applyStopwatchFont();
    }
    drawFontSamples();
  });
  bindStopwatchDrag();
  showStopwatchButtons();
  drawStopwatch();
}


/* ============================================================
   PDF出力(ブラウザの印刷機能を使う)
   ============================================================ */
//印刷用のページを組み立てて印刷画面を開き、送信先の「PDFに保存」で保存してもらう。
//数値は記録の文字列をそのまま並べる(計算はしない)。

const PAPER_MM = { landscape: [297, 210], portrait: [210, 297] };
const PRINT = {
  marginMm: 12,          //用紙の端からの余白
  headMm: 9,             //見出し(名前・条件・ページ番号)の高さ
  gapXmm: 7,             //問題と問題の横の間隔
  gapYmm: 6,             //段と段の縦の間隔
  fontPt: 11,            //問題の文字の大きさ(Tkinter版と同じ)。入らなければ小さくする
  minFontPt: 6,
  lineHeight: 1.3,
  answerFontPt: 11,      //解答ページの文字の大きさ
};
const PT_TO_MM = 25.4 / 72;
const ANSWER_MODES = ["below", "separate", "none"];
const ORIENTATIONS = ["landscape", "portrait"];

let pdfRecord = null;    //出力しようとしている記録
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
  1問のかたまり = 番号の行 + 項の行 + 区切り線 + 答えの行(答えを載せないときは空欄)
  まず11ptで、1問が1ページの高さに収まるかを見て、収まらなければ文字を小さくする。
  そのうえで、横に何問・縦に何段並ぶかを決める。
*/
function planProblemPages(record, orientation) {
  const [paperW, paperH] = PAPER_MM[orientation];
  const innerW = paperW - PRINT.marginMm * 2;
  const innerH = paperH - PRINT.marginMm * 2 - PRINT.headMm;
  const lineCount = Math.max(...record.problems.map((p) => p.terms.length)) + 3;

  let fontPt = PRINT.fontPt;
  const blockHeight = (pt) => lineCount * pt * PT_TO_MM * PRINT.lineHeight;
  while (fontPt > PRINT.minFontPt && blockHeight(fontPt) > innerH) fontPt -= 0.5;
  const lineMm = fontPt * PT_TO_MM * PRINT.lineHeight;

  //いちばん長い項・答え(カンマ込み)の幅で、1問の幅を決める
  //文字数のいちばん多いものだけを測る(数字の幅はそろっているため)
  const texts = record.problems.flatMap((p) => [...p.terms, p.answer]).map(withCommas);
  const longest = texts.reduce((a, b) => (b.length > a.length ? b : a), "");
  const widest = Math.max(textWidthMm(longest, fontPt, "number"), textWidthMm("100.", fontPt, "label"));
  const columnMm = widest + 1;

  const columns = Math.max(1, Math.floor((innerW + PRINT.gapXmm) / (columnMm + PRINT.gapXmm)));
  const rows = Math.max(1, Math.floor((innerH + PRINT.gapYmm) / (lineCount * lineMm + PRINT.gapYmm)));
  return { paperW, paperH, fontPt, lineMm, columnMm, columns, rows, perPage: columns * rows };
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

function pageHtml(paperW, paperH, title, subtitle, pageLabel, body) {
  //高さをわずかに小さくして、端数で白紙のページが挟まらないようにする
  return `<section class="print-page" style="width:${paperW}mm;height:${paperH - 0.5}mm;padding:${PRINT.marginMm}mm">
    <header class="print-head" style="height:${PRINT.headMm - 2}mm;margin-bottom:2mm">
      <span><span class="print-title">${esc(title)}</span>  ${esc(subtitle)}</span><span>${esc(pageLabel)}</span>
    </header>${body}</section>`;
}

//印刷用のページを組み立てる。answerMode: "below"/"separate"/"none"
function buildPrintPages(record, answerMode, orientation) {
  const title = record.display_name || "問題";
  const condition = describeRowsForPrint(record.rows) + (record.rows.length === 1 && record.rows[0].conditions ? ` ${record.rows[0].conditions}` : "");
  const plan = planProblemPages(record, orientation);
  const numbered = record.problems.map((p, i) => ({ p, no: i + 1 }));
  const problemPages = chunk(numbered, plan.perPage);

  let answerPages = [];
  let answerPlan = null;
  if (answerMode === "separate") {
    answerPlan = planAnswerPages(record, orientation);
    answerPages = chunk(numbered, answerPlan.perPage);
  }
  const total = problemPages.length + answerPages.length;
  let pageNo = 0;
  const html = [];

  for (const items of problemPages) {
    pageNo++;
    const blocks = items.map(({ p, no }) => {
      const answer = answerMode === "below" ? withCommas(p.answer) : " ";
      return `<div class="print-problem">`
        + `<div class="print-no">${no}.</div>`
        + p.terms.map((t) => `<div>${esc(withCommas(t))}</div>`).join("")
        + `<div class="print-line">${esc(answer)}</div></div>`;
    }).join("");
    const grid = `<div class="print-grid" style="grid-template-columns:repeat(${plan.columns},${plan.columnMm.toFixed(1)}mm);`
      + `column-gap:${PRINT.gapXmm}mm;row-gap:${PRINT.gapYmm}mm;font-size:${plan.fontPt}pt;line-height:${plan.lineMm.toFixed(2)}mm">${blocks}</div>`;
    html.push(pageHtml(plan.paperW, plan.paperH, title, condition, `${pageNo} / ${total}`, grid));
  }

  for (const items of answerPages) {
    pageNo++;
    //縦に並べて、下まで行ったら右の列へ
    const cells = items.map(({ p, no }) => `<div class="print-answer"><span class="print-no">${no}.</span><span>${esc(withCommas(p.answer))}</span></div>`).join("");
    const grid = `<div class="print-answers" style="grid-template-columns:repeat(${answerPlan.columns},${answerPlan.columnMm.toFixed(1)}mm);`
      + `grid-template-rows:repeat(${Math.min(answerPlan.rows, items.length)},${answerPlan.lineMm.toFixed(2)}mm);grid-auto-flow:column;column-gap:10mm;`
      + `font-size:${answerPlan.fontPt}pt;line-height:${answerPlan.lineMm.toFixed(2)}mm">${cells}</div>`;
    html.push(pageHtml(plan.paperW, plan.paperH, `${title}(解答)`, condition, `${pageNo} / ${total}`, grid));
  }
  return { html: html.join(""), fontPt: plan.fontPt, pages: total };
}

//PDF出力の設定ダイアログを開く
function openPdfDialog(record) {
  if (!record) {
    setStatus("出力する問題がありません。先に問題を作成するか、作問記録から記録を開いてください", "error");
    return;
  }
  pdfRecord = record;
  $("pdfTarget").textContent = `${record.display_name || "問題"}(${describeRowsForPrint(record.rows)})`;
  document.querySelector(`input[name="pdfAnswer"][value="${settings.pdf_answer_mode}"]`).checked = true;
  document.querySelector(`input[name="pdfOrientation"][value="${settings.pdf_orientation}"]`).checked = true;
  const dialog = $("pdfDialog");
  dialog.returnValue = "";
  dialog.showModal();
}

async function onPdfDialogClosed() {
  if ($("pdfDialog").returnValue !== "ok" || !pdfRecord) return;
  const answerMode = document.querySelector('input[name="pdfAnswer"]:checked').value;
  const orientation = document.querySelector('input[name="pdfOrientation"]:checked').value;
  //選んだ内容は次回の既定にする
  if (answerMode !== settings.pdf_answer_mode) await saveSetting("pdf_answer_mode", answerMode);
  if (orientation !== settings.pdf_orientation) await saveSetting("pdf_orientation", orientation);
  printRecord(pdfRecord, answerMode, orientation);
}

function printRecord(record, answerMode, orientation) {
  const built = buildPrintPages(record, answerMode, orientation);
  $("printArea").innerHTML = built.html;
  $("printPageStyle").textContent = `@page { size: A4 ${orientation}; margin: 0; }`;
  //PDFの既定のファイル名は、ページタイトルから付けられる
  savedTitle = document.title;
  document.title = (record.display_name || "ygen_problems").replace(/[\\/:*?"<>|]/g, "_");
  const shrunk = built.fontPt < PRINT.fontPt ? `(口数が多いため、文字を${built.fontPt}ptに縮めました)` : "";
  setStatus(`印刷画面を開きました(${built.pages}ページ)。送信先で「PDFに保存」を選んでください${shrunk}`, "info", 10000);
  //印刷画面が開くまでに、組み立てたページを描かせる
  setTimeout(() => window.print(), 50);
}

function cleanupPrint() {
  $("printArea").innerHTML = "";
  if (savedTitle !== null) { document.title = savedTitle; savedTitle = null; }
}

async function exportSelectedRecordPdf() {
  const entry = requireSelected("PDFに出力する記録を選んでください");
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
  $("btnPrintCreated").addEventListener("click", printLastCreated);
  $("btnResultPdf").addEventListener("click", () => openPdfDialog(currentRecord));
  $("btnRecPdf").addEventListener("click", exportSelectedRecordPdf);
  $("pdfDialog").addEventListener("close", onPdfDialogClosed);
  window.addEventListener("afterprint", cleanupPrint);
}


/* ============================================================
   起動
   ============================================================ */

function bindEvents() {
  for (const button of document.querySelectorAll("button[data-panel]")) {
    button.addEventListener("click", () => showPanel(button.dataset.panel));
  }
  //ホームの大きなボタン
  for (const button of document.querySelectorAll("[data-goto]")) {
    button.addEventListener("click", () => {
      showPanel(button.dataset.goto);
      if (button.dataset.goto === "main") focusFirstField();
    });
  }
  $("btnUndo").addEventListener("click", runUndo);
  bindInputErrorClear();
  bindGeneration();
  $("btnResultToRecords").addEventListener("click", () => showPanel("records"));

  $("problems").addEventListener("change", (e) => { if (e.target.matches(".memo-input")) saveMemo(e.target); });

  $("setFontSize").addEventListener("change", (e) => {
    const value = clampSetting("font_size", e.target.value);
    e.target.value = value === null ? settings.font_size : value;
    if (value !== null) saveSetting("font_size", value);
    drawFontSamples();
  });
  $("setBlindOnOpen").addEventListener("change", (e) => saveSetting("blind_on_open", e.target.checked));
  bindFontSamples();
  bindBlind();
  $("setShowIndex").addEventListener("change", (e) => saveSetting("show_index", e.target.checked));
  $("setShowDuration").addEventListener("change", (e) => saveSetting("show_duration", e.target.checked));
  $("setShowDigits").addEventListener("change", (e) => saveSetting("show_digit_distribution", e.target.checked));
  $("setShowMemo").addEventListener("change", (e) => saveSetting("show_memo", e.target.checked));

  bindSpeechSettings();
  bindPdfExport();
  bindStopwatch();
  bindGenerationOptions();

  bindRecordList();
  $("recSearch").addEventListener("input", refreshRecords);
  $("btnRecSearchClear").addEventListener("click", () => { $("recSearch").value = ""; refreshRecords(); });
  $("btnRecOpen").addEventListener("click", openSelectedRecord);
  $("btnRecRefresh").addEventListener("click", refreshRecords);
  $("btnRecDelete").addEventListener("click", deleteSelectedRecord);
  $("btnRecTags").addEventListener("click", setSelectedTags);
  $("recTags").addEventListener("keydown", (e) => { if (e.key === "Enter") setSelectedTags(); });
  $("btnRecRename").addEventListener("click", renameSelectedRecord);
  $("recRename").addEventListener("keydown", (e) => { if (e.key === "Enter") renameSelectedRecord(); });

  bindExport();
}

async function start() {
  bindEvents();
  showPanel("home");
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
    if (DATA_CHANGING_FUNCTIONS.has(fn)) refreshExportStatus();
    return result;
  };
  await refreshExportStatus();
  await loadSettings();
  showGenerationSummary();
  await loadSpeechState();
  if (speechSupported) loadVoices();   //保存した声を一覧で選び直す
  $("persistWarning").hidden = engineInfo.persistent;
  $("specEngine").textContent = `動作環境: Pyodide ${engineInfo.pyodide}(Python ${engineInfo.python})・${engineInfo.mode}で動作・起動 ${engineInfo.totalSeconds.toFixed(1)}秒`
    + (engineInfo.persistent ? "" : "・記録はページを閉じると消えます");
  $("btnCreate").disabled = false;
  $("splashBar").style.width = "100%";
  $("splash").classList.add("done");
  if (!engineInfo.persistent) setStatus("このブラウザでは記録を保存できません。左下の「未書き出し」から書き出してください", "error");
}

start();
}
