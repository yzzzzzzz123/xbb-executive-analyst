"use strict";

const crypto = require("node:crypto");
const { authorize } = require("./access-control.js");

const digest = (value) => crypto.createHash("sha256").update(value).digest("hex");
const token = () => crypto.randomBytes(32).toString("base64url");

function createWebAccess({ accounts = null, now = Date.now, sessionTtlMs = 8 * 60 * 60 * 1000, maxSessions = 100, onRevoke = () => {} } = {}) {
  const sessions = new Map();
  const spaces = new Map();
  function revoke(id, reason = "revoked") {
    const session = sessions.get(id);
    if (session) { sessions.delete(id); onRevoke(session, reason); }
  }
  function sweep() {
    for (const [id, s] of sessions) {
      if (s.expiresAt <= now()) revoke(id, "expired");
      else if (accounts && s.role === "admin" && (!accounts.get(s.accountId)?.enabled || accounts.get(s.accountId)?.revision !== s.accountRevision)) revoke(id, "account-changed");
    }
  }
  function open(account = null) {
    sweep();
    if (sessions.size >= maxSessions) throw Object.assign(new Error("体验人数已达上限，请稍后再试。"), { status: 429 });
    const id = token();
    if (accounts && !account?.id) throw new Error("Browser account is required");
    const owner = account?.id || id;
    const userId = `web:account:${owner}`;
    if (!spaces.has(owner)) spaces.set(owner, {
      principalKey: digest(JSON.stringify({ channel: "invited-web", userId, conversation: accounts ? accounts.conversation(owner) : token(), scope: "all" })),
      activeJob: null, lastJob: null, messageTimes: [], resetTimes: []
    });
    const space = spaces.get(owner);
    const session = {
      id, csrf: token(),
      accountId: owner, accountRevision: account?.revision || 1, role: account?.role || "user",
      expiresAt: now() + sessionTtlMs,
      access: authorize({ users: { [userId]: { scope: "all" } } }, userId)
    };
    for (const key of Object.keys(space)) Object.defineProperty(session, key, { enumerable: true, get: () => space[key], set: (value) => { space[key] = value; } });
    sessions.set(id, session);
    return session;
  }
  function get(id) { sweep(); return typeof id === "string" ? sessions.get(id) || null : null; }
  function reset(session) {
    onRevoke(session, "conversation-reset");
    session.principalKey = digest(JSON.stringify({ channel: "invited-web", userId: session.access.userId, conversation: accounts ? accounts.resetSpace(session.accountId) : token(), scope: "all" }));
    session.activeJob = null;
    session.lastJob = null;
  }
  return { open, get, revoke, reset, sweep,
    invalidateAccount(accountId) { for (const session of [...sessions.values()]) if (session.accountId === accountId) revoke(session.id, "account-changed"); },
    close() { for (const id of sessions.keys()) revoke(id); spaces.clear(); }
  };
}

module.exports = { createWebAccess, digest };
