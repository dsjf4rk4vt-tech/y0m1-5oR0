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

//入力の上限(Tkinter版のD_subwin()と同じ)
const LIMITS = { digits: 20, unit: 60, num: 100 };

//条件を満たせなかった問題の知らせを、ダイアログに何件まで並べるか(Tkinter版と同じ)
const MAX_RELAXED_NOTES_SHOWN = 10;

//Workerがこの秒数のあいだ準備完了にならなければ、画面内での起動に切り替える
const WORKER_TIMEOUT_SECONDS = 90;


/* ============================================================
   Pythonとの連絡(Worker優先、だめなら画面内で動かす)
   ============================================================ */

let callPy = null;        //(fn, ...args) => Promise
let engineInfo = null;

function setSplashProgress(text) { $("splashProgress").textContent = text; }

function startWorker() {
  return new Promise((resolve, reject) => {
    let worker;
    try { worker = new Worker("worker.js"); } catch (e) { reject(e); return; }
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
  await loadScript("py-boot.js");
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
   ステータスバー・ダイアログ
   ============================================================ */

const STATUS_DEFAULT = "準備完了";
let statusTimer = null;

//kind: "info" / "success" / "error"。clearAfter(ミリ秒)後に既定の表示へ戻す(nullなら戻さない)
function setStatus(message, kind = "info", clearAfter = 4000) {
  const el = $("status");
  el.textContent = message;
  el.className = "status " + (kind === "info" ? "" : kind);
  clearTimeout(statusTimer);
  if (clearAfter !== null) {
    statusTimer = setTimeout(() => { el.textContent = STATUS_DEFAULT; el.className = "status"; }, clearAfter);
  }
}

//お知らせ(OKのみ)か、確認(OK/キャンセル)のダイアログを出す。確認ならOKでtrueを返す
function showDialog(title, body, { confirm = false, okLabel = "OK" } = {}) {
  const dialog = $("dialog");
  $("dialogTitle").textContent = title;
  $("dialogBody").textContent = body;
  $("dialogOk").textContent = okLabel;
  $("dialogCancel").hidden = !confirm;
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "ok"), { once: true });
  });
}

const errorText = (e) => (e && e.message ? e.message : String(e));


/* ============================================================
   パネルの切り替え
   ============================================================ */

function showPanel(name) {
  for (const panel of document.querySelectorAll(".panel")) panel.classList.toggle("active", panel.id === "panel-" + name);
  for (const nav of document.querySelectorAll(".nav[data-panel]")) nav.classList.toggle("active", nav.dataset.panel === name);
  if (name === "records" && callPy) refreshRecords();
}


/* ============================================================
   設定(詳細設定パネル)
   ============================================================ */
//Tkinter版のsettings.jsonと同じ名前の項目で保存する

const settings = { font_size: 14, show_index: false, show_digit_distribution: true, show_memo: true };

function applySettingsToForm() {
  $("setFontSize").value = settings.font_size;
  $("setShowIndex").checked = settings.show_index;
  $("setShowDigits").checked = settings.show_digit_distribution;
  $("setShowMemo").checked = settings.show_memo;
}

