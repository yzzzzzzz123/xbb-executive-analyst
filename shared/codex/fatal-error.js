"use strict";

// 致命故障只记录固定分类；不得把上游异常正文、业务数据或凭据写进状态日志。
const FATAL_CODES = new Set([
  "app_server_transport", "app_server_protocol", "app_server_disconnected", "app_server_exited",
  "turn_start_failed", "thread_create_failed", "thread_resume_failed",
  "runner_isolation_failed", "runner_process_unconfirmed", "runner_gateway_closed", "unknown"
]);

function safeFatalCode(value) {
  return typeof value === "string" && FATAL_CODES.has(value) ? value : null;
}

const ISOLATION_REASONS = new Set([
  "recovery_timeout", "root_binding_timeout", "root_binding_mismatch", "marker_invalid", "marker_open_busy", "marker_open_missing",
  "snapshot_unreadable", "snapshot_disagreement", "snapshot_untrusted", "snapshot_retry_exhausted",
  "process_handle_failed", "cleanup_failed", "recovery_failed", "unknown"
]);

function safeIsolationReason(value) {
  return typeof value === "string" && ISOLATION_REASONS.has(value) ? value : null;
}

function classifyIsolationFailure(error) {
  // cause 链只在内存中分类，绝不把 stderr、路径、命令或业务参数带到日志。
  const visited = new Set();
  let recoveryFailed = false;
  for (let cause = error; cause && typeof cause === "object" && visited.size < 8; cause = cause.cause) {
    if (visited.has(cause)) break;
    visited.add(cause);
    const known = safeIsolationReason(cause.isolationReason);
    if (known && known !== "unknown") return known;
    const text = `${String(cause.message || "").slice(0, 4096)}\n${String(cause.stderr || "").slice(0, 8192)}`;
    if (cause.code === "ETIMEDOUT") return "recovery_timeout";
    if (/未在安全时限内绑定根进程身份/.test(text)) return "root_binding_timeout";
    if (/根进程 PID 与已启动进程不一致|根进程绑定校验失败/.test(text)) return "root_binding_mismatch";
    if (/observation retry budget expired/.test(text)) return "snapshot_retry_exhausted";
    if (/identity is indeterminate|observation is (?:indeterminate|unavailable)|PID observation is invalid|fields are temporarily unavailable|unavailable identity fields/.test(text)) return "snapshot_unreadable";
    if (/snapshots disagree|identities disagree|omitted the directed runner root/.test(text)) return "snapshot_disagreement";
    if (/sentinel|snapshot is empty|duplicate process identities|command identity changed|suspicious token/.test(text)) return "snapshot_untrusted";
    if (/process handle|OpenProcess|Handle-bound|native handle/i.test(text)) return "process_handle_failed";
    if (cause.message === "runner 隔离标记无法读取。" && cause.cause?.syscall === "open") {
      if (cause.cause.code === "ENOENT") return "marker_open_missing";
      if (cause.cause.code === "EBUSY") return "marker_open_busy";
    }
    if (/marker.*(?:invalid|does not exist|disappeared|changed)|Invalid runner isolation marker|隔离标记.*(?:无法|无效)/i.test(text)) return "marker_invalid";
    if (/directory.*(?:cleanup|still exists|reparse)|临时目录.*清理|未清理 marker/.test(text)) return "cleanup_failed";
    if (/隔离恢复|isolation recovery/.test(text)) recoveryFailed = true;
  }
  return recoveryFailed ? "recovery_failed" : "unknown";
}

module.exports = { classifyIsolationFailure, safeFatalCode, safeIsolationReason };
