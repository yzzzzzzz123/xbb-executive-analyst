"use strict";

const assert = require("node:assert/strict");
const { createRequestMetrics, safeRequestMetrics, summarizeTimings } = require("../shared/observability/request-metrics.js");
const { safeStatus } = require("../shared/wecom/status-writer.js");
const { createLongConnectionHandler, createProgressPublisher, operationalFailure, retryTransient } = require("../shared/wecom/long-connection-handler.js");
const { AgentTurnFailureError } = require("../shared/codex/persistent-agent.js");
const { withinBudget, DeliveryTimeoutError } = require("../shared/wecom/delivery-budget.js");
const { formatQueryProgress } = require("../shared/xbb/query-progress.js");

const tick = () => new Promise((resolve) => setImmediate(resolve));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };

function fixture(id) {
  return { headers: { req_id: `offline-${id}` }, body: {
    msgid: `offline-${id}`, chattype: "single", from: { userid: "offline-test" },
    msgtype: "text", text: { content: "集团业绩" }
  } };
}

// Synthetic transport fixtures only: no model, query, network or real message.
async function runDeliveryChecks() {
  const image = { item: { msgtype: "image", image: { base64: "offline-fixture", md5: "offline-fixture" } }, buffer: Buffer.from("fixture") };
  const policy = { schemaVersion: "1.0", users: { "offline-test": { scope: "all" } } };
  const answer = "离线测试结论：不是经营数据。";
  const statuses = [];
  const replies = [];
  const uploadStarted = deferred();
  const upload = deferred();
  let uploads = 0;
  let mediaSends = 0;
  const options = {
    policy, statusWriter: (value) => statuses.push(safeStatus(value)),
    agent: { answer: async ({ onTiming }) => {
      onTiming?.({ stage: "completed", queueWaitMs: 4, runMs: 8 });
      return { answer, chart: { type: "bar" }, routeMode: "xbb" };
    } },
    chartRenderer: async () => image, answerRenderer: async () => image, emergencyImageFactory: () => image,
    progressDrainBudgetMs: 20, replyBudgetMs: 80, renderBudgetMs: 20, uploadBudgetMs: 25, mediaDeliveryBudgetMs: 20
  };
  const client = {
    replyStream: async (_, __, content, finish, items) => { const value = { content, finish, items }; replies.push(value); return value; },
    uploadMedia: () => { uploads += 1; uploadStarted.resolve(); return upload.promise; },
    sendMediaMessage: async () => { mediaSends += 1; }
  };
  const handler = createLongConnectionHandler(options);
  const pending = handler.handleMessage(fixture("slow-upload"), client);
  await uploadStarted.promise;
  assert.ok(replies.some((value) => !value.finish && value.content.startsWith(answer)), "upload 未完成时结论已可读");
  assert.equal(replies.some((value) => value.finish), false);
  await pending;
  assert.deepEqual(replies.at(-1).items, [image.item], "upload 预算耗尽必须内嵌图");
  assert.equal(uploads, 1, "默认不重复全量上传");
  upload.resolve({ media_id: "late-offline-id" });
  await tick();
  assert.equal(mediaSends, 0, "超时上传的迟到结果不得再发独立媒体");
  const measured = statuses.filter((value) => value.status === "request_measured");
  assert.equal(measured.length, 1);
  assert.equal(measured[0].outcome, "degraded");
  assert.equal(measured[0].imageDelivery, "inline");
  assert.equal(measured[0].timings.queryQueueMs, 4);
  assert.equal(measured[0].timings.queryRunMs, 8);
  assert.ok(measured[0].timings.answerVisibleMs < measured[0].timings.totalMs);
  assert.doesNotMatch(JSON.stringify(measured), /offline-test|集团|离线测试结论|slow-upload|late-offline/);
  const metricsBeforeReplay = measured.length;
  await handler.handleMessage(fixture("slow-upload"), client);
  assert.equal(statuses.filter((value) => value.status === "request_measured").length, metricsBeforeReplay, "重放不重复计入新请求");

  const blocked = deferred();
  const sentProgress = [];
  const publisher = createProgressPublisher({ deliver: (content) => { sentProgress.push(content); return blocked.promise; }, updateState: () => {}, drainBudgetMs: 10 });
  publisher.publish("in flight");
  publisher.publish("obsolete pending");
  assert.equal(await publisher.close(), false, "未决进度必须有界关闭");
  publisher.publish("late update");
  blocked.resolve();
  await tick();
  assert.deepEqual(sentProgress, ["in flight"], "关闭后不能发送旧 pending 或迟到进度");

  const stalledStatuses = [];
  const stalledReplies = [];
  const stalled = deferred();
  const stalledHandler = createLongConnectionHandler({ ...options, statusWriter: (value) => stalledStatuses.push(safeStatus(value)), agent: {
    answer: async ({ onProgress }) => { onProgress("测试进度"); onProgress("旧的待发送进度"); return { answer, chart: null, routeMode: "general" }; }
  } });
  await stalledHandler.handleMessage(fixture("stalled-progress"), {
    replyStream: async (_, __, content, finish) => {
      stalledReplies.push({ content, finish });
      if (content === "测试进度") await stalled.promise;
    }
  });
  assert.equal(stalledReplies.at(-1).content, answer);
  assert.equal(stalledReplies.at(-1).finish, true);
  stalled.resolve();
  await tick();
  assert.equal(stalledReplies.some((value) => value.content === "旧的待发送进度"), false);
  assert.equal(stalledStatuses.at(-1).status, "request_measured");

  const renderReplies = [];
  const renderStatuses = [];
  await createLongConnectionHandler({ ...options, chartRenderer: () => new Promise(() => {}),
    statusWriter: (value) => renderStatuses.push(safeStatus(value))
  }).handleMessage(fixture("stalled-render"), { replyStream: async (_, __, content, finish, items) => { renderReplies.push({ content, finish, items }); } });
  assert.match(renderReplies.at(-1).content, /图表暂未生成/);
  assert.deepEqual(renderReplies.at(-1).items, [], "渲染超时只保留文字，不能用文字图片替代");
  assert.equal(renderStatuses.at(-1).outcome, "degraded");

  const failedStatuses = [];
  await assert.rejects(createLongConnectionHandler({ ...options, statusWriter: (value) => failedStatuses.push(safeStatus(value)) })
    .handleMessage(fixture("first-reply-failed"), { replyStream: async () => { throw new Error("offline failure"); } }), /offline failure/);
  assert.equal(failedStatuses.at(-1).outcome, "failed");
  assert.equal(Object.hasOwn(failedStatuses.at(-1).timings, "answerVisibleMs"), false);
  return { synthetic: true, checks: 23, samples: [...measured, ...stalledStatuses, ...renderStatuses].filter((value) => value.status === "request_measured") };
}

