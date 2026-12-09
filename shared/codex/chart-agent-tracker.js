"use strict";

const { CHART_AGENT_MODEL, CHART_AGENT_EFFORT } = require("./chart-agent-config.js");

// 原生 V1 协作项在线上以 camelCase 枚举下发（spawnAgent / wait / pendingInit），
// 落盘 rollout 则是 snake_case（spawn_agent / pending_init）。两种拼写都必须识别，
// 否则等待子 Agent 的时间会被算进主 Agent 的生成预算，导致本轮被判超时。
const SPAWN_TOOLS = Object.freeze(new Set(["spawnAgent", "spawn_agent"]));
const FAILED_STATES = Object.freeze(new Set(["errored", "interrupted", "shutdown", "declined", "notFound", "not_found"]));

function pickField(item, camel, snake) {
  const value = item?.[camel];
  return value === undefined ? item?.[snake] : value;
}

// 子 Agent 状态既可能是裸枚举字符串，也可能是 { status } 对象。
function collabStateKind(state) {
  const status = typeof state === "string" ? state : state?.status;
  if (status === "completed") return "completed";
  return FAILED_STATES.has(status) ? "interrupted" : null;
}

// Trust native parent/child metadata, never a model's claim that it delegated.
class ChartAgentTracker {
  constructor(client) {
    this.client = client;
    this.children = new Map();
  }

  get running() { return [...this.children.values()].some((child) => child.kind === "started" && !child.stopped); }

  _matches(child, scope, kind) {
    return Boolean(child && !child.stopped && child.hasFacts && child.kind === kind
      && child.parentThreadId === scope.parentThreadId && child.factGeneration === scope.factGeneration
      && child.revision === scope.revision);
  }

  _verify(child) {
    child.check = this.client.request("thread/read", { threadId: child.id, includeTurns: false }, { timeoutMs: 10000 })
      .then(({ thread }) => {
        child.verified = thread?.parentThreadId === child.parentThreadId
          && thread?.model === CHART_AGENT_MODEL && thread?.reasoningEffort === CHART_AGENT_EFFORT
          && !thread?.forkedFromId;
        return child.verified;
      }).catch(() => { child.verified = false; return false; });
    return child.check;
  }

  observe(item, scope) {
    if (item?.type === "collabAgentToolCall" || item?.type === "CollabAgentToolCall") {
      // Provider-compatible native V1 emits collaboration items rather than V2
      // subAgentActivity. A dispatch completion is only a start; completion is
      // trusted only after wait states AND fresh native thread metadata agree.
      const sender = pickField(item, "senderThreadId", "sender_thread_id");
      if (sender && sender !== scope.parentThreadId) return null;
      let observed = null;
      if (SPAWN_TOOLS.has(item.tool) && (!item.status || item.status === "completed")) {
        const receivers = pickField(item, "receiverThreadIds", "receiver_thread_ids");
        for (const id of (Array.isArray(receivers) ? receivers : []).slice(0, 12)) {
          if (typeof id === "string") observed = this.observe({ type: "subAgentActivity", agentThreadId: id, kind: "started" }, scope) || observed;
        }
      }
      const states = pickField(item, "agentsStates", "agents_states");
      for (const [id, state] of Object.entries(states && typeof states === "object" ? states : {}).slice(0, 12)) {
        const kind = collabStateKind(state);
        if (kind) observed = this.observe({ type: "subAgentActivity", agentThreadId: id, kind }, scope) || observed;
      }
      return observed;
    }
    if (item?.type !== "subAgentActivity" || typeof item.agentThreadId !== "string") return null;
    let child = this.children.get(item.agentThreadId);
    if (item.kind === "started" && !child) {
      if (this.children.size >= 12) return null;
      child = { ...scope, id: item.agentThreadId, kind: "started", verified: false, stopped: false };
      this.children.set(child.id, child);
      this._verify(child);
      return "started";
    }
    if (!child || child.stopped || !["completed", "interrupted"].includes(item.kind) || child.kind === item.kind) return null;
    child.kind = item.kind;
    return item.kind;
  }

  async completedFor(scope) {
    const matching = [...this.children.values()].filter((child) => this._matches(child, scope, "completed"));
    await Promise.all(matching.map(async (child) => {
      await child.check;
      // A started event may arrive before native model/effort metadata is ready.
      // Completion must verify fresh metadata, including a formerly valid read.
      if (this._matches(child, scope, "completed")) await this._verify(child);
    }));
    return matching.some((child) => this._matches(child, scope, "completed") && child.verified);
  }

  async readCompletedResult(threadId, scope) {
    const child = this.children.get(threadId);
    if (!this._matches(child, scope, "completed")) return null;
    const { thread } = await this.client.request("thread/read", { threadId, includeTurns: true }, { timeoutMs: 10000 });
    // Recheck the binding after I/O: cancellation, a new fact generation or a
    // correction can invalidate the native child while thread/read is pending.
    if (!this._matches(child, scope, "completed")
        || thread?.id !== threadId || thread?.parentThreadId !== scope.parentThreadId
        || thread?.model !== CHART_AGENT_MODEL || thread?.reasoningEffort !== CHART_AGENT_EFFORT || thread?.forkedFromId) return null;
    const turn = thread.turns?.at(-1);
    if (turn?.status !== "completed" || turn.error) return null;
    const messages = (turn.items || []).filter((item) => item.type === "agentMessage" && typeof item.text === "string");
    const message = messages.filter((item) => item.phase === "final_answer").at(-1)
      || messages.filter((item) => item.phase == null).at(-1);
    if (!message?.text.trim() || Buffer.byteLength(message.text, "utf8") > 256 * 1024) return null;
    return message.text;
  }

  async stop() {
    const running = [...this.children.values()].filter((child) => child.kind === "started" && !child.stopped);
    for (const child of this.children.values()) child.stopped = true;
    await Promise.allSettled(running.map(async (child) => {
      const { thread } = await this.client.request("thread/read", { threadId: child.id, includeTurns: true }, { timeoutMs: 10000 });
      if (thread?.parentThreadId !== child.parentThreadId) return;
      const turn = [...(thread.turns || [])].reverse().find((item) => item.status === "inProgress");
      if (turn) await this.client.interruptTurn(child.id, turn.id);
    }));
  }

  async accepts(threadId, scope) {
    const child = this.children.get(threadId);
    if (!this._matches(child, scope, "started")) return false;
    let verified = await child.check;
    if (!verified && this._matches(child, scope, "started")) verified = await this._verify(child);
    return this._matches(child, scope, "started") && verified;
  }
}

module.exports = { ChartAgentTracker };
