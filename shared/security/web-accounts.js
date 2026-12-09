"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { promisify } = require("node:util");
const { DatabaseSync } = require("node:sqlite");

const pbkdf2 = promisify(crypto.pbkdf2);
const fail = (status, message) => Object.assign(new Error(message), { status });
const uid = () => crypto.randomUUID();
const digest = (value) => crypto.createHash("sha256").update(value).digest("hex");
const validHash = (value) => /^pbkdf2_sha256\$600000\$[a-f0-9]{32}\$[a-f0-9]{64}$/.test(value || "");
function password(value) {
  if (typeof value !== "string" || value.length < 8 || value.length > 128) throw fail(400, "密码须为 8 至 128 个字符。");
  return value;
}
async function hashPassword(value) {
  const salt = crypto.randomBytes(16).toString("hex");
  return `pbkdf2_sha256$600000$${salt}$${(await pbkdf2(password(value), Buffer.from(salt, "hex"), 600000, 32, "sha256")).toString("hex")}`;
}
async function verifyPassword(value, encoded) {
  if (typeof value !== "string" || value.length > 128 || !validHash(encoded)) return false;
  const [, , salt, expected] = encoded.split("$");
  const actual = await pbkdf2(value, Buffer.from(salt, "hex"), 600000, 32, "sha256");
  return crypto.timingSafeEqual(actual, Buffer.from(expected, "hex"));
}
function text(value, label, max) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) throw fail(400, `${label}须填写，且不超过 ${max} 字。`);
  return value.trim();
}