async function runFailureRouteChecks() {
  const cases = [
    { name: "business-plain-error", question: "集团9月商机质量", error: new Error("PRIVATE raw failure"), route: "xbb", message: /经营分析未完成/ },
    { name: "general-plain-error", question: "解释二分查找", error: new Error("PRIVATE raw failure"), route: "general", message: /本轮回答未完成/ },
    { name: "business-runner-fatal", question: "集团9月商机质量", error: Object.assign(new Error("PRIVATE process details"), { fatalCode: "runner_isolation_failed" }), route: "xbb", message: /本次经营分析已停止：后台查询的运行环境校验未通过/ },
    { name: "business-unconfirmed-fatal", question: "集团9月商机质量", error: Object.assign(new Error("PRIVATE process details"), { fatalCode: "runner_process_unconfirmed" }), route: "xbb", message: /未能确认安全结束/ },
    { name: "business-gateway-fatal", question: "集团9月商机质量", error: Object.assign(new Error("PRIVATE process details"), { fatalCode: "runner_gateway_closed" }), route: "xbb", message: /后台查询服务已进入安全保护/ },
    { name: "general-model-fatal", question: "解释二分查找", error: Object.assign(new Error("PRIVATE token details"), { fatalCode: "app_server_disconnected" }), route: "general", message: /本轮回答已停止：与模型服务的连接已断开/ },
    { name: "general-shared-runner-fatal", question: "解释二分查找", error: Object.assign(new Error("PRIVATE process details"), { fatalCode: "runner_isolation_failed" }), route: "general", message: /本轮回答已停止：后台查询的运行环境校验未通过/ },
    { name: "unknown-fatal-code", question: "集团9月商机质量", error: Object.assign(new Error("PRIVATE error body"), { fatalCode: "PRIVATE invalid classification" }), route: "xbb", message: /经营分析未完成/ },
    { name: "business-explicit-error-route", question: "解释二分查找", error: Object.assign(new Error("PRIVATE error body"), { routeMode: "xbb", fatalCode: "runner_isolation_failed" }), route: "xbb", message: /本次经营分析已停止/ },
    { name: "general-explicit-error-route", question: "集团9月商机质量", error: Object.assign(new Error("PRIVATE error body"), { routeMode: "general", fatalCode: "app_server_disconnected" }), route: "general", message: /本轮回答已停止/ },
    { name: "wrapped-fatal", question: "集团9月商机质量", error: new AgentTurnFailureError("PRIVATE wrapper", "xbb", { cause: Object.assign(new Error("PRIVATE inner"), { fatalCode: "runner_isolation_failed" }) }), route: "xbb", message: /运行环境校验未通过/ }
  ];
  for (const item of cases) {
    const replies = [];
    const statuses = [];
    const message = fixture(item.name);
    message.body.text.content = item.question;
    await createLongConnectionHandler({
      policy: { schemaVersion: "1.0", users: { "offline-test": { scope: "all" } } },
      agent: { answer: async () => { throw item.error; } },
      statusWriter: (value) => statuses.push(safeStatus(value))
    }).handleMessage(message, {
      replyStream: async (_frame, _streamId, content, finish) => { replies.push({ content, finish }); }
    });
    const final = replies.at(-1);
    assert.equal(final.finish, true, item.name);
    assert.match(final.content, item.message, item.name);
    assert.doesNotMatch(final.content, /PRIVATE|通用推理链路|可直接继续|可以继续原问题|可原样继续/, item.name);
    assert.match(final.content, /完整/, "恢复后必须要求完整问题，不能承诺丢失的上下文仍可继续");
    if (item.route === "general") assert.doesNotMatch(final.content, /经营分析|公司、期间/);
    const measured = statuses.find((value) => value.status === "request_measured");
    assert.equal(measured.routeMode, item.route, item.name);
    assert.equal(measured.outcome, "failed", item.name);
    assert.ok(statuses.some((value) => value.status === "reply_completed"), item.name);
  }
  assert.match(operationalFailure(Object.assign(new Error("PRIVATE"), { fatalCode: "unknown" }), "xbb"), /后台服务发生异常/);
  assert.doesNotMatch(operationalFailure(new Error("PRIVATE"), "xbb"), /服务正在恢复|已清理失效/,
    "没有 fatal 依据的普通异常不得声称已经重启或清理会话");
  return cases.length + 2;
}

