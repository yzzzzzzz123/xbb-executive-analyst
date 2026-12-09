"use strict";

const crypto = require("node:crypto");
const { CHART_SCHEMA, validateSpec } = require("../../skills/xbb-executive-chart/scripts/chart-contract.js");
const { sanitizeAgentText } = require("../security/output-sanitizer.js");

const VALIDATED_CHART_REFERENCE_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false, required: ["type", "id"],
  properties: {
    type: { type: "string", enum: ["validated"] },
    id: { type: "string", minLength: 36, maxLength: 36, description: "原样使用本轮validate_xbb_chart返回的图引用，不自行编造。" }
  }
});

const ANSWER_SCHEMA = Object.freeze({
  type: "string", minLength: 1, maxLength: 6000,
  description: "每个问题都必须有可独立阅读的文字答复。有图时仍须完整回答；复杂问题逐项写明结论、关键数字、依据和限制，不能只写见图或图表已生成，也不能以图中文字替代正文。"
});

const WECOM_RESPONSE_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    answer: ANSWER_SCHEMA,
    // Full specs belong only in validate_xbb_chart. Sending that same 43 KiB
    // grammar a second time on every model continuation wastes context and
    // encourages regenerating an already validated chart in the final reply.
    chart: { anyOf: [{ type: "null" }, VALIDATED_CHART_REFERENCE_SCHEMA] }
  },
  required: ["answer", "chart"]
});

const GENERAL_RESPONSE_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    answer: ANSWER_SCHEMA,
    chart: { type: "null" }
  },
  required: ["answer", "chart"]
});

function modelJsonSource(value) {
  // Compatible providers may leave a Markdown envelope around structured JSON,
  // or only its closing fence when native output constraints supply the prefix.
  // Strip that exact envelope only; prose, extra JSON, and malformed JSON still
  // fail closed instead of discarding the original text/chart or asking a model
  // to regenerate an otherwise valid result.
  let source = String(value || "").trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*)\r?\n```$/i.exec(source);
  if (fenced) source = fenced[1].trim();
  else if (source.startsWith("{") && /\r?\n```$/.test(source)) source = source.replace(/\r?\n```$/, "").trim();
  return source;
}

function parseModelJson(value) {
  const source = modelJsonSource(value);
  let parsed;
  try { parsed = JSON.parse(source); } catch { throw new Error("Codex Agent 最终答复不是有效结构化结果。"); }
  return parsed;
}

function isValidatedReference(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && value.type === "validated"
    && Object.keys(value).length === 2 && Object.hasOwn(value, "id")
    && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.id || ""));
}

function recoverQuotedBusinessAnswer(value, options) {
  // Recover only representation damage inside answer, after a strictly parsed
  // chart reference has resolved to a valid artifact owned by this fact/revision.
  // Never repair numbers, chart specs, extra fields, arbitrary prose, or JSON
  // without a current validated chart. No model call or old fact source is used.
  if (typeof options.resolveChart !== "function") return null;
  const source = modelJsonSource(value);
  const prefix = /^\{\s*"answer"\s*:\s*"/.exec(source);
  const delimiters = [...source.matchAll(/",\s*"chart"\s*:/g)];
  if (!prefix || !source.endsWith("}") || delimiters.length !== 1) return null;
  const boundary = delimiters[0];
  if (boundary.index < prefix[0].length) return null;
  try {
    const chart = JSON.parse(source.slice(boundary.index + boundary[0].length, -1).trim());
    if (!isValidatedReference(chart)) return null;
    const resolved = options.resolveChart(chart.id);
    if (!resolved) return null;
    validateSpec(resolved);
    const raw = source.slice(prefix[0].length, boundary.index);
    // An apparent extra property makes the envelope ambiguous. Properly
    // escaped JSON examples still work through the normal strict parser.
    if (/"\s*,\s*"[^"\r\n]+"\s*:/.test(raw) || /"\s*:\s*/.test(raw)) return null;
    const encoded = raw.replace(/\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})|["\u0000-\u001f]/g,
      (token) => token.startsWith("\\") ? token : JSON.stringify(token).slice(1, -1));
    const answer = JSON.parse(`"${encoded}"`);
    if (!answer.trim() || answer.length > ANSWER_SCHEMA.maxLength || Buffer.byteLength(answer, "utf8") > 18000) return null;
    return { answer, chart };
  } catch { return null; }
}

function recoverProseBusinessAnswer(value, options) {
  if (typeof options.resolveChart !== "function") return null;
  const source = String(value || "").trim();
  const tail = /\r?\n```(?:chart|json)[ \t]*\r?\n(\{[^`]*\})\r?\n```$/i.exec(source);
  if (!tail) return null;
  const answer = source.slice(0, tail.index).trim();
  // This is an explicit text + current-artifact envelope, not a general JSON
  // repair or a search for arbitrary references embedded in model prose.
  if (!answer || /^[{[\"]/.test(answer) || answer.includes("```")
      || answer.length > ANSWER_SCHEMA.maxLength || Buffer.byteLength(answer, "utf8") > 18000) return null;
  try {
    const chart = JSON.parse(tail[1]);
    if (!isValidatedReference(chart)) return null;
    const resolved = options.resolveChart(chart.id);
    if (!resolved) return null;
    validateSpec(resolved);
    return { answer, chart };
  } catch { return null; }
}

function parseAgentResponse(value, options = {}) {
  let parsed;
  try { parsed = parseModelJson(value); }
  catch (error) {
    parsed = recoverQuotedBusinessAnswer(value, options) || recoverProseBusinessAnswer(value, options);
    if (!parsed) throw error;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Codex Agent 最终答复结构无效。");
  if (typeof parsed.answer !== "string") throw new Error("Codex Agent 最终答复缺少文字答复。");
  const answer = sanitizeAgentText(parsed.answer, { maxBytes: 18000 });
  if (!answer) throw new Error("Codex Agent 最终答复缺少老板可读结论。");
  const chartCandidate = parsed.chart === null || parsed.chart === undefined
    ? null
    : JSON.parse(JSON.stringify(parsed.chart, (_key, item) => typeof item === "string" ? sanitizeAgentText(item, { maxBytes: 4096 }) : item));
  let chart = null;
  if (chartCandidate) {
    try {
      if (chartCandidate.type === "validated" && !isValidatedReference(chartCandidate)) throw new Error("图引用结构无效。");
      const resolved = chartCandidate.type === "validated" ? options.resolveChart?.(chartCandidate.id) : chartCandidate;
      if (!resolved) throw new Error("已验证图引用失效，请在本轮重新校验。");
      chart = validateSpec(resolved);
    } catch (error) {
      if (typeof options.onChartInvalid === "function") {
        try { options.onChartInvalid(error); } catch {}
      }
    }
  }
  return Object.freeze({ answer, chart });
}

function responseContractHash() {
  return crypto.createHash("sha256").update(JSON.stringify({ general: GENERAL_RESPONSE_SCHEMA, business: WECOM_RESPONSE_SCHEMA }), "utf8").digest("hex");
}

module.exports = { CHART_SCHEMA, GENERAL_RESPONSE_SCHEMA, WECOM_RESPONSE_SCHEMA, parseModelJson, parseAgentResponse, responseContractHash };
