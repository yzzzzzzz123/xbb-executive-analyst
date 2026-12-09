"use strict";

const fail = (status, message) => Object.assign(new Error(message), { status });

// Only admission policy and operational audit are persisted; never customer questions or answers.
class AnalysisServiceControl {
  constructor(accounts) {
    this.accounts = accounts;
    accounts.db.exec(`CREATE TABLE IF NOT EXISTS analysis_service_control(
      id INTEGER PRIMARY KEY CHECK(id=1), accepting INTEGER NOT NULL DEFAULT 1,
      revision INTEGER NOT NULL DEFAULT 1, updated TEXT NOT NULL DEFAULT '');
      INSERT OR IGNORE INTO analysis_service_control(id) VALUES(1);
      CREATE TABLE IF NOT EXISTS analysis_service_events(
        id INTEGER PRIMARY KEY, accepting INTEGER NOT NULL, created TEXT NOT NULL);`);
  }
  current() {
    const row = this.accounts.db.prepare("SELECT accepting,revision,updated FROM analysis_service_control WHERE id=1").get();
    return { accepting: Boolean(row.accepting), revision: row.revision, updated: row.updated || null };
  }
  history() {
    return this.accounts.db.prepare("SELECT accepting,created FROM analysis_service_events ORDER BY id DESC LIMIT 20").all()
      .map((row) => ({ accepting: Boolean(row.accepting), created: row.created }));
  }
  save(body, session) {
    this.accounts.requireAdmin(session);
    if (!body || Object.keys(body).some((key) => !["accepting", "expected_revision"].includes(key)) ||
      typeof body.accepting !== "boolean" || !Number.isSafeInteger(body.expected_revision)) throw fail(400, "服务控制参数无效。");
    return this.accounts.transaction(() => {
      const current = this.current();
      if (body.expected_revision !== current.revision) throw fail(409, "服务状态已更新，请刷新后重试。");
      if (body.accepting === current.accepting) return current;
      const stamp = this.accounts.stamp();
      this.accounts.db.prepare("UPDATE analysis_service_control SET accepting=?,revision=revision+1,updated=? WHERE id=1")
        .run(Number(body.accepting), stamp);
      this.accounts.db.prepare("INSERT INTO analysis_service_events(accepting,created) VALUES(?,?)").run(Number(body.accepting), stamp);
      return this.current();
    });
  }
}

module.exports = { AnalysisServiceControl };