async function run() {
  let now = 10;
  const metrics = createRequestMetrics({ now: () => now });
  now = 20;
  metrics.mark("firstReplyMs");
  await metrics.measure("analysisMs", async () => { now = 40; });
  now = 45;
  metrics.mark("answerReadyMs");
  const result = metrics.finish({ routeMode: "general", outcome: "success", imageDelivery: "none" });
  assert.deepEqual(result.timings, { firstReplyMs: 10, analysisMs: 20, answerReadyMs: 35, totalMs: 35 });
  assert.equal(metrics.finish({}), null, "同请求指标只发一次");
  let modelNow = 0;
  const modelMetrics = createRequestMetrics({ now: () => modelNow });
  modelNow = 8;
  modelMetrics.addQueryTiming({ stage: "model_first_delta", elapsedMs: 3, text: "PRIVATE" });
  modelNow = 12;
  modelMetrics.addQueryTiming({ stage: "model_first_delta", elapsedMs: 999 });
  modelMetrics.addQueryTiming({ stage: "answer_preview_ready", elapsedMs: NaN });
  modelNow = 15;
  modelMetrics.addQueryTiming({ stage: "answer_preview_ready", elapsedMs: 10 });
  modelNow = 20;
  modelMetrics.markFirst("answerPreviewVisibleMs");
  modelNow = 30;
  modelMetrics.markFirst("answerPreviewVisibleMs");
  const modelMeasurement = modelMetrics.finish({});
  assert.deepEqual(modelMeasurement.timings, { modelFirstDeltaMs: 8, answerPreviewReadyMs: 15, answerPreviewVisibleMs: 20, totalMs: 30 });
  assert.doesNotMatch(JSON.stringify(modelMeasurement), /PRIVATE|text/);
  const queryMetrics = createRequestMetrics();
  queryMetrics.addQueryTiming({ stage: "session_started", queueWaitMs: 15 });
  queryMetrics.addQueryTiming({ stage: "session_started", queueWaitMs: 999 });
  queryMetrics.addQueryTiming({ stage: "started", queueWaitMs: 99, runMs: 0 });
  queryMetrics.addQueryTiming({ stage: "completed", queueWaitMs: 10, runMs: 20, question: "PRIVATE" });
  queryMetrics.addQueryTiming({ stage: "completed", queueWaitMs: 2, runMs: 8 });
  const measuredQuery = queryMetrics.finish({});
  assert.equal(measuredQuery.timings.sessionQueueMs, 15, "会话排队单独且只计一次");
  assert.equal(measuredQuery.timings.queryQueueMs, 12);
  assert.equal(measuredQuery.timings.queryRunMs, 28);
  assert.doesNotMatch(JSON.stringify(measuredQuery), /PRIVATE|question/);
  const clean = safeRequestMetrics({ ...result, question: "SECRET", userId: "SECRET", timings: { ...result.timings, token: "SECRET", uploadMs: Infinity, renderMs: -1, mediaDeliveryMs: "SECRET" } });
  assert.doesNotMatch(JSON.stringify(clean), /SECRET|token|uploadMs|renderMs|mediaDeliveryMs/);
  assert.equal(Object.hasOwn(safeStatus({ status: "request_measured", requestTrace: "user-id", routeMode: "SECRET" }), "requestTrace"), false);
  assert.equal(Object.hasOwn(safeRequestMetrics({ requestTrace: { secret: "PRIVATE", toString: () => "a".repeat(32) } }), "requestTrace"), false);
  assert.equal(safeRequestMetrics({ failureClass: "deadline_exceeded" }).failureClass, "deadline_exceeded");
  assert.equal(Object.hasOwn(safeRequestMetrics({ failureClass: "PRIVATE" }), "failureClass"), false);
  assert.notEqual(createRequestMetrics().finish({}).requestTrace, result.requestTrace);
  assert.deepEqual(summarizeTimings([{ timings: { totalMs: 10 } }, { timings: { totalMs: 30 } }]).totalMs, { count: 2, p50: 10, p95: 30, max: 30 });
  await assert.rejects(withinBudget(() => new Promise(() => {}), 5), DeliveryTimeoutError);
  await assert.rejects(withinBudget(() => wait(1), Infinity), /预算/);
  let lateAttempts = 0;
  await assert.rejects(withinBudget((isOpen) => retryTransient(async () => { lateAttempts += 1; throw new Error("offline transient"); }, {
    attempts: 3, canAttempt: isOpen, wait: () => wait(20)
  }), 5), DeliveryTimeoutError);
  await wait(25);
  assert.equal(lateAttempts, 1, "budget 到期时等待中的重试不得再开始");
  assert.match(formatQueryProgress({ months: ["2026-09"] }, { stage: "queued" }, {}), /尚未开始/);
  assert.match(formatQueryProgress({}, { stage: "query_started" }, {}), /已进入/);
  for (const stage of ["aggregate_completed", "output_ready", "validating"]) {
    const singleMonth = formatQueryProgress({ months: ["2026-09"] }, { stage }, {});
    assert.match(singleMonth, /本月数据汇总已完成/);
    assert.doesNotMatch(singleMonth, /跨月/);
    assert.match(formatQueryProgress({ months: ["2026-08", "2026-09"] }, { stage }, {}), /跨月汇总已完成/);
  }
  const delivery = await runDeliveryChecks();
  const failureRoutes = await runFailureRouteChecks();
  process.stdout.write(`${JSON.stringify({ success: true, checks: delivery.checks + 11, failureRoutes, synthetic: true })}\n`);
}

if (require.main === module) run().catch((error) => { process.stderr.write(`${error.stack}\n`); process.exitCode = 1; });
module.exports = { runDeliveryChecks };
