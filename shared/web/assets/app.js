"use strict";

const $ = (id) => document.getElementById(id);
let csrf = null;
let currentJob = null;
let polling = null;
let generation = 0;
let busy = false;
let serviceReady = false;
let pendingRequest = null;
let reconnecting = null;
let currentSession = null;
let serviceHealthVersion = 0;
const reasoningLabels = { none: "不推理", low: "低", medium: "中", high: "高" };
const reasoningPreferenceKey = "xbb-reasoning-effort-v2";
let reasoningEfforts = [];
let reasoningEffort = null;

function updateReasoningControl() {
  const slider = $("reasoning-strength");
  const index = reasoningEfforts.indexOf(reasoningEffort);
  $("reasoning-control").hidden = index < 0;
  if (index < 0) return;
  slider.max = String(reasoningEfforts.length - 1);
  slider.value = String(index);
  slider.disabled = busy;
  slider.dataset.level = String(index);
  slider.setAttribute("aria-valuetext", reasoningLabels[reasoningEffort]);
  $("reasoning-value").textContent = reasoningLabels[reasoningEffort];
}

function configureReasoning(session) {
  reasoningEfforts = (session.reasoning?.efforts || []).filter((effort) => Object.hasOwn(reasoningLabels, effort));
  let saved = reasoningEffort;
  try { saved = localStorage.getItem(reasoningPreferenceKey) || saved; } catch { /* Preferences are optional. */ }
  reasoningEffort = reasoningEfforts.includes(saved) ? saved : session.reasoning?.default || "medium";
  updateReasoningControl();
}

function applyServiceAvailability(health) {
  serviceHealthVersion += 1;
  if (currentSession) { currentSession.accepting = health.accepting !== false; currentSession.ready = health.ready; }
  connection(health.ready && health.accepting !== false);
  notice(health.accepting === false ? "管理员已暂停接收新分析，恢复接收后可继续提问。" : health.ready ? "" : "分析服务正在连接，连接完成后即可提问。");
}

