"use strict";

let serviceState = null, serviceLoad = 0, serviceEpoch = 0;
const accountEscape = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
const isWebAdmin = () => currentSession?.role === "admin" && !currentSession.disabled;
const accountTime = (value) => value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "—";

function accountLogin() {
  if (isWebAdmin()) { void showServiceView("service"); return; }
  const dialog = $("account-dialog");
  dialog.innerHTML = `<header><h2 id="account-dialog-title">管理员登录</h2><button type="button" data-account-action="close" aria-label="关闭弹窗">×</button></header><form id="admin-login-form"><div class="account-modal-body"><p class="account-note">登录后可查看分析服务运行情况，暂停或恢复新任务接收。</p><label class="account-field">管理员账号<input id="admin-username" required maxlength="80" autocomplete="username"></label><label class="account-field">登录密码<input id="admin-password" type="password" required maxlength="128" autocomplete="current-password"></label><p id="account-modal-error" role="alert"></p></div><footer><button type="button" data-account-action="close">取消</button><button class="account-primary" type="submit">登录</button></footer></form>`;
  if (!dialog.open) dialog.showModal();
  $("admin-username").focus();
}
async function showServiceView(view, push = true) {
  const managing = view === "service" && isWebAdmin(), target = managing ? "service" : "chat";
  if (push && location.hash !== "#" + target) history.pushState(null, "", "#" + target);
  $("service-page").hidden = !managing; $("chat-scroll").hidden = managing;
  document.querySelector(".composer-area").hidden = managing;
  $("page-title").textContent = managing ? "分析服务管理" : "经营问答";
  $("service-nav").classList.toggle("selected", managing); $("chat-nav").classList.toggle("selected", !managing);
  document.title = `${managing ? "分析服务管理" : "经营分析助手"} · 销帮帮`;
  if (managing) await loadAnalysisService();
}
async function loadAnalysisService() {
  const loading = ++serviceLoad, epoch = serviceEpoch;
  $("service-page").innerHTML = '<div class="account-empty">正在读取分析服务状态…</div>';
  try {
    const result = await api("/api/admin/analysis-service");
    if (epoch !== serviceEpoch || loading !== serviceLoad || !isWebAdmin()) return;
    if (!serviceState || result.revision >= serviceState.revision) { serviceState = result; applyServiceAvailability(result); }
    renderAnalysisService();
  } catch (error) {
    if (loading === serviceLoad && isWebAdmin()) $("service-page").innerHTML = `<div class="account-empty" role="alert">${accountEscape(error.message)} <button data-account-action="refresh">重试</button></div>`;
  }
}
function renderAnalysisService() {
  if (!isWebAdmin() || !serviceState) return;
  const s = serviceState;
  $("service-page").innerHTML = `<header class="account-page-head"><div><span class="account-eyebrow">管理员 · 服务运行</span><h1>分析服务管理</h1><p>控制新分析的接收，查看服务负载与处理结果。</p></div><button data-account-action="refresh">刷新状态</button></header>
    <section class="account-list"><div class="account-list-head"><strong>新分析接收 · ${s.accepting ? "开放中" : "已暂停"}</strong><button class="account-primary" data-account-action="toggle-service">${s.accepting ? "暂停接收新分析" : "恢复接收新分析"}</button></div>
    <div class="account-guide service-note">暂停对整个网页分析服务生效。正在执行的任务会继续完成，客户仍可查看自己的已有结果。恢复后即可提交新问题；状态在服务重启后保留。</div>
    <dl class="service-metrics"><div><dt>分析引擎</dt><dd>${s.ready ? "已连接" : "连接中"}</dd></div><div><dt>当前运行 / 并发上限</dt><dd>${s.active} / ${s.capacity}</dd></div><div><dt>已完成</dt><dd>${s.jobs.done}</dd></div><div><dt>未完成 / 已停止</dt><dd>${s.jobs.error} / ${s.jobs.cancelled}</dd></div></dl>
    <p class="service-caption">任务统计仅覆盖当前服务内存中尚未过期的记录（完成后保留约 1 小时），重启后重新计数；不展示客户问题、答案或身份。</p><p class="service-caption">分析模型：${accountEscape(s.model)} · ${accountEscape(s.effort)} · 最近读取 ${accountTime(s.observed_at)}</p></section>
    <section class="account-list service-history"><div class="account-list-head"><strong>服务控制记录</strong><span>最近 20 次变更</span></div><table><thead><tr><th>时间</th><th>操作</th></tr></thead><tbody>${s.history.length ? s.history.map((item) => `<tr><td>${accountTime(item.created)}</td><td>${item.accepting ? "恢复接收新分析" : "暂停接收新分析"}</td></tr>`).join("") : '<tr><td colspan="2">尚无服务接收状态变更</td></tr>'}</tbody></table></section>`;
}
async function applyWebSession(session, view = "chat") {
  $("account-dialog").close(); await openWorkspace(session); await showServiceView(view);
}
function restoreServiceView() {
  const allowed = location.hash === "#service" && isWebAdmin();
  if (location.hash === "#accounts" || (location.hash === "#service" && !isWebAdmin())) history.replaceState(null, "", "#chat");
  void showServiceView(allowed ? "service" : "chat", false);
}
window.addEventListener("xbb-session", () => {
  serviceEpoch += 1; serviceState = null; ++serviceLoad;
  const wasAdmin = document.body.dataset.role === "admin", admin = isWebAdmin();
  document.body.dataset.role = admin ? "admin" : "user";
  $("service-nav").hidden = !admin; $("admin-controls").hidden = !admin;
  $("admin-profile").textContent = admin ? `管理员 · ${currentSession.account.display_name}` : "";
  if (!admin) { serviceState = null; ++serviceLoad; $("service-page").replaceChildren(); if (wasAdmin) { $("account-dialog").close(); $("account-dialog").replaceChildren(); } }
  restoreServiceView();
});
$("admin-entry").addEventListener("click", accountLogin);
$("chat-nav").addEventListener("click", () => void showServiceView("chat"));
$("service-nav").addEventListener("click", () => void showServiceView("service"));
window.addEventListener("popstate", restoreServiceView); window.addEventListener("hashchange", restoreServiceView);
document.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-account-action]");
  if (!button || button.disabled) return;
  const action = button.dataset.accountAction;
  if (action === "close") { $("account-dialog").close(); return; }
  if (!isWebAdmin()) return;
  button.disabled = true;
  try {
    if (action === "refresh") await loadAnalysisService();
    if (action === "toggle-service" && serviceState) {
      const epoch = serviceEpoch;
      const result = await api("/api/admin/analysis-service", { accepting: !serviceState.accepting, expected_revision: serviceState.revision });
      if (epoch === serviceEpoch && isWebAdmin()) {
        ++serviceLoad;
        if (!serviceState || result.revision >= serviceState.revision) { serviceState = result; applyServiceAvailability(result); }
        renderAnalysisService();
      }
    }
    if (action === "admin-logout") await applyWebSession(await api("/api/admin/logout", {}));
  } catch (error) { notice(error.message); }
  finally { if (button.isConnected) button.disabled = false; }
});
document.addEventListener("submit", async (event) => {
  if (event.target.id !== "admin-login-form") return;
  event.preventDefault(); const button = event.submitter || event.target.querySelector("button[type=submit]");
  if (!button || button.disabled) return;
  button.disabled = true; $("account-modal-error").textContent = "";
  try { const session = await api("/api/admin/login", { username: $("admin-username").value.trim(), password: $("admin-password").value }); $("admin-password").value = ""; await applyWebSession(session, "service"); }
  catch (error) { if ($("account-modal-error")) $("account-modal-error").textContent = error.message; else notice(error.message); }
  finally { if (button.isConnected) button.disabled = false; }
});
