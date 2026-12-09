"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { WebAccounts, hashPassword } = require("../shared/security/web-accounts.js");
const { createWebAccess } = require("../shared/security/web-access.js");
const { createWebServer } = require("../shared/web/server.js");

async function run() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "xbb-accounts-"));
  const filename = path.join(root, "accounts.sqlite3");
  let store = new WebAccounts(filename);
  let app;
  try {
    const secret = "BrowserAccountTest123";
    const admin = store.importAdmin({ username: "admin-test", display_name: "测试管理员", passwordHash: await hashPassword(secret) });
    const browser = crypto.randomBytes(32).toString("base64url");
    const customer = store.browser(browser), other = store.browser(crypto.randomBytes(32).toString("base64url"));
    assert.equal(store.browser(browser).id, customer.id);
    assert.notEqual(customer.id, other.id);
    assert.equal(customer.role, "user"); assert.equal(customer.automatic, 1);
    const conversation = store.conversation(customer.id);
    store.close(); store = new WebAccounts(filename);
    assert.equal(store.browser(browser).id, customer.id); assert.equal(store.conversation(customer.id), conversation);
    assert.equal((await store.authenticate("admin-test", secret)).id, admin.id);
    await assert.rejects(store.authenticate("admin-test", "wrong"), (error) => error.status === 401);
    const access = createWebAccess({ accounts: store });
    const regular = access.open(store.get(customer.id)), manager = access.open(store.get(admin.id));
    assert.throws(() => store.list(regular), (error) => error.status === 403);
    assert.equal(store.list(manager).length, 3);
    const saved = await store.save({ id: customer.id, expected_revision: 1, display_name: "客户甲", enabled: true }, manager);
    assert.equal(saved.display_name, "客户甲");
    await assert.rejects(store.save({ id: customer.id, expected_revision: saved.revision, display_name: "客户甲", enabled: true, role: "admin" }, manager));
    await assert.rejects(store.save({ id: customer.id, expected_revision: saved.revision, display_name: "客户甲", enabled: true, password: secret }, manager));
    await assert.rejects(store.save({ id: customer.id, expected_revision: 1, display_name: "过时修改", enabled: true }, manager), (error) => error.status === 409);
    await assert.rejects(store.save({ id: admin.id, expected_revision: admin.revision, display_name: admin.display_name, enabled: false }, manager));
    const resumed = access.open(store.get(customer.id));
    assert.equal(resumed.principalKey, regular.principalKey);
    access.close();

    let releaseAnalysis;
    const heldAnalysis = new Promise((resolve) => { releaseAnalysis = resolve; });
    app = createWebServer({ config: { publicOrigin: "http://127.0.0.1:8091" }, accountStore: store,
      agent: { answer: async ({ question }) => { if (question === "等待中的分析") await heldAnalysis;
        return { answer: "隔离的会话验证", chart: null, routeMode: "general" }; } } });
    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    async function request(route, jar = {}, body) {
      const response = await new Promise((resolve, reject) => {
        const req = http.request(base + route, { method: body === undefined ? "GET" : "POST", headers: {
        Host: "127.0.0.1:8091", Origin: "http://127.0.0.1:8091", Cookie: jar.cookie || "",
        "X-CSRF-Token": jar.csrf || "", ...(body === undefined ? {} : { "Content-Type": "application/json" }) } }, (res) => {
          let raw = ""; res.on("data", (chunk) => { raw += chunk; });
          res.on("end", () => resolve({ status: res.statusCode, cookies: res.headers["set-cookie"] || [], data: JSON.parse(raw) }));
        });
        req.on("error", reject); req.end(body === undefined ? undefined : JSON.stringify(body));
      });
      const cookies = new Map((jar.cookie || "").split("; ").filter(Boolean).map((part) => part.split("=")));
      for (const item of response.cookies) {
        const [key, value] = item.split(";")[0].split("="); if (value) cookies.set(key, value); else cookies.delete(key);
      }
      jar.cookie = [...cookies].map(([key, value]) => `${key}=${value}`).join("; ");
      const data = response.data; if (data.csrf) jar.csrf = data.csrf;
      return { status: response.status, data };
    }
    const one = {}, two = {};
    const first = await request("/api/session", one), second = await request("/api/session", two);
    assert.equal(first.data.role, "user"); assert.notEqual(first.data.account.id, second.data.account.id);
    assert.equal((await request("/api/accounts", one)).status, 404);
    assert.equal((await request("/api/accounts", one, { role: "admin" })).status, 404);
    assert.equal((await request("/api/admin/analysis-service", one)).status, 403);
    assert.equal((await request("/api/admin/analysis-service", one, { accepting: false, expected_revision: 1 })).status, 403);
    assert.equal((await request("/api/admin/login", { ...one, csrf: "bad" }, { username: "admin-test", password: secret })).status, 403);
    const job = await request("/api/messages", one, { question: "隔离验证", requestId: crypto.randomUUID() });
    assert.equal(job.status, 202);
    assert.equal((await request(`/api/jobs/${job.data.id}`, two)).status, 404);
    const originalAccount = first.data.account.id;
    assert.equal((await request("/api/admin/login", one, { username: "admin-test", password: secret })).status, 200);
    assert.equal((await request("/api/accounts", one)).status, 404);
    assert.equal((await request("/api/accounts", one, { id: originalAccount, enabled: false })).status, 404);
    const state = await request("/api/admin/analysis-service", one); assert.equal(state.status, 200);
    assert.equal(state.data.accepting, true);
    assert.doesNotMatch(JSON.stringify(state.data), /password_hash|pbkdf2|browser_hash|隔离验证/);
    assert.equal((await request(`/api/jobs/${job.data.id}`, one)).status, 404, "Administrators cannot read customer jobs");
    const pendingId = crypto.randomUUID();
    const pending = await request("/api/messages", two, { question: "等待中的分析", requestId: pendingId });
    assert.equal(pending.status, 202);
    assert.equal((await request("/api/admin/analysis-service", { ...one, csrf: "bad" }, { accepting: false, expected_revision: 1 })).status, 403);
    const paused = await request("/api/admin/analysis-service", one, { accepting: false, expected_revision: state.data.revision });
    assert.equal(paused.status, 200); assert.equal(paused.data.accepting, false);
    assert.equal(paused.data.history[0].accepting, false);
    assert.equal(paused.data.active, 1, "Pausing admission leaves active analysis running");
    assert.equal((await request("/api/messages", two, { question: "等待中的分析", requestId: pendingId })).data.id, pending.data.id,
      "Retry of an already accepted request remains idempotent while paused");
    const reopened = new WebAccounts(filename);
    const { AnalysisServiceControl } = require("../shared/web/service-control.js");
    try { assert.equal(new AnalysisServiceControl(reopened).current().accepting, false); } finally { reopened.close(); }
    releaseAnalysis();
    for (let retry = 0; retry < 20 && (await request(`/api/jobs/${pending.data.id}`, two)).data.status === "running"; retry++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal((await request(`/api/jobs/${pending.data.id}`, two)).data.status, "done");
    assert.equal((await request("/api/admin/analysis-service", one, { accepting: true, expected_revision: state.data.revision })).status, 409);
    assert.equal((await request("/api/messages", two, { question: "服务维护期间新任务", requestId: crypto.randomUUID() })).status, 503);
    const returned = await request("/api/admin/logout", one, {});
    assert.equal(returned.data.account.id, originalAccount); assert.equal(returned.data.disabled, false);
    assert.equal((await request("/api/admin/analysis-service", one)).status, 403);
    assert.equal((await request(`/api/jobs/${job.data.id}`, one)).status, 200, "Existing customer results remain available during pause");
    assert.equal((await request("/api/messages", one, { question: "隔离验证", requestId: job.data.requestId || crypto.randomUUID() })).status, 503);
    assert.equal((await request("/api/admin/login", one, { username: "admin-test", password: secret })).status, 200);
    const resumedService = await request("/api/admin/analysis-service", one, { accepting: true, expected_revision: paused.data.revision });
    assert.equal(resumedService.status, 200); assert.equal(resumedService.data.accepting, true);
    assert.equal((await request("/api/messages", two, { question: "恢复后新任务", requestId: crypto.randomUUID() })).status, 202);
    assert.equal((await request("/api/admin/password", one, { current_password: secret, password: "ChangedPassword123" })).status, 404);
    assert.equal((await store.authenticate("admin-test", secret)).id, admin.id);
    assert.throws(() => store.importAdmin({ username: "imported-second-admin", passwordHash: store.get(admin.id).password_hash }), (error) => error.status === 403);
    for (const sql of ["UPDATE accounts SET password_hash='replacement' WHERE role='admin'", "UPDATE accounts SET role='user' WHERE role='admin'", "UPDATE accounts SET enabled=0 WHERE role='admin'", "DELETE FROM accounts WHERE role='admin'"]) assert.throws(() => store.db.exec(sql));
    const after = await request("/api/admin/logout", one, {});
    assert.equal(after.data.account.id, originalAccount); assert.equal(after.data.disabled, false);
    assert.equal((await request("/api/session", two)).data.account.id, second.data.account.id);
    await app.close(); app = null;
    store.close(); store = new WebAccounts(filename);
    assert.equal(new AnalysisServiceControl(store).current().accepting, true);
    assert.equal(new AnalysisServiceControl(store).history().length, 2);
    process.stdout.write(JSON.stringify({ success: true, checks: "removed account APIs; service control authorization, CSRF, concurrency, pause/resume and persistence; private customer results and logout restoration" }) + "\n");
  } finally {
    if (app) await app.close(); store.close(); fs.rmSync(root, { recursive: true, force: true });
  }
}
void run().catch((error) => { process.stderr.write(error.stack + "\n"); process.exitCode = 1; });
