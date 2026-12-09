"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { createWebServer, turnActivityLog } = require("../shared/web/server.js");
const { createWebAccess } = require("../shared/security/web-access.js");
const { customerToolConfig, InvitedWebClient } = require("../shared/codex/invited-web-client.js");

async function run() {
  let now = Date.now();
  const revoked = [];
  const authorization = createWebAccess({ now: () => now, sessionTtlMs: 1000, onRevoke: (s) => revoked.push(s.id) });
  const authSession = authorization.open();
  assert.equal(authSession.access.scope, "all");
  now += 1001;
  assert.equal(authorization.get(authSession.id), null);
  assert.deepEqual(revoked, [authSession.id]);
  const nextSession = authorization.open();
  assert.notEqual(nextSession.id, authSession.id);
  authorization.close();
  const bounded = createWebAccess({ maxSessions: 1 });
  bounded.open(); assert.throws(() => bounded.open(), (error) => error.status === 429); bounded.close();

  const restricted = customerToolConfig({ mcp_servers: { desktop: { command: "secret-command", required: true } }, plugins: { example: { enabled: true } }, apps: { connected: { enabled: true } } });
  assert.equal(restricted["features.shell_tool"], false);
  assert.equal(restricted["features.js_repl"], false);
  assert.equal(restricted["features.view_image"], false);
  assert.equal(restricted["features.plugins"], false);
  assert.equal(restricted.web_search, "disabled");
  assert.deepEqual(restricted.mcp_servers.desktop, { enabled: false, required: false });
  assert.equal(restricted.plugins.example.enabled, false);
  const client = new InvitedWebClient({ endpoint: "ws://127.0.0.1:9999", token: "x".repeat(40), projectRoot: __dirname });
  assert.throws(() => client.restricted({}));
  client.customerConfig = restricted;
  const rpc = [];
  client.request = async (method, params) => { rpc.push({ method, params }); return {}; };
  await client.startThread({ config: { "features.shell_tool": true, "agents.enabled": true } });
  await client.resumeThread("test-thread", { config: { "features.shell_tool": true } });
  for (const item of rpc) { assert.equal(item.params.config["features.shell_tool"], false); assert.equal(item.params.config.mcp_servers.desktop.enabled, false); }
  assert.equal(rpc[0].params.config["agents.enabled"], true);

  const calls = [];
  const pending = [];
  let mode = "normal";
  let ready = true;
  const origin = "https://experience.example";
  const config = { publicOrigin: origin };
  const agent = { answer(args) {
    calls.push(args); args.onProgress("读取本机 private-path / personal-token 不得透出");
    if (mode === "error") return Promise.reject(new Error("private-path secret-token"));
    if (mode === "pending") return new Promise((resolve) => pending.push({ resolve, args }));
    return Promise.resolve({ answer: "测试答复 <script>bad()</script>", chart: { test: true }, routeMode: "xbb" });
  } };
  const app = createWebServer({ config, agent, now: () => now, isReady: () => ready, renderImage: async () => Buffer.from("test-png") });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  let base = `http://127.0.0.1:${app.server.address().port}`;
  async function request(route, { method = "GET", body, session, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request(base + route, { method, headers: { Host: "experience.example", Origin: origin,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(session ? { Cookie: session.cookie, "X-CSRF-Token": session.csrf } : {}), ...headers } }, (res) => {
        let text = ""; res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, headers: { get: (key) => Array.isArray(res.headers[key]) ? res.headers[key].join(", ") : res.headers[key] }, text,
          data: res.headers["content-type"]?.includes("json") ? JSON.parse(text) : null }));
      });
      req.on("error", reject); req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  async function openSession() {
    const result = await request("/api/session");
    assert.equal(result.status, 200);
    const cookie = result.headers.get("set-cookie");
    assert.match(cookie, /HttpOnly; SameSite=Strict/); assert.match(cookie, /Secure/);
    return { cookie: cookie.split(", ").map((part) => part.split(";")[0]).join("; "), csrf: result.data.csrf };
  }
  async function submit(session, question = "本月业绩", extra = {}) {
    return request("/api/messages", { method: "POST", session, body: { question, requestId: crypto.randomUUID(), ...extra } });
  }
  async function finished(id, session) {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const result = await request(`/api/jobs/${id}`, { session });
      if (result.data?.status !== "running") return result;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("test job did not finish");
  }
  try {
    const page = await request("/");
    assert.equal(page.status, 200); assert.doesNotMatch(page.text, /访问码|login-screen|login-form|access-code/);
    assert.match(page.text, /id="workspace" class="workspace">/);
    assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
    assert.equal(page.headers.get("cache-control"), "no-cache", "界面修复后客户浏览器不得继续使用旧缓存");
    // 客户实际下载到的脚本必须是当前修复版：不再有手动选中提示，并保留非安全上下文的复制回退。
    const servedApp = await request("/app.js");
    assert.equal(servedApp.status, 200);
    assert.equal(servedApp.headers.get("cache-control"), "no-cache");
    assert.ok(servedApp.text.includes("copyPlainText") && servedApp.text.includes('document.execCommand("copy")'),
      "Served app.js must keep the non-secure-context copy fallback");
    assert.ok(!servedApp.text.includes("请选中文字复制"), "Served app.js must not ask customers to select text manually");
    assert.equal((await request("/index.html")).status, 401, "Only allowlisted asset paths are public");
    assert.equal((await submit(null)).status, 401); assert.equal(calls.length, 0);
    assert.equal((await request("/", { headers: { Host: "attacker.example" } })).status, 403);
    assert.equal((await request("/api/session", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
    assert.equal((await request("/?code=secret")).status, 400);
    assert.equal((await request("/../../package.json")).status, 401);
    const a = await openSession(); const b = await openSession();
    assert.notEqual(a.cookie, b.cookie); assert.notEqual(a.csrf, b.csrf);
    const reused = await request("/api/session", { session: a });
    assert.equal(reused.data.csrf, a.csrf); assert.equal(reused.headers.get("set-cookie"), undefined);
    assert.equal((await request("/api/messages", { method: "POST", session: a, body: {}, headers: { Origin: "https://attacker.example" } })).status, 403);
    assert.equal((await request("/api/messages", { method: "POST", session: a, body: { question: "test", requestId: crypto.randomUUID() }, headers: { "X-CSRF-Token": "wrong" } })).status, 403);
    assert.equal((await submit(a, "提问", { access: { scope: "all" }, principalKey: "forged" })).status, 400);
    assert.equal((await submit(a, "x".repeat(4001))).status, 400);
    assert.equal((await submit(a, "x".repeat(22000))).status, 413);
    assert.equal(calls.length, 0);
    const requestId = crypto.randomUUID();
    const first = await submit(a, "本月业绩", { requestId }); assert.equal(first.status, 202);
    const duplicate = await submit(a, "本月业绩", { requestId }); assert.equal(duplicate.data.id, first.data.id); assert.equal(calls.length, 1);
    const result = await finished(first.data.id, a); assert.equal(result.data.status, "done"); assert.ok(result.data.answer);
    assert.equal((await request(`/api/jobs/${first.data.id}`, { session: b })).status, 404);
    assert.equal((await request(result.data.chartUrl, { session: b })).status, 404);
    assert.equal((await request(result.data.chartUrl)).status, 401);
    assert.equal((await request(result.data.chartUrl, { session: a })).text, "test-png");
    assert.equal((await request(result.data.chartUrl, { session: a })).headers.get("cache-control"), "no-store");
    await submit(b);
    assert.notEqual(calls[0].principalKey, calls[1].principalKey);
    assert.match(calls[0].access.userId, /^web:/); assert.equal(calls[0].access.scope, "all");
    assert.match(calls[0].principalKey, /^[a-f0-9]{64}$/);
    mode = "pending";
    const running = await submit(a);
    assert.equal((await submit(a)).status, 409);
    const progress = await request(`/api/jobs/${running.data.id}`, { session: a });
    assert.doesNotMatch(progress.text, /private-path|personal-token/);
    assert.equal((await request(`/api/jobs/${running.data.id}/cancel`, { method: "POST", body: {}, session: b })).status, 404);
    await request(`/api/jobs/${running.data.id}/cancel`, { method: "POST", body: {}, session: a });
    const cancelled = await finished(running.data.id, a); assert.equal(cancelled.data.status, "cancelled");
    assert.equal(pending[0].args.signal.aborted, true);
    pending[0].resolve({ answer: "late private answer", chart: null });
    assert.equal((await request(`/api/jobs/${running.data.id}`, { session: a })).data.answer, null);
    const replaced = await submit(b);
    await request("/api/reset", { method: "POST", body: {}, session: b });
    assert.equal(pending[1].args.signal.aborted, true);
    assert.equal((await request(`/api/jobs/${replaced.data.id}`, { session: b })).status, 404);
    mode = "error";
    const errorJob = await submit(b);
    const failed = await finished(errorJob.data.id, b); assert.equal(failed.data.status, "error"); assert.doesNotMatch(failed.text, /private-path|secret-token/);
    assert.notEqual(calls[1].principalKey, calls.at(-1).principalKey);
    ready = false;
    assert.equal((await submit(b)).status, 503);
    ready = true;
    const beforeRevokedBody = calls.length;
    let finishBody;
    const revokedBody = new Promise((resolve, reject) => {
      const req = http.request(base + "/api/messages", { method: "POST", headers: { Host: "experience.example", Origin: origin,
        "Content-Type": "application/json", Cookie: a.cookie, "X-CSRF-Token": a.csrf } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
      req.on("error", reject);
      const body = JSON.stringify({ question: "revoked while uploading", requestId: crypto.randomUUID() });
      req.write(body.slice(0, 5)); finishBody = () => req.end(body.slice(5));
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await request("/api/logout", { method: "POST", body: {}, session: a });
    finishBody();
    assert.equal(await revokedBody, 401);
    assert.equal(calls.length, beforeRevokedBody, "Revoked requests must not enter the model after body upload");
    assert.equal((await submit(a)).status, 401);
    const renewed = await request("/api/session", { session: a });
    assert.equal(renewed.status, 200); assert.notEqual(renewed.data.csrf, a.csrf);
    now += 8 * 60 * 60 * 1000 + 1;
    assert.equal((await submit(b)).status, 401);
    const afterExpiry = await request("/api/session", { session: b });
    assert.equal(afterExpiry.status, 200); assert.notEqual(afterExpiry.data.csrf, b.csrf);
  } finally { await app.close(); }
  let deadlineSignal;
  const deadlineApp = createWebServer({ config,
    agent: { answer(args) { deadlineSignal = args.signal; return new Promise(() => {}); } }, requestTimeoutMs: 25 });
  await new Promise((resolve) => deadlineApp.server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${deadlineApp.server.address().port}`;
  try {
    const session = await openSession();
    const started = await submit(session);
    await new Promise((resolve) => setTimeout(resolve, 75));
    const waiting = await request(`/api/jobs/${started.data.id}`, { session });
    assert.equal(waiting.data.status, "running", "旧的超时参数不得中断已接收的分析");
    assert.equal(deadlineSignal.aborted, false);
    await request(`/api/jobs/${started.data.id}/cancel`, { method: "POST", body: {}, session });
    assert.equal((await finished(started.data.id, session)).data.status, "cancelled");
    assert.equal(deadlineSignal.aborted, true, "手动停止仍须取消模型");
  } finally { await deadlineApp.close(); }
  const tuningCalls = [];
  const tuningApp = createWebServer({ config, agent: { answer: async (args) => {
    tuningCalls.push(args); return { answer: "推理设置验证", chart: null };
  } } });
  await new Promise((resolve) => tuningApp.server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${tuningApp.server.address().port}`;
  try {
    const session = await openSession();
    const capabilities = await request("/api/session", { session });
    assert.deepEqual(capabilities.data.reasoning, { default: "medium", efforts: ["none", "low", "medium", "high"] });
    for (const effort of capabilities.data.reasoning.efforts) {
      const started = await submit(session, "验证推理设置", { reasoningEffort: effort });
      assert.equal(started.status, 202);
      assert.equal(started.data.reasoningEffort, effort);
      assert.equal((await finished(started.data.id, session)).data.reasoningEffort, effort);
      assert.equal(tuningCalls.at(-1).reasoningEffort, effort, "网页选择必须交给真实 Agent 请求参数");
    }
    const requestId = crypto.randomUUID();
    const defaultJob = await submit(session, "默认强度", { requestId });
    await finished(defaultJob.data.id, session);
    assert.equal(tuningCalls.at(-1).reasoningEffort, "medium", "旧客户端省略强度时使用中档默认值");
    assert.equal((await submit(session, "默认强度", { requestId })).data.id, defaultJob.data.id);
    assert.equal((await submit(session, "默认强度", { requestId, reasoningEffort: "low" })).status, 409);
    for (const effort of ["ultra", "xhigh", "HIGH", "", null, 0, {}, ["low"]]) {
      assert.equal((await submit(session, "不应进入模型", { reasoningEffort: effort })).status, 400);
    }
    assert.equal(tuningCalls.length, 5, "不支持的强度和重复请求不得调用模型");
  } finally { await tuningApp.close(); }
  verifyCopyFallbackAssets();
  verifyTurnActivityLog();
  process.stdout.write(`${JSON.stringify({ success: true, web: "auth, scope, isolation, CSRF, chart ownership, cancellation, deadlines, native tool restrictions, copy fallback on non-secure origins, turn activity diagnostics" })}\n`);
}

// 降级答案必须可追溯原因：兜底成功时 Agent 发 answer_recovered，服务日志要留下固定分类而不是静默。
function verifyTurnActivityLog() {
  const recovered = JSON.parse(turnActivityLog({ status: "answer_recovered", reason: "turn_timeout", elapsedMs: 332000 }, "2026-10-26T08:00:00.000Z"));
  assert.deepEqual(recovered, { at: "2026-10-26T08:00:00.000Z", status: "web_turn_activity",
    turnStatus: "answer_recovered", reason: "turn_timeout", elapsedMs: 332000 });
  assert.ok(turnActivityLog({ status: "turn_failed", reason: "invalid_model_response" }).endsWith("}\n"));
  for (const status of ["turn_completed", "turn_failed", "context_invalidated"]) {
    assert.equal(JSON.parse(turnActivityLog({ status })).turnStatus, status, `Allowed status must be logged: ${status}`);
  }
  // 允许列表外的过程事件不进日志，避免噪声和泄漏面。
  for (const event of [{ status: "tool_started" }, { status: "model_responding" }, { status: "chart_agent_started" },
    { status: "turn_queued", reason: "steer_budget" }, { status: "AGENT_WARMED" }, { status: 42 }, null, undefined]) {
    assert.equal(turnActivityLog(event), null, `Non-allowlisted activity must stay silent: ${JSON.stringify(event)}`);
  }
  // 原因只接受固定小写标识；任何自由文本都被丢弃，且不得带出问题或答案。
  const leaky = turnActivityLog({ status: "answer_recovered", reason: "客户问了2026年10月利润", elapsedMs: -5,
    question: "2026年10月利润如何", answer: "合计 ¥2,850,283.06" });
  const parsedLeaky = JSON.parse(leaky);
  assert.equal(parsedLeaky.reason, undefined);
  assert.equal(parsedLeaky.elapsedMs, 0, "Negative elapsed time is clamped to zero instead of leaking a bogus duration");
  assert.equal(JSON.parse(turnActivityLog({ status: "answer_recovered", elapsedMs: Number.NaN })).elapsedMs, undefined);
  assert.ok(!leaky.includes("利润") && !leaky.includes("2,850,283.06"), "Diagnostics must never carry question or answer text");
  assert.equal(JSON.parse(turnActivityLog({ status: "turn_failed", reason: "turn_Weird Status" })).reason, undefined);
  assert.equal(JSON.parse(turnActivityLog({ status: "answer_recovered", elapsedMs: 1500.7 })).elapsedMs, 1500);
  // 2026-10-26 那次 324430ms 降级必须能事后区分「上游停滞」与「图表子 Agent 仍在运行」，
  // 但诊断行只允许数值与布尔，不得夹带正文。
  const stalled = turnActivityLog({ status: "turn_failed", reason: "turn_timeout", elapsedMs: 324430,
    finalTextBytes: 0, chartAgentRunning: true }, "2026-10-26T09:36:52.000Z");
  assert.deepEqual(JSON.parse(stalled), { at: "2026-10-26T09:36:52.000Z", status: "web_turn_activity",
    turnStatus: "turn_failed", reason: "turn_timeout", elapsedMs: 324430, finalTextBytes: 0, chartAgentRunning: true });
  const noisy = turnActivityLog({ status: "answer_recovered", reason: "turn_timeout", finalTextBytes: -3,
    chartAgentRunning: "yes", finalText: "合计 ¥2,850,283.06" });
  const parsedNoisy = JSON.parse(noisy);
  assert.equal(parsedNoisy.finalTextBytes, 0, "负字节数必须夹到 0 而不是写出荒谬值");
  assert.equal(parsedNoisy.chartAgentRunning, undefined, "非布尔的子 Agent 状态必须丢弃");
  assert.equal(parsedNoisy.finalText, undefined, "正文字段不得进入日志");
  assert.ok(!stalled.includes("2,850,283.06") && !noisy.includes("2,850,283.06"), "超时诊断不得携带答案正文");
}
// 局域网/隧道 HTTP 入口不是安全上下文，navigator.clipboard 不存在；复制必须走本地回退，
// 且客户只会看到「已复制」或「复制失败」，不再被要求手动选中文字。
function verifyCopyFallbackAssets() {
  const assetsDir = path.join(__dirname, "..", "shared", "web", "assets");
  for (const name of ["app.js", "app.css", "accounts.js", "accounts.css", "index.html"]) {
    const source = fs.readFileSync(path.join(assetsDir, name), "utf8");
    assert.ok(!source.includes("请选中文字复制"), `Deprecated manual-selection copy hint must stay removed: ${name}`);
  }
  const app = fs.readFileSync(path.join(assetsDir, "app.js"), "utf8");
  assert.match(app, /async function copyPlainText\(/, "Copy needs a helper that survives missing navigator.clipboard");
  assert.match(app, /navigator\.clipboard\?\.writeText/, "Copy must still prefer the async clipboard when available");
  assert.match(app, /document\.execCommand\("copy"\)/, "Copy must keep the legacy fallback for non-secure origins");
  assert.match(app, /flashLabel\(copy, await copyPlainText\(job\.answer\) \? "已复制" : "复制失败", "复制文字"\)/,
    "Copy button must report only 已复制/复制失败 and restore its label");
  assert.match(app, /function flashLabel\(button, text, restore\) \{[\s\S]{0,200}button\.disabled = false;/,
    "Copy button must be re-enabled after the transient label");
}

void run().catch((error) => { process.stderr.write(`${error.stack}\n`); process.exitCode = 1; });
