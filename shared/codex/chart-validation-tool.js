"use strict";

const crypto = require("node:crypto");
const { CHART_SCHEMA, parseAgentResponse } = require("./response-contract.js");
const { renderChartPreview } = require("../xbb/chart-preview.js");

// Factor repeated subschemas without changing the governed chart contract.
// References resolve at the tool input's root, including inside composite
// panels; the renderer still validates the full, original contract.
function compactChartToolSchema(schema) {
  const children = (node, visit) => {
    const result = { ...node };
    if (node.properties) result.properties = Object.fromEntries(Object.entries(node.properties).map(([key, value]) => [key, visit(value)]));
    if (node.items) result.items = visit(node.items);
    if (node.anyOf) result.anyOf = node.anyOf.map(visit);
    return result;
  };
  const occurrences = new Map();
  const count = (node) => {
    const key = JSON.stringify(node);
    const entry = occurrences.get(key) || { node, count: 0 };
    entry.count += 1;
    occurrences.set(key, entry);
    children(node, (child) => { count(child); return child; });
  };
  count(schema);
  const names = new Map();
  const usedNames = new Set();
  for (const [key, entry] of occurrences) {
    if (entry.count < 2 || Buffer.byteLength(key, "utf8") < 192) continue;
    const properties = entry.node.properties;
    const hint = properties?.type?.enum?.[0] ? `${properties.type.enum[0]}_chart`
      : properties?.relation ? "finding" : properties?.axis ? "data_reference" : "shape";
    let name = hint.replace(/[^a-zA-Z0-9_]/g, "_");
    while (usedNames.has(name)) name = `${hint}_${usedNames.size}`.replace(/[^a-zA-Z0-9_]/g, "_");
    names.set(key, name);
    usedNames.add(name);
  }
  const rewrite = (node, inline = false) => {
    const name = names.get(JSON.stringify(node));
    return name && !inline ? { $ref: `#/$defs/${name}` } : children(node, (child) => rewrite(child));
  };
  const definitions = Object.fromEntries([...names].map(([key, name]) => [name, rewrite(occurrences.get(key).node, true)]));
  const result = rewrite(schema, true);
  const reachable = new Set();
  const collect = (node) => {
    if (node.$ref) {
      const name = node.$ref.slice("#/$defs/".length);
      if (!reachable.has(name)) { reachable.add(name); collect(definitions[name]); }
    }
    children(node, (child) => { collect(child); return child; });
  };
  collect(result);
  if (reachable.size) result.$defs = Object.fromEntries([...reachable].map((name) => [name, definitions[name]]));
  return result;
}

const VALIDATE_CHART_TOOL = Object.freeze({
  type: "function", name: "validate_xbb_chart", deferLoading: false,
  description: "校验完整经营图并返回手机预览。spec直接放图表对象，不要放analysis/coverage外层。composite外层仅含type/title/subtitle/note/panels；focus/finding/findings属于单图或panels内面板。单图items用name/value，focus:null、finding:null，发现放findings数组，每项严格为{relation,subject,baseline}，引用严格为{series,category,axis}，无基准填baseline:null。money的unit为空字符串。不取业务数据。失败时按错误及返回的repairSchema一次修正全部字段。成功后最终chart原样使用validated引用，不再次抄写规格。",
  inputSchema: compactChartToolSchema({ type: "object", additionalProperties: false, required: ["spec"], properties: { spec: CHART_SCHEMA } })
});

const VALIDATE_CHART_FROM_AGENT_TOOL = Object.freeze({
  type: "function", name: "validate_xbb_chart_from_agent", deferLoading: false,
  description: "优先用此工具校验本轮已完成xbb_chart子Agent的原始图表，避免重新抄写整份规格。传原生子Agent的thread ID（spawn_agent返回的ID），不是父Thread。服务器只读取当前授权、事实和修正版本内的该子任务，并执行完整图表及手机预览校验；不查询CRM。成功后最终chart使用返回的validated引用。源结果不可读时不要重复调用，改用validate_xbb_chart提交完整spec；有字段或关系错误时按错误修正后用完整spec校验。",
  inputSchema: { type: "object", additionalProperties: false, required: ["agentThreadId"], properties: {
    agentThreadId: { type: "string", minLength: 1, maxLength: 128 }
  } }
});

// Use the governed schema itself in repair responses. Returning the relevant
// variants makes all required fields visible in one round without relaxing
// validation, guessing references, changing facts or copying another contract.
function chartRepairSchema(spec) {
  // Some compatible native tool transports JSON-encode complex arguments.
  // Decode one representation layer, then keep all original chart checks.
  let submitted;
  try { submitted = typeof spec === "string" ? JSON.parse(spec) : spec; } catch { submitted = null; }
  submitted = submitted && typeof submitted === "object" && !Array.isArray(submitted) ? submitted : {};
  const candidate = submitted.type ? submitted : submitted.chart || submitted;
  const type = candidate.type;
  const variants = CHART_SCHEMA.anyOf;
  const selected = variants.find((variant) => variant.properties.type.enum.includes(type));
  if (!selected) return CHART_SCHEMA;
  if (type !== "composite") return selected;
  const panelTypes = new Set((Array.isArray(candidate.panels) ? candidate.panels : []).map((panel) => panel?.type));
  const panels = variants.filter((variant) => panelTypes.has(variant.properties.type.enum[0])
    && variant.properties.type.enum[0] !== "composite");
  return panels.length ? { ...selected, properties: { ...selected.properties,
    panels: { ...selected.properties.panels, items: { anyOf: panels } } } } : selected;
}

async function validateChartPreview(args) {
  if (!args || Object.keys(args).some((key) => key !== "spec") || Buffer.byteLength(JSON.stringify(args), "utf8") > 64 * 1024) throw new Error("请提交64 KiB以内的完整spec，不附加其他字段。");
  const spec = typeof args.spec === "string" ? JSON.parse(args.spec) : args.spec;
  let invalid;
  const result = parseAgentResponse(JSON.stringify({ answer: "图表规格校验", chart: spec }), { onChartInvalid: (error) => { invalid = error; } });
  if (!result.chart) throw invalid || new Error("缺少可验证图表规格。");
  const preview = await renderChartPreview(result.chart);
  const panels = result.chart.type === "composite" ? result.chart.panels : [result.chart];
  return { id: crypto.randomUUID(), spec: result.chart, preview,
    panelCount: panels.length, findingCount: panels.reduce((sum, panel) => sum + (panel.findings?.length || 0), 0) };
}

module.exports = { VALIDATE_CHART_TOOL, VALIDATE_CHART_FROM_AGENT_TOOL, chartRepairSchema, validateChartPreview };