class WebAccounts {
  constructor(filename = ":memory:", now = Date.now) {
    this.now = now;
    if (filename !== ":memory:") fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(filename);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS accounts(
        id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL DEFAULT '', role TEXT NOT NULL CHECK(role IN ('user','admin')),
        automatic INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1,
        revision INTEGER NOT NULL DEFAULT 1, created TEXT NOT NULL, updated TEXT NOT NULL, last_seen TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS browser_accounts(browser_hash TEXT PRIMARY KEY,account_id TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS account_spaces(account_id TEXT PRIMARY KEY,conversation TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS account_events(id INTEGER PRIMARY KEY,actor TEXT NOT NULL,target TEXT NOT NULL,action TEXT NOT NULL,created TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS accounts_single_admin ON accounts(role) WHERE role='admin';
      CREATE TRIGGER IF NOT EXISTS accounts_admin_password_immutable
        BEFORE UPDATE OF password_hash ON accounts
        WHEN OLD.role='admin' AND NEW.password_hash IS NOT OLD.password_hash
        BEGIN SELECT RAISE(ABORT, '管理员密码不允许修改'); END;
      CREATE TRIGGER IF NOT EXISTS accounts_admin_must_remain_enabled
        BEFORE UPDATE OF role,enabled ON accounts
        WHEN OLD.role='admin' AND (NEW.role IS NOT OLD.role OR NEW.enabled<>1)
        BEGIN SELECT RAISE(ABORT, '必须保留唯一启用的管理员'); END;
      CREATE TRIGGER IF NOT EXISTS accounts_admin_cannot_delete
        BEFORE DELETE ON accounts WHEN OLD.role='admin'
        BEGIN SELECT RAISE(ABORT, '不能删除唯一管理员'); END;
    `);
    this.dummyHash = `pbkdf2_sha256$600000$${crypto.randomBytes(16).toString("hex")}$${crypto.randomBytes(32).toString("hex")}`;
  }
  stamp() { return new Date(this.now()).toISOString(); }
  transaction(work) {
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = work(); this.db.exec("COMMIT"); return result; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  get(id) { return this.db.prepare("SELECT * FROM accounts WHERE id=?").get(id) || null; }
  publicAccount(account) {
    if (!account) return null;
    return { ...Object.fromEntries(["id", "username", "display_name", "role", "revision", "created", "updated", "last_seen"].map((key) => [key, account[key]])),
      automatic: Boolean(account.automatic), enabled: Boolean(account.enabled) };
  }
  browser(browserToken) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(browserToken || "")) throw fail(400, "浏览器身份无效，请刷新页面。");
    return this.transaction(() => {
      const browserHash = digest(browserToken);
      const known = this.db.prepare("SELECT account_id FROM browser_accounts WHERE browser_hash=?").get(browserHash);
      if (known) {
        this.db.prepare("UPDATE accounts SET last_seen=? WHERE id=?").run(this.stamp(), known.account_id);
        return this.get(known.account_id);
      }
      const id = uid(), stamp = this.stamp();
      const number = this.db.prepare("SELECT count(*) AS n FROM browser_accounts").get().n + 1;
      this.db.prepare("INSERT INTO accounts(id,username,display_name,role,automatic,created,updated,last_seen) VALUES(?,?,?,'user',1,?,?,?)")
        .run(id, `browser-${id.replaceAll("-", "")}`, `客户 ${String(number).padStart(3, "0")}`, stamp, stamp, stamp);
      this.db.prepare("INSERT INTO browser_accounts VALUES(?,?)").run(browserHash, id);
      this.db.prepare("INSERT INTO account_spaces VALUES(?,?)").run(id, uid());
      return this.get(id);
    });
  }
  conversation(accountId) {
    this.db.prepare("INSERT OR IGNORE INTO account_spaces VALUES(?,?)").run(accountId, uid());
    return this.db.prepare("SELECT conversation FROM account_spaces WHERE account_id=?").get(accountId).conversation;
  }
  resetSpace(accountId) {
    const conversation = uid();
    this.db.prepare("INSERT INTO account_spaces VALUES(?,?) ON CONFLICT(account_id) DO UPDATE SET conversation=excluded.conversation").run(accountId, conversation);
    return conversation;
  }
  requireAdmin(session) {
    const account = session?.accountId && this.get(session.accountId);
    if (!account || !account.enabled || account.role !== "admin" || account.revision !== session.accountRevision) throw fail(403, "此操作需要管理员登录。");
    return account;
  }
  list(session) {
    this.requireAdmin(session);
    return this.db.prepare("SELECT * FROM accounts ORDER BY automatic DESC,created DESC,id").all().map((row) => this.publicAccount(row));
  }
  async authenticate(username, secret) {
    const account = typeof username === "string" && username.length <= 80
      ? this.db.prepare("SELECT * FROM accounts WHERE username=? COLLATE NOCASE AND role='admin'").get(username.trim()) : null;
    const verified = await verifyPassword(secret, account?.password_hash || this.dummyHash);
    const latest = account && this.get(account.id);
    if (!verified || !latest?.enabled || latest.revision !== account.revision) throw fail(401, "管理员账号或密码不正确。");
    this.db.prepare("UPDATE accounts SET last_seen=? WHERE id=?").run(this.stamp(), account.id);
    return this.get(account.id);
  }
  importAdmin({ username, display_name, passwordHash }) {
    username = text(username, "管理员账号", 80);
    if (!validHash(passwordHash)) throw fail(400, "管理员密码格式不兼容。");
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT * FROM accounts WHERE username=? COLLATE NOCASE").get(username);
      if (existing) {
        if (existing.role !== "admin" || existing.automatic) throw fail(400, "账号名称已被使用。");
        return this.publicAccount(existing);
      }
      if (this.db.prepare("SELECT 1 FROM accounts WHERE role='admin'").get()) throw fail(403, "仅允许现有唯一管理员，不支持新增管理员。");
      const id = uid(), stamp = this.stamp();
      this.db.prepare("INSERT INTO accounts(id,username,display_name,password_hash,role,created,updated,last_seen) VALUES(?,?,?,?,'admin',?,?,?)")
        .run(id, username, text(display_name || username, "显示名称", 60), passwordHash, stamp, stamp, stamp);
      return this.publicAccount(this.get(id));
    });
  }
  async save(data, session) {
    this.requireAdmin(session);
    if (!data || Object.keys(data).some((key) => !["id", "expected_revision", "username", "display_name", "enabled", "password", "role"].includes(key))) throw fail(400, "账号字段无效。");
    const displayName = text(data.display_name, "显示名称", 60);
    if (typeof data.enabled !== "boolean") throw fail(400, "账号状态无效。");
    const initial = data.id ? this.get(data.id) : null;
    if (!data.id) throw fail(403, "仅允许现有唯一管理员，不支持新增管理员。");
    if (data.id && !initial) throw fail(404, "账号不存在。");
    if (initial.role === "admin" && data.password) throw fail(403, "管理员密码不允许修改。");
    if (initial?.automatic && (data.password || data.role && data.role !== "user")) throw fail(400, "浏览器客户账号不能设置密码或提升为管理员。");
    if (data.role && data.role !== (initial?.role || "admin")) throw fail(400, "不能变更账号角色。");
    if (initial && data.username && data.username !== initial.username) throw fail(400, "不能变更登录账号。");
    const username = initial?.username || text(data.username, "管理员账号", 80);
    if (!initial && !/^[A-Za-z0-9_.@-]{3,80}$/.test(username)) throw fail(400, "管理员账号须为 3 至 80 位字母、数字或 _ . @ -。");
    const encoded = data.password ? await hashPassword(data.password) : null;
    if (!initial && !encoded) throw fail(400, "请设置管理员密码。");
    return this.transaction(() => {
      const actor = this.requireAdmin(session), old = data.id ? this.get(data.id) : null;
      if (old && old.revision !== data.expected_revision) throw fail(409, "账号已变化，请刷新后重新设置。");
      if (old?.id === actor.id && !data.enabled) throw fail(400, "不能停用当前登录的管理员。");
      if (!old && this.db.prepare("SELECT 1 FROM accounts WHERE username=? COLLATE NOCASE").get(username)) throw fail(400, "登录账号已存在。");
      const stamp = this.stamp(), id = old?.id || uid();
      if (old) this.db.prepare("UPDATE accounts SET display_name=?,enabled=?,password_hash=?,revision=revision+1,updated=? WHERE id=?")
        .run(displayName, Number(data.enabled), encoded || old.password_hash, stamp, id);
      else this.db.prepare("INSERT INTO accounts(id,username,display_name,password_hash,role,enabled,created,updated,last_seen) VALUES(?,?,?,?,'admin',?,?,?,?)")
        .run(id, username, displayName, encoded, Number(data.enabled), stamp, stamp, stamp);
      this.db.prepare("INSERT INTO account_events(actor,target,action,created) VALUES(?,?,?,?)").run(actor.id, id, old ? "account.updated" : "admin.created", stamp);
      return this.publicAccount(this.get(id));
    });
  }
  async changePassword(data, session) {
    this.requireAdmin(session);
    throw fail(403, "管理员密码不允许修改。");
  }
  close() { this.db.close(); }
}

module.exports = { WebAccounts, hashPassword, verifyPassword };