function createRequestId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // LAN HTTP pages do not expose randomUUID, but getRandomValues is available.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
// 局域网 HTTP 入口不是安全上下文，navigator.clipboard 不存在；必须保留可用的本地复制路径。
async function copyPlainText(text) {
  const value = String(text ?? "");
  if (!value) return false;
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(value); return true; } catch { /* 继续尝试本地回退 */ }
  }
  const area = document.createElement("textarea");
  area.value = value;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.top = "-1000px";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  area.setSelectionRange(0, area.value.length);
  let copied = false;
  try { copied = document.execCommand("copy"); } catch { copied = false; }
  area.remove();
  return copied;
}
function flashLabel(button, text, restore) {
  button.textContent = text;
  button.disabled = true;
  setTimeout(() => { button.textContent = restore; button.disabled = false; }, 2000);
}
function notice(text = "") { $("notice").textContent = text; $("notice").hidden = !text; }
function connection(ready) {
  serviceReady = ready;
  updateComposer();
}
function updateComposer() {
  $("send").hidden = busy;
  $("stop").hidden = !busy;
  $("stop").disabled = !currentJob;
  $("send").disabled = !serviceReady || !$("question").value.trim();
  $("question").readOnly = busy;
  updateReasoningControl();
}
function clearChat() {
  generation += 1; clearTimeout(polling); currentJob = null; busy = false; pendingRequest = null;
  $("messages").replaceChildren(); $("welcome").hidden = false; notice(); updateComposer();
}
async function connectWorkspace(message = "") {
  if (reconnecting) return reconnecting;
  reconnecting = (async () => {
    try { await openWorkspace(await api("/api/session")); if (message) notice(message); }
    catch (error) { connection(false); notice(error.message); }
    finally { reconnecting = null; }
  })();
  return reconnecting;
}
async function api(url, body) {
  let response;
  try {
    response = await fetch(url, { method: body === undefined ? "GET" : "POST", credentials: "same-origin", cache: "no-store",
      headers: body === undefined ? {} : { "Content-Type": "application/json", ...(csrf ? { "X-CSRF-Token": csrf } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000) });
  } catch { throw new Error("连接暂时中断，请检查网络后重试。"); }
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401 && url !== "/api/session" && url !== "/api/admin/login") {
      csrf = null; clearChat(); connection(false);
      $("chart-dialog").close(); $("chart-large").removeAttribute("src");
      void connectWorkspace("已建立新的对话，可以继续提问。");
    }
    throw Object.assign(new Error(data.error || "请求未完成，请重试。"), { status: response.status });
  }
  return data;
}
function inlineText(node, value) {
  // Text nodes only: model HTML, links and image markup are never executed.
  const parts = value.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g);
  for (const part of parts) {
    if (part.startsWith("**") && part.endsWith("**")) node.append(element("strong", "", part.slice(2, -2)));
    else if (part.startsWith("`") && part.endsWith("`")) node.append(element("code", "", part.slice(1, -1)));
    else node.append(document.createTextNode(part));
  }
}
function renderAnswer(root, text) {
  root.replaceChildren();
  const lines = text.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i += 1; continue; }
    if (/^```/.test(line)) {
      const code = [];
      for (i += 1; i < lines.length && !/^```/.test(lines[i]); i += 1) code.push(lines[i]);
      root.append(element("pre", "", code.join("\n"))); i += 1; continue;
    }
    if (line.includes("|") && i + 1 < lines.length && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1])) {
      const cells = (row) => row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
      const table = element("table");
      const head = element("tr");
      for (const cell of cells(line)) { const th = element("th"); inlineText(th, cell); head.append(th); }
      const thead = element("thead"); thead.append(head); table.append(thead);
      const tbody = element("tbody"); i += 2;
      for (; i < lines.length && lines[i].includes("|") && lines[i].trim(); i += 1) {
        const row = element("tr"); for (const cell of cells(lines[i])) { const td = element("td"); inlineText(td, cell); row.append(td); } tbody.append(row);
      }
      table.append(tbody); const wrap = element("div", "table-scroll"); wrap.append(table); root.append(wrap); continue;
    }
    const heading = /^#{1,6}\s+(.+)/.exec(line);
    if (heading) { const h = element("h3"); inlineText(h, heading[1]); root.append(h); i += 1; continue; }
    if (/^\s*(?:[-*] |\d+[.)] )/.test(line)) {
      const list = element(/^\s*\d/.test(line) ? "ol" : "ul");
      for (; i < lines.length && /^\s*(?:[-*] |\d+[.)] )/.test(lines[i]); i += 1) {
        const item = element("li"); inlineText(item, lines[i].replace(/^\s*(?:[-*] |\d+[.)] )/, "")); list.append(item);
      }
      root.append(list); continue;
    }
    const paragraph = element("p"); inlineText(paragraph, line); root.append(paragraph); i += 1;
  }
}
function scrollDown() { $("chat-scroll").scrollTop = $("chat-scroll").scrollHeight; }
function questionBubble(text) {
  $("welcome").hidden = true;
  const row = element("div", "message message-user"); row.append(element("div", "user-bubble", text)); $("messages").append(row);
}
function answerBubble() {
  const row = element("article", "message message-assistant");
  const head = element("div", "answer-head"); head.append(element("span", "answer-avatar", "✳"), element("span", "", "经营分析助手"));
  const elapsed = element("span", "elapsed"); head.append(elapsed);
  const body = element("div", "answer-body");
  const progress = element("div", "progress"); progress.append(element("span", "spinner")); const label = element("span", "", "正在接收问题"); progress.append(label);
  row.append(head, body, progress); $("messages").append(row); scrollDown();
  return { row, body, progress, label, elapsed, rendered: null, finished: false };
}
function displayJob(job, bubble) {
  const nearBottom = $("chat-scroll").scrollHeight - $("chat-scroll").scrollTop - $("chat-scroll").clientHeight < 150;
  bubble.elapsed.textContent = job.elapsedSeconds < 60 ? `${job.elapsedSeconds} 秒` : `${Math.floor(job.elapsedSeconds / 60)} 分 ${job.elapsedSeconds % 60} 秒`;
  bubble.label.textContent = job.progress;
  if (job.answer && bubble.rendered !== job.answer) { renderAnswer(bubble.body, job.answer); bubble.rendered = job.answer; }
  if (job.status !== "running" && !bubble.finished) {
    bubble.finished = true; bubble.progress.remove();
    if (job.error) { bubble.body.replaceChildren(element("p", "answer-error", job.error)); }
    if (job.chartUrl) {
      const button = element("button", "chart-button"); button.type = "button"; button.setAttribute("aria-label", "查看经营图大图");
      const img = element("img"); img.alt = "本次经营分析图"; img.src = job.chartUrl; img.loading = "lazy";
      img.addEventListener("error", () => { button.replaceChildren(element("span", "chart-caption", "图片已过期，请重新提问生成。")); button.disabled = true; });
      button.append(img); button.addEventListener("click", () => { $("chart-large").src = job.chartUrl; $("chart-dialog").showModal(); });
      bubble.row.append(button, element("div", "chart-caption", "点击图片放大查看完整经营图"));
    }
    const actions = element("div", "answer-actions");
    if (job.answer) {
      const copy = element("button", "", "复制文字"); copy.type = "button";
      copy.addEventListener("click", async () => {
        if (copy.disabled) return;
        flashLabel(copy, await copyPlainText(job.answer) ? "已复制" : "复制失败", "复制文字");
      });
      actions.append(copy);
    }
    if (job.chartUrl) { const link = element("a", "", "下载经营图"); link.href = job.chartUrl; link.download = "经营分析.png"; actions.append(link); }
    if (job.status === "error") { const retry = element("button", "", "重新提问"); retry.type = "button"; retry.addEventListener("click", () => { $("question").value = job.question; updateComposer(); $("question").focus(); }); actions.append(retry); }
    bubble.row.append(actions);
  }
  if (nearBottom) scrollDown();
}
async function pollJob(id, bubble, turn) {
  if (turn !== generation || !csrf) return;
  try {
    const job = await api(`/api/jobs/${id}`);
    if (turn !== generation) return;
    connection(true); notice(); displayJob(job, bubble);
    if (job.status !== "running") { busy = false; currentJob = null; updateComposer(); $("question").focus(); return; }
  } catch (error) {
    if (turn !== generation || !csrf) return;
    if (error.status === 404) {
      displayJob({ status: "error", elapsedSeconds: 0, error: "这次分析已过期，请重新提问。", question: "" }, bubble);
      busy = false; currentJob = null; updateComposer(); return;
    }
    notice("连接暂时中断，正在自动重连；分析仍会继续。"); connection(false);
  }
  polling = setTimeout(() => void pollJob(id, bubble, turn), 1500);
}
async function openWorkspace(session) {
  serviceHealthVersion += 1;
  currentSession = session;
  configureReasoning(session);
  csrf = session.csrf; connection(session.ready && session.accepting !== false); clearChat();
  window.dispatchEvent(new CustomEvent("xbb-session", { detail: session }));
  if (session.lastJob) {
    try {
      const job = await api(`/api/jobs/${session.lastJob}`);
      questionBubble(job.question); const bubble = answerBubble(); displayJob(job, bubble);
      if (job.status === "running") {
        if (reasoningEfforts.includes(job.reasoningEffort)) reasoningEffort = job.reasoningEffort;
        busy = true; currentJob = job.id; updateComposer(); void pollJob(job.id, bubble, generation);
      }
    } catch (error) { if (error.status !== 404) notice(error.message); }
  }
  if (session.disabled) notice("当前体验空间已停用，请联系管理员。");
  else if (session.accepting === false) notice("管理员已暂停接收新分析，已开始的任务会继续完成。恢复接收后可继续提问。");
  else if (!session.ready) notice("分析服务正在连接，连接完成后即可提问。");
  $("question").focus();
}

