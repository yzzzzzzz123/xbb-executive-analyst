"use strict";

const assert = require("node:assert/strict");
const { ChartAgentTracker } = require("../shared/codex/chart-agent-tracker.js");
const { safeStatus } = require("../shared/wecom/status-writer.js");
const { parseAgentResponse } = require("../shared/codex/response-contract.js");

(async () => {
  const scope = { parentThreadId: "parent", factGeneration: 1, revision: 0, hasFacts: true };
  const threads = new Map();
  const interrupts = [];
  const tracker = new ChartAgentTracker({
    async request(_method, { threadId }) { return { thread: threads.get(threadId) }; },
    async interruptTurn(threadId, turnId) { interrupts.push({ threadId, turnId }); }
  });
  function event(id, kind, overrides = {}) {
    if (!threads.has(id)) threads.set(id, { parentThreadId: "parent", model: "deepseek-v4-1-flash", reasoningEffort: "low", forkedFromId: null });
    return tracker.observe({ type: "subAgentActivity", agentThreadId: id, kind }, { ...scope, ...overrides });
  }
  assert.equal(await tracker.completedFor(scope), false, "主模型宣称委派不能代替真实原生事件");
  threads.set("v1-child", { parentThreadId: "parent", model: "deepseek-v4-1-flash", reasoningEffort: "low", forkedFromId: null });
  assert.equal(tracker.observe({ type: "collabAgentToolCall", senderThreadId: "unrelated", tool: "spawnAgent", status: "completed", receiverThreadIds: ["v1-child"] }, scope), null);
  assert.equal(tracker.observe({ type: "collabAgentToolCall", senderThreadId: "parent", tool: "spawnAgent", status: "completed", receiverThreadIds: ["v1-child"] }, scope), "started");
  assert.equal(await tracker.completedFor(scope), false, "派发成功不能冒充子任务完成");
  assert.equal(await tracker.accepts("v1-child", scope), true);
  tracker.observe({ type: "collabAgentToolCall", senderThreadId: "parent", tool: "wait", status: "completed", agentsStates: { "v1-child": { status: "completed" } } }, scope);
  assert.equal(await tracker.completedFor(scope), true);
  tracker.children.delete("v1-child");

  // 2026-10-26 线上抓包：原生 V1 实际下发 snake_case 派发名与裸枚举字符串状态
  // （spawn_agent / wait / pendingInit / completed）。这些形状必须同样识别，否则等待
  // 图表子 Agent 的时间会被计入主 Agent 生成预算，本轮就会被误判超时并降级。
  const nativeChild = () => ({ parentThreadId: "parent", model: "deepseek-v4-1-flash", reasoningEffort: "low", forkedFromId: null });
  threads.set("v1-wire", nativeChild());
  assert.equal(tracker.observe({ type: "collabAgentToolCall", sender_thread_id: "parent", tool: "spawn_agent", status: "completed",
    receiver_thread_ids: ["v1-wire"], agents_states: { "v1-wire": "pendingInit" } }, scope), "started", "线上 snake_case 派发也必须暂停生成预算");
  assert.equal(tracker.running, true, "等待子 Agent 期间必须保持暂停");
  assert.equal(await tracker.completedFor(scope), false, "pendingInit 不是完成");
  assert.equal(tracker.observe({ type: "collabAgentToolCall", senderThreadId: "parent", tool: "wait", status: "completed", agentsStates: {} }, scope), null,
    "等待返回空状态不得冒充子 Agent 完成");
  assert.equal(tracker.observe({ type: "collabAgentToolCall", senderThreadId: "parent", tool: "wait", status: "completed", agentsStates: { "v1-wire": "completed" } }, scope), "completed");
  assert.equal(await tracker.completedFor(scope), true, "裸字符串 completed 必须被识别为子 Agent 完成");
  assert.equal(tracker.observe({ type: "CollabAgentToolCall", senderThreadId: "parent", tool: "spawn_agent", status: "completed", receiver_thread_ids: ["v1-wire"] }, scope), null,
    "已结束的子 Agent 不能被重复登记为新的暂停");
  assert.equal(tracker.running, false, "子 Agent 完成后必须恢复生成预算计时");
  tracker.children.delete("v1-wire");
  threads.set("v1-failed", nativeChild());
  assert.equal(tracker.observe({ type: "collabAgentToolCall", senderThreadId: "parent", tool: "spawnAgent", status: "completed", receiverThreadIds: ["v1-failed"] }, scope), "started");
  assert.equal(tracker.observe({ type: "collabAgentToolCall", senderThreadId: "parent", tool: "wait", status: "completed", agentsStates: { "v1-failed": "errored" } }, scope), "interrupted");
  assert.equal(await tracker.completedFor(scope), false, "失败状态不得冒充图表完成");
  assert.equal(tracker.running, false, "子 Agent 失败后不得继续占用生成预算暂停");
  tracker.children.delete("v1-failed");
  threads.set("v1-declined", nativeChild());
  tracker.observe({ type: "collabAgentToolCall", senderThreadId: "parent", tool: "spawn_agent", status: "completed", receiver_thread_ids: ["v1-declined"] }, scope);
  assert.equal(tracker.observe({ type: "CollabAgentToolCall", senderThreadId: "parent", tool: "wait", status: "completed", agentsStates: { "v1-declined": "declined" } }, scope), "interrupted",
    "被拒绝或找不到的子 Agent 必须结束暂停");
  assert.equal(await tracker.completedFor(scope), false);
  tracker.children.delete("v1-declined");
  assert.equal(tracker.observe({ type: "collabAgentToolCall", senderThreadId: "unrelated", tool: "spawn_agent", status: "completed", receiver_thread_ids: ["v1-other"] }, scope), null,
    "非本轮父线程的协作项不得暂停生成预算");
  assert.equal(tracker.children.size, 0, "以上用例不得给后续断言留下残留子 Agent");

  event("correct", "started");
  assert.equal(await tracker.accepts("correct", scope), true, "只允许当前已核验子 Agent 校验图");
  assert.equal(await tracker.accepts("correct", { ...scope, revision: 1 }), false);
  assert.equal(tracker.running, true);
  assert.equal(await tracker.completedFor(scope), false, "子 Agent 启动尚未完成不能发布图");
  event("correct", "completed");
  assert.equal(await tracker.accepts("correct", scope), false, "已结束子 Agent 不能继续发校验请求");
  assert.equal(await tracker.completedFor(scope), true);
  assert.equal(await tracker.completedFor({ ...scope, revision: 1 }), false, "新增问题维度使旧分析失效");
  assert.equal(await tracker.completedFor({ ...scope, factGeneration: 2 }), false, "更换日期或公司后的旧图不得发布");
  for (const [id, override] of [["wrong-effort", { reasoningEffort: "medium" }], ["other-parent", { parentThreadId: "another-user" }],
    ["history-fork", { forkedFromId: "old-facts" }], ["other-model", { model: "another-model" }]]) {
    threads.set(id, { parentThreadId: "parent", model: "deepseek-v4-1-flash", reasoningEffort: "low", forkedFromId: null, ...override });
    event(id, "started", { revision: 2 }); event(id, "completed", { revision: 2 });
  }
  assert.equal(await tracker.completedFor({ ...scope, revision: 2 }), false, "不可更换已批准强度、跨主体或继承旧事实");
  event("before-query", "started", { revision: 3, hasFacts: false }); event("before-query", "completed", { revision: 3 });
  assert.equal(await tracker.completedFor({ ...scope, revision: 3 }), false, "未取得当前事实不能以空任务完成抵充图表分析");
  threads.set("running", { parentThreadId: "parent", model: "deepseek-v4-1-flash", reasoningEffort: "low", turns: [{ id: "child-turn", status: "inProgress" }] });
  event("running", "started");
  await tracker.stop();
  assert.deepEqual(interrupts, [{ threadId: "running", turnId: "child-turn" }]);
  assert.equal(tracker.running, false);
  assert.equal(await tracker.completedFor(scope), false, "取消后迟到结果失效");
  event("running", "completed");
  assert.equal(await tracker.completedFor(scope), false);

  const nativeMetadata = () => ({ parentThreadId: "parent", model: "deepseek-v4-1-flash", reasoningEffort: "low", forkedFromId: null });
  const observe = (instance, id, kind) => instance.observe({ type: "subAgentActivity", agentThreadId: id, kind }, scope);
  for (const initial of ["missing-fields", "read-failed"]) {
    let ready = false;
    let readCount = 0;
    const delayed = new ChartAgentTracker({ async request() {
      readCount += 1;
      if (ready) return { thread: nativeMetadata() };
      if (initial === "read-failed") throw new Error("synthetic temporary thread/read failure");
      return { thread: { parentThreadId: "parent", forkedFromId: null } };
    } });
    observe(delayed, initial, "started");
    assert.equal(await delayed.accepts(initial, scope), false, "原生元数据尚未就绪时仍不得授权子Agent图校验");
    ready = true;
    observe(delayed, initial, "completed");
    assert.equal(await delayed.completedFor(scope), true, `${initial} 不得永久污染已完成子Agent的元数据核验`);
    assert.ok(readCount >= 2, "完成时须重新读取原生元数据，不能复用启动时的失败Promise");
  }

  let validatorMetadataReady = false;
  let validatorReadCount = 0;
  const validatorRetry = new ChartAgentTracker({ async request() {
    validatorReadCount += 1;
    return { thread: validatorMetadataReady ? nativeMetadata() : { parentThreadId: "parent", model: "deepseek-v4-1-flash", reasoningEffort: null, forkedFromId: null } };
  } });
  observe(validatorRetry, "validator-retry", "started");
  assert.equal(await validatorRetry.accepts("validator-retry", scope), false);
  validatorMetadataReady = true;
  assert.equal(await validatorRetry.accepts("validator-retry", scope), true, "运行中图校验可重新核验先前未初始化的原生元数据");
  assert.ok(validatorReadCount >= 2);

  for (const override of [{ parentThreadId: "another-user" }, { reasoningEffort: "xhigh" }, { model: "another-model" }, { forkedFromId: "old-facts" }]) {
    let metadata = nativeMetadata();
    const changedAtCompletion = new ChartAgentTracker({ async request() { return { thread: metadata }; } });
    observe(changedAtCompletion, "changed-at-completion", "started");
    assert.equal(await changedAtCompletion.accepts("changed-at-completion", scope), true);
    metadata = { ...metadata, ...override };
    observe(changedAtCompletion, "changed-at-completion", "completed");
    assert.equal(await changedAtCompletion.completedFor(scope), false, `完成时仍须核对${Object.keys(override)[0]}，不能缓存启动时的true绕过强校验`);
  }

  async function expectMetadataRead(started) {
    let timer;
    try {
      await Promise.race([started, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("等待重新读取原生元数据超时")), 2000);
      })]);
    } finally { clearTimeout(timer); }
  }
  for (const operation of ["completedFor", "accepts"]) {
    let blockRead = false;
    let releaseRead;
    let signalRead;
    const deferredRead = new Promise((resolve) => { releaseRead = resolve; });
    const readStarted = new Promise((resolve) => { signalRead = resolve; });
    const stoppedWhileReading = new ChartAgentTracker({
      async request(_method, { includeTurns }) {
        if (includeTurns) return { thread: { ...nativeMetadata(), turns: [] } };
        if (blockRead) { signalRead(); return deferredRead; }
        return { thread: operation === "completedFor" ? nativeMetadata() : { parentThreadId: "parent", reasoningEffort: null } };
      },
      async interruptTurn() { throw new Error("此离线场景没有运行中的原生Turn"); }
    });
    observe(stoppedWhileReading, "stop-during-read", "started");
    assert.equal(await stoppedWhileReading.accepts("stop-during-read", scope), operation === "completedFor");
    blockRead = true;
    if (operation === "completedFor") observe(stoppedWhileReading, "stop-during-read", "completed");
    const pending = operation === "completedFor" ? stoppedWhileReading.completedFor(scope) : stoppedWhileReading.accepts("stop-during-read", scope);
    await expectMetadataRead(readStarted);
    await stoppedWhileReading.stop();
    releaseRead({ thread: nativeMetadata() });
    assert.equal(await pending, false, `${operation} 等待元数据期间停止范围后，迟到的合法元数据不得重新授权`);
    assert.equal(await stoppedWhileReading.completedFor(scope), false);
  }
  const finalBody = JSON.stringify({ analysis: [], coverage: [], chart: null, limitations: [] });
  const resultThread = { ...nativeMetadata(), id: "result-child", turns: [{ status: "completed", items: [
    { type: "agentMessage", phase: "commentary", text: "must not use commentary" },
    { type: "agentMessage", phase: "final_answer", text: finalBody }
  ] }] };
  let returnedThread = resultThread;
  let resultReads = 0;
  const reader = new ChartAgentTracker({ async request() { resultReads++; return { thread: returnedThread }; } });
  observe(reader, "result-child", "started");
  assert.equal(await reader.readCompletedResult("result-child", scope), null, "Started children cannot supply a final chart");
  observe(reader, "result-child", "completed");
  assert.equal(await reader.readCompletedResult("result-child", scope), finalBody);
  const readsBeforeForeign = resultReads;
  assert.equal(await reader.readCompletedResult("foreign-child", scope), null);
  assert.equal(resultReads, readsBeforeForeign, "Unknown child IDs must be rejected without reading other threads");
  for (const changed of [{ parentThreadId: "other-user" }, { id: "other-child" }, { model: "other-model" },
    { reasoningEffort: "high" }, { forkedFromId: "old-facts" }, { turns: [{ status: "inProgress", items: resultThread.turns[0].items }] },
    { turns: [{ status: "completed", items: [{ type: "agentMessage", phase: "commentary", text: finalBody }] }] }]) {
    returnedThread = { ...resultThread, ...changed };
    assert.equal(await reader.readCompletedResult("result-child", scope), null, "Result reads must recheck native metadata and terminal status");
  }
  returnedThread = resultThread;
  assert.equal(await reader.readCompletedResult("result-child", { ...scope, factGeneration: 2 }), null);
  assert.equal(await reader.readCompletedResult("result-child", { ...scope, revision: 1 }), null);
  let resolveResult;
  let readingResult;
  const resultReading = new Promise((resolve) => { readingResult = resolve; });
  const lateReader = new ChartAgentTracker({ async request(_method, { includeTurns }) {
    if (!includeTurns) return { thread: resultThread };
    readingResult();
    return new Promise((resolve) => { resolveResult = resolve; });
  } });
  observe(lateReader, "result-child", "started");
  observe(lateReader, "result-child", "completed");
  const lateResult = lateReader.readCompletedResult("result-child", scope);
  await resultReading;
  await lateReader.stop();
  resolveResult({ thread: resultThread });
  assert.equal(await lateResult, null, "A late valid child body cannot revive a cancelled scope");
  const log = safeStatus({ status: "chart_agent_started", prompt: "private facts", threadId: "private-id", model: "untrusted" });
  assert.deepEqual(Object.keys(log).sort(), ["at", "status", "transport"]);
  const unknownReference = JSON.stringify({ answer: "保留已核验结论", chart: { type: "validated", id: "00000000-0000-0000-0000-000000000000" } });
  assert.equal(parseAgentResponse(unknownReference).chart, null, "跨请求或不存在的图引用不能发布");
  process.stdout.write("chart agent lifecycle verification passed\n");
})().catch((error) => { process.stderr.write(`${error.stack}\n`); process.exitCode = 1; });