async function loadSettings() {
  try {
    const saved = JSON.parse(await callPy("get_settings"));
    if (Number.isInteger(saved.font_size)) settings.font_size = Math.min(40, Math.max(8, saved.font_size));
    for (const key of ["show_index", "show_digit_distribution", "show_memo"]) {
      if (typeof saved[key] === "boolean") settings[key] = saved[key];
    }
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
}


/* ============================================================
   作問設定パネル
   ============================================================ */

const inputs = ["inDgt1", "inDgt2", "inUnit", "inNum"].map($);

function selectedSub() {
  return Number(document.querySelector('input[name="sub"]:checked').value);
}

//入力を読み、Tkinter版と同じ順でチェックする。問題があればnull(エラーは表示済み)
async function readConfig() {
  const values = inputs.map((el) => el.value.trim());
  const fail = async (message) => {
    setStatus(message, "error");
    await showDialog("入力エラー", message);
    return null;
  };
  if (values.some((v) => v === "")) return fail("未入力の項目があります");
  if (!values.every((v) => /^\d+$/.test(v))) return fail("数字を入力してください");
  const [dgt1, dgt2, unit, num] = values.map(Number);
  const sub = selectedSub();
  if (num <= 0 || dgt1 <= 0 || dgt2 <= 0) return fail("0以下の数字が入力されています");
  if (unit <= 1) return fail("口数は2以上にしてください");
  if (unit === 2 && sub !== 1) return fail("口数が2のときは加減算・マイナス算を生成できません(口数を3以上にしてください)");
  if (dgt1 > LIMITS.digits || dgt2 > LIMITS.digits) return fail(`桁数は${LIMITS.digits}以下にしてください`);
  if (unit > LIMITS.unit) return fail(`口数は${LIMITS.unit}以下にしてください`);
  if (num > LIMITS.num) return fail(`問題数は${LIMITS.num}以下にしてください`);
  return { MAX: Math.max(dgt1, dgt2), MIN: Math.min(dgt1, dgt2), UNIT: unit, NUM: num, SUB: sub };
}

async function createProblems() {
  if (!callPy || $("btnCreate").disabled) return;
  const config = await readConfig();
  if (!config) return;

  $("btnCreate").disabled = true;
  setStatus("問題を生成しています…", "info", null);
  $("resultTitle").textContent = "生成中…";
  $("resultInfo").textContent = describeConfig(config);
  $("problems").className = "problems placeholder";
  $("problems").textContent = "問題を作っています…";
  $("navResult").disabled = false;
  showPanel("result");

  try {
    const result = JSON.parse(await callPy("generate_and_save", JSON.stringify(config)));
    if (result.error) {
      showPanel("main");
      setStatus("問題の生成に失敗しました", "error");
      await showDialog("生成エラー", result.error);
      return;
    }
    currentRecord = result;
    renderResult(result);

    let message = `${config.NUM}問を生成し、記録に保存しました`;
    let kind = "success";
    if (result.notes.length) {
      message += `(条件を満たせなかった問題: ${result.notes.length}問)`;
      kind = "error";
    } else if (result.warnings.length) {
      message += `(注意: ${result.warnings[0]})`;
    }
    setStatus(message, kind, 8000);
    if (result.notes.length) showRelaxedNotes(result.notes);
  } catch (e) {
    showPanel("main");
    setStatus("問題の生成に失敗しました", "error");
    await showDialog("生成エラー", errorText(e));
  } finally {
    $("btnCreate").disabled = false;
  }
}

function showRelaxedNotes(notes) {
  const shown = notes.slice(0, MAX_RELAXED_NOTES_SHOWN);
  let body = shown.join("\n");
  if (notes.length > shown.length) body += `\n…ほか${notes.length - shown.length}問`;
  showDialog("条件を満たせなかった問題があります", body);
}

function clearInputs() {
  for (const el of inputs) el.value = "";
  inputs[0].focus();
  setStatus("入力欄をクリアしました");
}

//Enterで次の欄へ(最後の欄では作成)。左右・上下キーは、カーソルが欄の端にあるときだけ隣の欄へ
function bindInputNavigation() {
  inputs.forEach((el, i) => {
    el.addEventListener("keydown", (e) => {
      const atEnd = el.selectionStart === el.value.length && el.selectionEnd === el.value.length;
      const atStart = el.selectionStart === 0 && el.selectionEnd === 0;
      if (e.key === "Enter") {
        e.preventDefault();
        if (i < inputs.length - 1) inputs[i + 1].focus(); else createProblems();
      } else if ((e.key === "ArrowRight" || e.key === "ArrowDown") && atEnd && i < inputs.length - 1) {
        e.preventDefault();
        inputs[i + 1].focus();
      } else if ((e.key === "ArrowLeft" || e.key === "ArrowUp") && atStart && i > 0) {
        e.preventDefault();
        inputs[i - 1].focus();
      }
    });
  });
}


/* ============================================================
   生成結果の表示
   ============================================================ */

let currentRecord = null;   //いま表示している記録(web_bridge._record_view()の形)

function describeConfig(config) {
  return `${config.MIN}桁 ${config.MAX}桁 ${config.UNIT}口 ${SUB_LABELS[String(config.SUB)] || "?"} ${config.NUM}問`;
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

function renderResult(record) {
  $("resultTitle").textContent = record.display_name || "生成結果";
  $("resultInfo").textContent = describeConfig(record.config);
  const digitMax = Math.max(record.config.MAX || 0, record.config.MIN || 0);
  const box = $("problems");
  box.className = "problems";
  box.innerHTML = record.problems.map((p, i) => `
    <article class="problem">
      <pre class="problem-text" style="font-size:${settings.font_size}pt">${esc(formatProblem(p, i + 1, digitMax))}</pre>
      ${p.relaxed.length ? `<div class="problem-note">妥協: ${p.relaxed.map(esc).join("、")}</div>` : ""}
      ${settings.show_digit_distribution ? `<div class="problem-digits">${esc(p.digits)}</div>` : ""}
      ${settings.show_memo ? `<input class="memo-input" data-index="${i}" placeholder="メモ" value="${esc(p.memo)}">` : ""}
    </article>`).join("");
}

async function saveMemo(input) {
  if (!currentRecord) return;
  const index = Number(input.dataset.index);
  const problem = currentRecord.problems[index];
  if (!problem || problem.memo === input.value) return;
  try {
    await callPy("update_memo", currentRecord.record_id, index, input.value);
    problem.memo = input.value;
    setStatus(`${index + 1}問目のメモを保存しました`, "success");
  } catch (e) {
    setStatus("メモの保存に失敗しました: " + errorText(e), "error");
  }
}


/* ============================================================
   問題記録パネル
   ============================================================ */

let recordEntries = [];
let selectedRecordId = null;

async function refreshRecords() {
  try {
    const text = $("recSearch").value.trim();
    const result = JSON.parse(await callPy("list_records", JSON.stringify({ text })));
    recordEntries = result.entries;
    if (!recordEntries.some((e) => e.record_id === selectedRecordId)) selectedRecordId = null;
    renderRecordList();
    $("recFilterInfo").textContent = text ? `${recordEntries.length}件ヒットしました(全${result.total}件)` : `全${result.total}件`;
    $("recAllTags").textContent = "使われているタグ: " + (result.all_tags.length ? result.all_tags.join("、") : "(なし)");
  } catch (e) {
    setStatus("一覧の読み込みに失敗しました: " + errorText(e), "error");
  }
}

function renderRecordList() {
  const list = $("recList");
  if (!recordEntries.length) {
    list.innerHTML = `<div class="record-empty">記録はまだありません。</div>`;
    return;
  }
  list.innerHTML = recordEntries.map((e) => `
    <div class="record-row ${e.record_id === selectedRecordId ? "selected" : ""}" role="option" aria-selected="${e.record_id === selectedRecordId}" data-id="${esc(e.record_id)}">
      <span class="record-name">${esc(e.display_name)}</span>
      <span class="record-summary">${esc(e.summary)}</span>
      ${e.tags.length ? `<span class="record-tags">[${e.tags.map(esc).join(", ")}]</span>` : ""}
    </div>`).join("");
}

function selectRecord(recordId) {
  selectedRecordId = recordId;
  //一覧を作り直さず、選択の表示だけを切り替える(ダブルクリックの途中で行が入れ替わらないように)
  for (const row of $("recList").querySelectorAll(".record-row")) {
    const selected = row.dataset.id === recordId;
    row.classList.toggle("selected", selected);
    row.setAttribute("aria-selected", String(selected));
  }
  const entry = recordEntries.find((e) => e.record_id === recordId);
  $("recTags").value = entry ? entry.tags.join("、") : "";
  const row = $("recList").querySelector(".record-row.selected");
  if (row) row.scrollIntoView({ block: "nearest" });
}

async function requireSelected(message) {
  const entry = recordEntries.find((e) => e.record_id === selectedRecordId);
  if (!entry) {
    setStatus(message, "error");
    await showDialog("選択エラー", message);
  }
  return entry || null;
}

async function openSelectedRecord() {
  const entry = await requireSelected("開く記録を選んでください");
  if (!entry) return;
  try {
    currentRecord = JSON.parse(await callPy("load_record", entry.record_id));
    renderResult(currentRecord);
    $("navResult").disabled = false;
    showPanel("result");
    setStatus(`「${entry.display_name}」を開きました`, "success");
  } catch (e) {
    setStatus("記録の読み込みに失敗しました", "error");
    await showDialog("読み込みエラー", "記録の読み込みに失敗しました\n" + errorText(e));
  }
}

async function deleteSelectedRecord() {
  const entry = await requireSelected("削除する記録を選んでください");
  if (!entry) return;
  const ok = await showDialog("確認", `「${entry.display_name}」を削除しますか?\n削除した記録は元に戻せません(書き出したファイルがあれば、読み込みで戻せます)。`, { confirm: true, okLabel: "削除する" });
  if (!ok) return;
  try {
    await callPy("delete_record", entry.record_id);
    if (currentRecord && currentRecord.record_id === entry.record_id) {
      currentRecord = null;
      $("navResult").disabled = true;
    }
    selectedRecordId = null;
    await refreshRecords();
    setStatus(`「${entry.display_name}」を削除しました`, "info");
  } catch (e) {
    setStatus("削除に失敗しました: " + errorText(e), "error");
  }
}

async function setSelectedTags() {
  const entry = await requireSelected("タグを付ける記録を選んでください");
  if (!entry) return;
  try {
    const tags = JSON.parse(await callPy("set_record_tags", entry.record_id, $("recTags").value));
    await refreshRecords();
    setStatus(tags.length ? "タグを設定しました" : "タグを外しました", "success");
  } catch (e) {
    setStatus("タグの保存に失敗しました: " + errorText(e), "error");
  }
}

async function renameSelectedRecord() {
  const entry = await requireSelected("名前を変更する記録を選んでください");
  if (!entry) return;
  const newName = $("recRename").value.trim();
  if (!newName) {
    setStatus("新しい名前を入力してください", "error");
    await showDialog("入力エラー", "新しい名前を入力してください");
    return;
  }
  try {
    await callPy("rename_record", entry.record_id, newName);
    $("recRename").value = "";
    if (currentRecord && currentRecord.record_id === entry.record_id) {
      currentRecord.display_name = newName;
      $("resultTitle").textContent = newName;
    }
    await refreshRecords();
    setStatus(`記録の名前を「${newName}」に変更しました`, "success");
  } catch (e) {
    setStatus("名前の変更に失敗しました: " + errorText(e), "error");
  }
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
    const index = recordEntries.findIndex((r) => r.record_id === selectedRecordId);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = index < 0 ? 0 : Math.min(recordEntries.length - 1, Math.max(0, index + (e.key === "ArrowDown" ? 1 : -1)));
      selectRecord(recordEntries[next].record_id);
    } else if (e.key === "Enter" && index >= 0) {
      e.preventDefault();
      openSelectedRecord();
    }
  });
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