$("chat-form").addEventListener("submit", async (event) => {
  event.preventDefault(); const question = $("question").value.trim();
  if (!question || busy || !serviceReady) return;
  const turn = generation; busy = true; updateComposer(); notice();
  try {
    const selectedEffort = reasoningEfforts.length ? reasoningEffort : undefined;
    if (!pendingRequest || pendingRequest.question !== question || pendingRequest.reasoningEffort !== selectedEffort) {
      pendingRequest = { question, requestId: createRequestId(), ...(selectedEffort === undefined ? {} : { reasoningEffort: selectedEffort }) };
    }
    const job = await api("/api/messages", pendingRequest);
    if (turn !== generation) return;
    pendingRequest = null; $("question").value = "";
    questionBubble(question); const bubble = answerBubble(); currentJob = job.id; updateComposer();
    void pollJob(job.id, bubble, turn);
  } catch (error) { if (turn === generation) {
    busy = false; updateComposer(); notice(error.message);
    if (error.status === 409) {
      try { await openWorkspace(await api("/api/session")); } catch {}
    }
  } }
});
$("question").addEventListener("input", updateComposer);
$("reasoning-strength").addEventListener("input", (event) => {
  if (busy) return;
  const selected = reasoningEfforts[Number(event.target.value)];
  if (!selected) return;
  reasoningEffort = selected;
  try { localStorage.setItem(reasoningPreferenceKey, selected); } catch { /* Keep the selection for this page. */ }
  updateReasoningControl();
});
$("question").addEventListener("keydown", (event) => { if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); $("chat-form").requestSubmit(); } });
for (const button of document.querySelectorAll("[data-question]")) button.addEventListener("click", () => { if (busy) return; $("question").value = button.dataset.question; updateComposer(); $("question").focus(); });
$("stop").addEventListener("click", async () => { if (!currentJob) return; $("stop").disabled = true; try { await api(`/api/jobs/${currentJob}/cancel`, {}); } catch (error) { notice(error.message); $("stop").disabled = false; } });
$("logout").addEventListener("click", async () => {
  try {
    await api("/api/logout", {}); csrf = null; clearChat(); connection(false);
    $("chart-dialog").close(); $("chart-large").removeAttribute("src");
    await connectWorkspace();
  } catch (error) { notice(error.message); }
});
$("close-chart").addEventListener("click", () => $("chart-dialog").close());
$("chart-dialog").addEventListener("close", () => $("chart-large").removeAttribute("src"));
document.addEventListener("visibilitychange", () => { if (!document.hidden && csrf && !busy) void checkHealth(); });
async function checkHealth() {
  if (busy) return;
  if (currentSession?.disabled) { await connectWorkspace(); return; }
  if (!csrf) { await connectWorkspace(); return; }
  const expected = serviceHealthVersion;
  try { const health = await api("/api/health"); if (expected === serviceHealthVersion) applyServiceAvailability(health); }
  catch { if (expected === serviceHealthVersion) { connection(false); notice("体验服务暂时无法连接，请稍后再试。"); } }
}
setInterval(() => void checkHealth(), 15000);
void connectWorkspace();