async function exportBackup() {
  try {
    const text = await callPy("export_backup");
    const blob = new Blob([text], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `ygen_backup_${localStamp()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatus(`記録を書き出しました(${a.download})`, "success", 8000);
  } catch (e) {
    setStatus("書き出しに失敗しました: " + errorText(e), "error");
  }
}

async function importFiles(fileList) {
  const files = [];
  for (const file of fileList) files.push({ name: file.name, text: await file.text() });
  if (!files.length) return;
  setStatus("記録を読み込んでいます…", "info", null);
  try {
    const result = JSON.parse(await callPy("import_files", JSON.stringify(files)));
    await refreshRecords();
    let body = `${result.added}件の記録を取り込みました。`;
    if (result.skipped) body += `\nすでにある記録${result.skipped}件は取り込みませんでした。`;
    if (result.errors.length) body += `\n\n読み込めなかったもの:\n` + result.errors.join("\n");
    setStatus(`${result.added}件の記録を取り込みました`, result.errors.length ? "error" : "success", 8000);
    await showDialog("読み込みの結果", body);
  } catch (e) {
    setStatus("読み込みに失敗しました: " + errorText(e), "error");
  }
}


/* ============================================================
   起動
   ============================================================ */

function bindEvents() {
  for (const nav of document.querySelectorAll(".nav[data-panel]")) {
    nav.addEventListener("click", () => showPanel(nav.dataset.panel));
  }
  bindInputNavigation();
  $("btnCreate").addEventListener("click", createProblems);
  $("btnClear").addEventListener("click", clearInputs);
  $("btnResultToRecords").addEventListener("click", () => showPanel("records"));

  $("problems").addEventListener("change", (e) => { if (e.target.matches(".memo-input")) saveMemo(e.target); });

  $("setFontSize").addEventListener("change", (e) => {
    const value = Math.min(40, Math.max(8, Math.round(Number(e.target.value) || 14)));
    e.target.value = value;
    saveSetting("font_size", value);
  });
  $("setShowIndex").addEventListener("change", (e) => saveSetting("show_index", e.target.checked));
  $("setShowDigits").addEventListener("change", (e) => saveSetting("show_digit_distribution", e.target.checked));
  $("setShowMemo").addEventListener("change", (e) => saveSetting("show_memo", e.target.checked));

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

  $("btnBackupExport").addEventListener("click", exportBackup);
  $("btnBackupImport").addEventListener("click", () => $("fileImport").click());
  $("fileImport").addEventListener("change", async (e) => {
    await importFiles(e.target.files);
    e.target.value = "";
  });
}

async function start() {
  bindEvents();
  showPanel("main");
  try {
    engineInfo = await startEngine();
  } catch (e) {
    $("splash").classList.add("error");
    setSplashProgress(`Pythonを読み込めませんでした。\n${errorText(e)}\n\nページを再読み込みしても直らない場合は、ネットワークにつながっているか確かめてください。`);
    return;
  }
  await loadSettings();
  $("persistWarning").hidden = engineInfo.persistent;
  $("specEngine").textContent = `動作環境: Pyodide ${engineInfo.pyodide}(Python ${engineInfo.python})・${engineInfo.mode}で動作・起動 ${engineInfo.totalSeconds.toFixed(1)}秒`
    + (engineInfo.persistent ? "" : "・記録はページを閉じると消えます");
  $("btnCreate").disabled = false;
  $("splash").classList.add("done");
  inputs[0].focus();
  if (!engineInfo.persistent) setStatus("このブラウザでは記録を保存できません。問題記録パネルから書き出してください", "error", null);
}

start();
}
