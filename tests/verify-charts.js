"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const sharp = require("sharp");
const { CHART_SCHEMA, validateSpec } = require("../skills/xbb-executive-chart/scripts/chart-contract.js");
const { GENERAL_RESPONSE_SCHEMA, WECOM_RESPONSE_SCHEMA, parseAgentResponse } = require("../shared/codex/response-contract.js");
const { render } = require("../shared/xbb/render-chart.js");
const { VALIDATE_CHART_TOOL, chartRepairSchema, validateChartPreview } = require("../shared/codex/chart-validation-tool.js");
const { createWecomAnswerImage, createWecomChartItem, createWecomEmergencyImage, renderAnswerSvg } = require("../shared/wecom/chart-image.js");
const { PALETTE, contrastText, formatValue, wrap } = require("../shared/xbb/chart-primitives.js");

const common = (type, title, insight) => ({ type, title, subtitle: "2026年9月｜集团｜截至实时刷新时间", insight, note: "" });
const specs = [
  {
    ...common("bar", "公司业绩排名", "华东增长中心业绩领先，华南增长中心位居第二"),
    categories: ["华东增长中心有限公司", "华南增长中心有限公司", "华北企业服务中心", "西南客户成功中心"],
    series: [{ name: "回款", values: [1280000, 960000, 720000, 510000] }],
    valueFormat: "money",
    unit: ""
  },
  {
    ...common("stacked-bar", "公司回款结构", "公司甲总额最高，公司乙的咨询占比更高"),
    categories: ["公司甲", "公司乙", "公司丙"],
    series: [{ name: "课程", values: [80, 50, 45] }, { name: "咨询", values: [20, 30, 15] }, { name: "其他", values: [10, 5, 8] }],
    valueFormat: "money",
    unit: ""
  },
  {
    ...common("line", "近八月集团业绩趋势", "集团业绩在7月达到阶段高点，8月小幅回落"),
    categories: ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月"],
    series: [{ name: "业绩", values: [98, 99, 98.5, 100, 100.5, 100.2, 101, 100.6] }],
    valueFormat: "number",
    unit: "万"
  },
  {
    ...common("donut", "集团收入构成", "课程收入是当前最大的收入来源"),
    items: [{ name: "课程", value: 700000 }, { name: "咨询", value: 300000 }, { name: "门票", value: 120000 }, { name: "商业操盘", value: 80000 }],
    valueFormat: "money",
    unit: "",
    centerLabel: "收入合计"
  },
  {
    ...common("scatter", "商机沉默风险分布", "右上区域同时具备较高金额和较长沉默时间"),
    points: Array.from({ length: 12 }, (_, index) => ({ label: `商机${index + 1}`, x: 2 + index * 2, y: 20 + index * 8, size: 100 + index * 40 })),
    xLabel: "沉默天数",
    yLabel: "预计金额",
    xFormat: "number",
    yFormat: "money",
    xUnit: "天",
    yUnit: ""
  },
  {
    ...common("funnel", "商机阶段推进", "从发现需求到赢单保留了20%的商机"),
    items: [{ name: "发现需求", value: 10 }, { name: "确认需求", value: 7 }, { name: "解决方案", value: 4 }, { name: "赢单", value: 2 }],
    valueFormat: "number",
    unit: "单"
  }
];

const SUPPORTED_SCHEMA_KEYWORDS = new Set([
  "type", "anyOf", "properties", "required", "additionalProperties", "items",
  "enum", "description", "minLength", "maxLength", "minimum", "minItems", "maxItems", "$defs", "$ref"
]);

function assertSupportedOutputSchema(schema, path = "$", root = schema) {
  assert.ok(schema && typeof schema === "object" && !Array.isArray(schema), `${path} 必须是 Schema 对象`);
  for (const key of Object.keys(schema)) {
    assert.ok(SUPPORTED_SCHEMA_KEYWORDS.has(key), `${path} 使用了 Structured Outputs 不支持的关键字 ${key}`);
  }
  if (schema.type === "object") {
    assert.equal(schema.additionalProperties, false, `${path} 必须禁止额外字段`);
    assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort(), `${path} 的所有字段都必须显式 required`);
  }
  if (schema.properties) {
    for (const [name, propertySchema] of Object.entries(schema.properties)) {
      assertSupportedOutputSchema(propertySchema, `${path}.properties.${name}`, root);
    }
  }
  if (schema.items) assertSupportedOutputSchema(schema.items, `${path}.items`, root);
  if (schema.anyOf) schema.anyOf.forEach((variant, index) => assertSupportedOutputSchema(variant, `${path}.anyOf[${index}]`, root));
  if (schema.$ref) {
    assert.match(schema.$ref, /^#\/\$defs\/[a-zA-Z0-9_]+$/);
    assert.ok(root.$defs?.[schema.$ref.slice("#/$defs/".length)], `${path} must resolve locally`);
  }
  for (const [name, definition] of Object.entries(schema.$defs || {})) assertSupportedOutputSchema(definition, `${path}.$defs.${name}`, root);
}

function expandToolSchema(node, root = node) {
  if (Array.isArray(node)) return node.map((value) => expandToolSchema(value, root));
  if (!node || typeof node !== "object") return node;
  if (node.$ref) return expandToolSchema(root.$defs[node.$ref.slice("#/$defs/".length)], root);
  return Object.fromEntries(Object.entries(node).filter(([key]) => key !== "$defs").map(([key, value]) => [key, expandToolSchema(value, root)]));
}

(async () => {
  assertSupportedOutputSchema(WECOM_RESPONSE_SCHEMA);
  assertSupportedOutputSchema(GENERAL_RESPONSE_SCHEMA);
  assertSupportedOutputSchema(VALIDATE_CHART_TOOL.inputSchema);
  assert.deepEqual(expandToolSchema(VALIDATE_CHART_TOOL.inputSchema), {
    type: "object", additionalProperties: false, required: ["spec"], properties: { spec: CHART_SCHEMA }
  }, "Compact tool grammar must preserve every field, type, bound and rejection of the original contract");
  assert.ok(Buffer.byteLength(JSON.stringify(VALIDATE_CHART_TOOL), "utf8") < 20 * 1024, "Repeated chart definitions must stay out of the model critical path");
  assert.ok(Buffer.byteLength(JSON.stringify(WECOM_RESPONSE_SCHEMA), "utf8") < 2048, "Final delivery needs only text and a validated reference");
  assert.deepEqual(WECOM_RESPONSE_SCHEMA.properties.chart.anyOf.map((variant) => variant.type), ["null", "object"]);
  assert.deepEqual(WECOM_RESPONSE_SCHEMA.properties.chart.anyOf[1].properties.type.enum, ["validated"]);
  const delivered = JSON.stringify({ answer: "已核对本轮数据，以下是可独立阅读的分析。", chart: null });
  const expectedDelivery = parseAgentResponse(delivered);
  for (const envelope of ["```json\n" + delivered + "\n```", delivered + "\n```", "```\n" + delivered + "\n```"])
    assert.deepEqual(parseAgentResponse(envelope), expectedDelivery, "Known provider fences must preserve a valid delivery without model retries");
  for (const invalid of [delivered + "\n其他解释\n```", "其他解释\n" + delivered, delivered + "\n{}\n```", delivered.slice(0, -1) + "\n```", delivered + "\n```\ntrailing"])
    assert.throws(() => parseAgentResponse(invalid), /有效结构化结果/, "Unrecognized prose, multiple values and truncated JSON must remain rejected");
  const ownedId = "11111111-1111-4111-8111-111111111111";
  const owned = { type: "validated", id: ownedId };
  const ownership = { resolveChart: (id) => id === ownedId ? specs[0] : null };
  const quotedText = '集团本月表现为"分化"，完整文字仍保留。\n金额与口径保持原样。';
  const malformedQuotes = '{"answer":"' + quotedText + '","chart":' + JSON.stringify(owned) + '}';
  const repaired = parseAgentResponse(malformedQuotes, ownership);
  assert.equal(repaired.answer, quotedText, "Only broken string escaping changes; text, digits and line breaks must be preserved");
  assert.deepEqual(repaired.chart, parseAgentResponse(JSON.stringify({ answer: quotedText, chart: owned }), ownership).chart);
  const mixedEscapes = '{"answer":"原有\\n换行、\\"合法引号\\"与"未转义引号"并存，\\u4e2d文。","chart":' + JSON.stringify(owned) + '}';
  assert.equal(parseAgentResponse(mixedEscapes, ownership).answer, '原有\n换行、"合法引号"与"未转义引号"并存，中文。');
  for (const invalid of [malformedQuotes.replace(ownedId, "22222222-2222-4222-8222-222222222222"),
    malformedQuotes.replace(JSON.stringify(owned), 'null'), malformedQuotes.replace(JSON.stringify(owned), JSON.stringify(specs[0])),
    malformedQuotes.replace(',"chart":', ',"unexpected":"hidden","chart":'), malformedQuotes + '\n{}',
    'prefix\n' + malformedQuotes, malformedQuotes.slice(0, -1), malformedQuotes.replace('集团', '\\x41集团'),
    malformedQuotes.replace(JSON.stringify(owned), JSON.stringify({ ...owned, extra: true }))])
    assert.throws(() => parseAgentResponse(invalid, ownership), /有效结构化结果/, "Ambiguous envelopes, foreign refs, raw specs and extra fields must remain rejected");
  assert.throws(() => parseAgentResponse(malformedQuotes), /有效结构化结果/, "A malformed body cannot recover without current artifact ownership");
  const readableAnswer = '**本月表现分化。**\n\n公司对比、关键数字与必要口径均在正文保留。';
  const readableEnvelope = readableAnswer + '\n\n```chart\n' + JSON.stringify(owned) + '\n```';
  assert.equal(parseAgentResponse(readableEnvelope, ownership).answer, readableAnswer);
  assert.deepEqual(parseAgentResponse(readableEnvelope, ownership).chart, repaired.chart);
  assert.equal(parseAgentResponse(readableEnvelope.replace('```chart', '```json'), ownership).answer, readableAnswer);
  for (const invalid of [readableEnvelope.replace(ownedId, "22222222-2222-4222-8222-222222222222"),
    readableEnvelope.replace(JSON.stringify(owned), JSON.stringify(specs[0])), readableEnvelope + '\nextra',
    readableEnvelope.replace(JSON.stringify(owned), JSON.stringify({ ...owned, extra: true })),
    '```json\n{}\n```\n' + readableEnvelope, '{}\n' + readableEnvelope, '\n```chart\n' + JSON.stringify(owned) + '\n```'])
    assert.throws(() => parseAgentResponse(invalid, ownership), /有效结构化结果/, "Prose envelopes require one unambiguous final owned reference and independent text");
  assert.throws(() => parseAgentResponse(readableEnvelope), /有效结构化结果/);
  assert.equal(CHART_SCHEMA.anyOf.length, 7);
  for (const variant of CHART_SCHEMA.anyOf) {
    assert.equal(variant.type, "object");
    assert.equal(variant.additionalProperties, false);
    assert.deepEqual([...variant.required].sort(), Object.keys(variant.properties).sort());
  }
  const barSchema = CHART_SCHEMA.anyOf.find((variant) => variant.properties.type.enum[0] === "bar");
  assert.ok(barSchema.properties.insight);
  assert.equal(Object.hasOwn(barSchema.properties, "items"), false);

  // One repair response must expose the complete governed shape, without
  // reflecting submitted facts or accepting aliases that caused live retries.
  for (const spec of specs) {
    const guide = chartRepairSchema(spec);
    assert.strictEqual(guide, CHART_SCHEMA.anyOf.find((variant) => variant.properties.type.enum[0] === spec.type));
    assertSupportedOutputSchema(guide);
    assert.deepEqual(guide.properties.findings.items.required, ["relation", "subject", "baseline"]);
    assert.deepEqual(guide.properties.findings.items.properties.subject.required, ["series", "category", "axis"]);
    assert.equal(JSON.stringify(guide).includes(spec.title), false);
  }
  const repairComposite = { type: "composite", title: "private repair title", panels: [specs[2], specs[3]] };
  const compositeGuide = chartRepairSchema({ analysis: "private reasoning", chart: repairComposite });
  assertSupportedOutputSchema(compositeGuide);
  assert.deepEqual(compositeGuide.properties.panels.items.anyOf.map((variant) => variant.properties.type.enum[0]), ["line", "donut"]);
  assert.doesNotMatch(JSON.stringify(compositeGuide), /private repair title|private reasoning/);
  assert.doesNotThrow(() => chartRepairSchema({ type: "composite", panels: {} }));
  assert.strictEqual(chartRepairSchema(null), CHART_SCHEMA);
  assert.strictEqual(chartRepairSchema({ type: "unsupported" }), CHART_SCHEMA);
  assert.deepEqual(chartRepairSchema(JSON.stringify(repairComposite)), compositeGuide,
    "JSON-encoded native tool arguments must receive the same relevant repair grammar");
  const directPreview = await validateChartPreview({ spec: specs[0] });
  const encodedPreview = await validateChartPreview({ spec: JSON.stringify(specs[0]) });
  assert.deepEqual(encodedPreview.spec, directPreview.spec, "Transport decoding must preserve the exact chart and calculations");
  assert.ok(encodedPreview.preview.length > 0);
  await assert.rejects(validateChartPreview({ spec: JSON.stringify({ ...specs[0], unauthorized: true }) }), /不支持字段/,
    "Encoded arguments cannot bypass additional-field validation");
  await assert.rejects(validateChartPreview({ spec: JSON.stringify({ ...specs[0], series: [{ name: "回款", data: [1, 2, 3, 4] }] }) }), /不支持字段/);
  await assert.rejects(validateChartPreview({ spec: JSON.stringify(specs[0]), extra: true }), /不附加其他字段/);
  await assert.rejects(validateChartPreview({ spec: JSON.stringify({ title: "x".repeat(70 * 1024) }) }), /64 KiB/);
  await assert.rejects(validateChartPreview({ spec: "{invalid-json" }));
  await assert.rejects(validateChartPreview({ spec: { ...repairComposite, subtitle: "", note: "", panels: [specs[2], {
    ...specs[3], finding: null, findings: [{ relation: "maximum", subject: { series: "", category: "课程", axis: "value" }, baseline: null }]
  }] } }), /panels\[1\].*findings\[0\].*donut.*difference\/share\/top-share/,
    "Repair diagnostics must identify the failing panel/finding and its allowed relations in one round");
  const invalidItems = { ...specs[3], items: specs[3].items.map(({ name, value }) => ({ label: name, value })) };
  chartRepairSchema(invalidItems);
  assert.throws(() => validateSpec(invalidItems), /label/);
  assert.deepEqual(validateSpec(specs[3]).items, specs[3].items, "修复提示不能改变严格校验或数值");

  for (const spec of specs) {
    const normalized = validateSpec(spec);
    assert.ok(Object.isFrozen(normalized));
    assert.ok(Object.isFrozen(normalized.series || normalized.items || normalized.points));
    const svg = render(spec);
    assert.match(svg, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    assert.match(svg, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.match(svg, new RegExp(spec.title));
    assert.doesNotMatch(svg, /兼容概述/);
    assert.equal(normalized.finding, null);
    assert.notEqual(normalized.insight, spec.insight, "历史自由洞察不能未经计算原样发布");
    assert.doesNotMatch(svg, /关键发现/);
    assert.doesNotMatch(svg, /<(?:script|foreignObject)\b|\b(?:href|xlink:href)\s*=/i);
    assert.doesNotMatch(svg.replace('xmlns="http://www.w3.org/2000/svg"', ""), /https?:\/\//i);
    assert.ok(Buffer.byteLength(svg, "utf8") > 1500);
  }

  const normalizedBar = validateSpec({ ...specs[0], title: "  公司业绩排名  ", categories: [" 公司甲 ", "公司乙"], series: [{ name: " 回款 ", values: [2, 1] }] });
  assert.equal(normalizedBar.title, "公司业绩排名");
  assert.deepEqual(normalizedBar.categories, ["公司甲", "公司乙"]);
  assert.throws(() => { normalizedBar.categories.push("公司丙"); }, TypeError);

  const parsed = parseAgentResponse(JSON.stringify({ answer: " 真实结论。 ", chart: specs[0] }));
  assert.equal(parsed.chart.insight, validateSpec(specs[0]).insight);
  assert.ok(Object.isFrozen(parsed.chart));
  assert.equal(parsed.answer, "真实结论。");
  for (const chart of [null, specs[0]]) {
    for (const answer of [undefined, null, "", "  \n\t", 42, {}, ["文字"], "<think>仅有内部思考</think>"]) {
      assert.throws(() => parseAgentResponse(JSON.stringify({ answer, chart })), /缺少/,
        "有图和无图都必须拒绝缺失、空白或非文字正文");
    }
    const fullAnswer = ["总体：本轮确认的结果与范围。", "趋势：按同一口径比较期间变化。", "排名：说明领先对象、差距与判断依据。", "限制：未取得目标，不判断目标达成。"].join("\n\n");
    assert.equal(parseAgentResponse(JSON.stringify({ answer: fullAnswer, chart })).answer, fullAnswer,
      "解析有图答复时不得缩短或丢弃任何文字分析维度");
  }

  const longTextChart = {
    ...specs[0],
    insight: "🔎".repeat(160),
    note: "口".repeat(170)
  };
  const longTextParsed = parseAgentResponse(JSON.stringify({ answer: "长字段仍保留文字结论。", chart: longTextChart }));
  assert.doesNotMatch(longTextParsed.chart.insight, /兼容概述|图内计算/u);
  assert.doesNotMatch(longTextParsed.chart.insight, /🔎/u);
  assert.equal(Array.from(longTextParsed.chart.note).length, 170);

  let rejectedChartError = null;
  const rejectedChart = parseAgentResponse(JSON.stringify({
    answer: "图表关系错误时仍保留这条真实文字结论。",
    chart: { ...specs[5], items: [{ name: "发现需求", value: 10 }, { name: "确认需求", value: 12 }] }
  }), { onChartInvalid: (error) => { rejectedChartError = error; } });
  assert.match(rejectedChart.answer, /仍保留/);
  assert.equal(rejectedChart.chart, null);
  assert.match(rejectedChartError.message, /非递增/);

  const imageItem = await createWecomChartItem(specs[2]);
  const png = Buffer.from(imageItem.image.base64, "base64");
  const metadata = await sharp(png).metadata();
  assert.equal(imageItem.msgtype, "image");
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(imageItem.image.md5, crypto.createHash("md5").update(png).digest("hex"));
  assert.ok(png.length < 10 * 1024 * 1024);
  assert.equal(metadata.format, "png");
  assert.ok(metadata.width >= 1200 && metadata.height >= 720);

  const summaryImage = await createWecomAnswerImage("集团业绩结论：仅展示已验证文字中的 ¥100，不新增任何数字。<script>不可执行</script>");
  const summaryPng = Buffer.from(summaryImage.item.image.base64, "base64");
  const summaryMetadata = await sharp(summaryPng).metadata();
  assert.equal(summaryImage.kind, "answer-summary");
  assert.equal(summaryMetadata.format, "png");
  assert.ok(summaryMetadata.width >= 1200);
  assert.ok(summaryMetadata.height >= 600, "结论卡随内容调整高度");
  assert.equal(summaryImage.item.image.md5, crypto.createHash("md5").update(summaryPng).digest("hex"));

  const emergencyImage = createWecomEmergencyImage();
  const emergencyPng = Buffer.from(emergencyImage.item.image.base64, "base64");
  const emergencyMetadata = await sharp(emergencyPng).metadata();
  assert.equal(emergencyImage.kind, "safe-placeholder");
  assert.equal(emergencyMetadata.format, "png");
  assert.equal(emergencyMetadata.width, 600);
  assert.equal(emergencyMetadata.height, 240);
  assert.equal(emergencyImage.item.image.md5, crypto.createHash("md5").update(emergencyPng).digest("hex"));

  const percentDonut = {
    ...common("donut", "课程收入占比", "课程收入占70%"),
    items: [{ name: "课程", value: 70 }, { name: "咨询", value: 30 }],
    valueFormat: "percent",
    unit: "",
    centerLabel: "收入占比"
  };
  const percentSvg = render(percentDonut);
  assert.equal((percentSvg.match(/<text\b[^>]*>[^<]*70%/g) || []).length, 1, "数值仅在图例中一份，不增加概括文字");
  assert.doesNotMatch(percentSvg, /70% · 70%/);

  const percentStack = {
    ...specs[1],
    valueFormat: "percent",
    unit: "",
    series: [
      { name: "课程", values: [33.5, 20, 40] },
      { name: "咨询", values: [33.5, 30, 30] },
      { name: "其他", values: [33.5, 50, 30] }
    ]
  };
  const percentStackSvg = render(percentStack);
  assert.match(percentStackSvg, />100%<\/text>/);
  assert.doesNotMatch(percentStackSvg, />125%<\/text>/);

  const contrastStack = render({
    ...specs[1],
    categories: ["公司甲", "公司乙"],
    series: [
      { name: "课程", values: [25, 25] }, { name: "咨询", values: [25, 25] },
      { name: "门票", values: [25, 25] }, { name: "其他", values: [25, 25] }
    ],
    valueFormat: "percent",
    unit: ""
  });
  const luminance = (hex) => {
    const rgb = hex.slice(1).match(/../g).map((v) => parseInt(v, 16) / 255).map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return rgb.reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
  };
  for (const color of PALETTE.slice(0, 4)) {
    const ink = contrastText(color), first = luminance(color), second = luminance(ink);
    assert.ok((Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05) >= 4.5, `段内文字对比度不足 ${color}`);
    assert.ok(contrastStack.includes(`fill="${ink}"`));
  }

  const roundedPercentDonut = render({
    ...percentDonut,
    insight: "三个构成项各约占三分之一",
    items: [{ name: "课程", value: 33.5 }, { name: "咨询", value: 33.5 }, { name: "其他", value: 33.5 }]
  });
  assert.match(roundedPercentDonut, />100%<\/text>/);

  const unsortedBar = render({
    ...specs[0],
    categories: ["较低", "最高", "居中"],
    series: [{ name: "回款", values: [10, 30, 20] }]
  });
  const lowCategory = unsortedBar.indexOf(">较低</text>");
  const highCategory = unsortedBar.indexOf(">最高</text>");
  const middleCategory = unsortedBar.indexOf(">居中</text>");
  assert.match(unsortedBar.slice(lowCategory, highCategory), /data-value="10" data-baseline="0"/);
  assert.match(unsortedBar.slice(highCategory, middleCategory), /data-value="30" data-baseline="0"/);
  const widths = [...unsortedBar.matchAll(/width="([\d.]+)"[^>]+data-value="([\d.]+)" data-baseline="0"/g)].map((m) => Number(m[1]) / Number(m[2]));
  assert.ok(widths.every((w) => Math.abs(w - widths[0]) < 0.001), "条长必须从零开始并使用统一比例尺");

  const denseLine = render({
    ...specs[2],
    categories: Array.from({ length: 30 }, (_, index) => `M${String(index + 1).padStart(2, "0")}`),
    series: [{ name: "业绩", values: Array.from({ length: 30 }, (_, index) => 98 + index / 10) }]
  });
  const labelXs = [...denseLine.matchAll(/<text x="([\d.]+)" y="[\d.]+"[^>]*>M\d{2}<\/text>/g)].map((match) => Number(match[1]));
  assert.ok(labelXs.length >= 2 && labelXs.length <= 9);
  assert.ok(labelXs.slice(1).every((value, index) => value - labelXs[index] >= 80));

  const boundaryScatter = render({
    ...common("scatter", "边界散点", "边界气泡仍完整位于绘图区内"),
    points: [{ label: "右上边界", x: 100, y: 100, size: 100 }, { label: "左下边界", x: 0, y: 0, size: 100 }],
    xLabel: "完成率",
    yLabel: "转化率",
    xFormat: "percent",
    yFormat: "percent",
    xUnit: "",
    yUnit: ""
  });
  const bubbles = [...boundaryScatter.matchAll(/<circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)" fill="#[0-9A-F]+" opacity="0\.85"/g)]
    .map((match) => ({ x: Number(match[1]), y: Number(match[2]), radius: Number(match[3]) }));
  assert.equal(bubbles.length, 2);
  assert.ok(bubbles.every((bubble) => bubble.x - bubble.radius >= 137 && bubble.x + bubble.radius <= 814));
  const verticalGrid = [...boundaryScatter.matchAll(/<line x1="([\d.]+)" y1="([\d.]+)" x2="\1" y2="([\d.]+)"/g)].filter((m) => Number(m[3]) > Number(m[2]) + 300);
  assert.ok(verticalGrid.length > 0);
  assert.ok(bubbles.every((bubble) => bubble.y - bubble.radius >= Number(verticalGrid[0][2]) && bubble.y + bubble.radius <= Number(verticalGrid[0][3])));

  for (const spec of specs) {
    assert.equal(validateSpec(spec).focus, null, "旧规格仍可用");
    const focus = spec.series ? { series: spec.series[0].name, category: spec.categories.at(-1) }
      : { series: "", category: (spec.items || spec.points).at(-1).name || spec.points.at(-1).label };
    const first = spec.series ? { series: spec.series[0].name, category: spec.categories[0] }
      : { series: "", category: (spec.items || spec.points)[0].name || spec.points[0].label };
    const axis = spec.type === "scatter" ? "y" : "value";
    const finding = { relation: "difference", subject: { ...focus, axis }, baseline: { ...first, axis } };
    const normalized = validateSpec({ ...spec, focus, finding });
    assert.deepEqual(normalized.focus, focus);
    assert.ok(Object.isFrozen(normalized.focus));
    assert.doesNotThrow(() => render(normalized));
    assert.throws(() => validateSpec({ ...spec, focus: { ...focus, category: "不存在的重点" } }), /focus.category/);
    assert.throws(() => validateSpec({ ...spec, focus: { ...focus, color: "red" } }), /不支持字段/);
  }
  const focusedBar = render({ ...specs[0], focus: null, finding: { relation: "difference",
    subject: { series: "回款", category: specs[0].categories[3], axis: "value" }, baseline: { series: "回款", category: specs[0].categories[0], axis: "value" } } });
  assert.doesNotMatch(focusedBar, /距最高差/);
  assert.match(focusedBar, /fill="#087F8C" data-value="510000" data-baseline="0"/);
  const percentLine = render({ ...specs[2], categories: ["一月", "二月", "三月", "四月"], series: [{ name: "完成率", values: [40, 50, 55, 70] }], valueFormat: "percent", unit: "", focus: null,
    finding: { relation: "period-change", subject: { series: "完成率", category: "三月", axis: "value" }, baseline: { series: "完成率", category: "二月", axis: "value" } } });
  assert.doesNotMatch(percentLine, /较 二月|关键发现/);
  assert.match(percentLine, /峰值 70%/);

  const preciseMoneyLine = render({ ...specs[2], categories: ["一月", "二月", "三月", "四月"], series: [{ name: "回款", values: [100000000, 100000020, 100000050, 100000100] }], valueFormat: "money", unit: "" });
  const preciseTicks = [...preciseMoneyLine.matchAll(/<text x="121"[^>]*>([^<]+)<\/text>/g)].map((m) => m[1]);
  assert.ok(preciseTicks.length >= 3);
  assert.equal(new Set(preciseTicks).size, preciseTicks.length, "相邻轴刻度不能被万/亿舍入成相同文本");
  const tinyLine = render({ ...specs[2], categories: ["一月", "二月", "三月", "四月"], series: [{ name: "微小值", values: [1e-12, 2e-12, 3e-12, 4e-12] }], unit: "" });
  const tinyTicks = [...tinyLine.matchAll(/<text x="121"[^>]*>([^<]+)<\/text>/g)].map((m) => m[1]);
  assert.equal(new Set(tinyTicks).size, tinyTicks.length);
  assert.ok(tinyTicks.some((v) => v.includes("e-")), "极小数转科学计数法而非舍入成零");
  const zeroLine = render({ ...specs[2], categories: Array.from({ length: 30 }, (_, i) => `M${i + 1}`), series: [{ name: "零值", values: Array(30).fill(0) }], focus: { series: "零值", category: "M2" } });
  assert.doesNotMatch(zeroLine, />峰值 /, "全相等序列不添加额外峰值标签");

  const narrowScatter = render({ ...specs[4], points: [{ label: "甲", x: 10000, y: 10000, size: 100 }, { label: "乙", x: 10001, y: 10001, size: 0 }] });
  const gridXs = [...narrowScatter.matchAll(/<line x1="([\d.]+)" y1="([\d.]+)" x2="([\d.]+)" y2="([\d.]+)"/g)].filter((m) => m[1] === m[3] && m[2] !== m[4]).map((m) => Number(m[1]));
  assert.ok(gridXs.length >= 3 && Math.max(...gridXs) - Math.min(...gridXs) > 400, "补入零点后刻度必须覆盖完整散点坐标域");
  assert.match(narrowScatter, /r="3" fill="none" opacity="0.85"/);
  assert.match(narrowScatter, /空心点：大小指标为 0/);
  const longCenter = render({ ...specs[3], centerLabel: "全部已验证人数".repeat(5), valueFormat: "number", unit: "人" });
  assert.doesNotMatch(longCenter, />收入构成<\/text>/);
  assert.match(longCenter, />合计<\/text>/);
  assert.ok(formatValue(0.0001, "money").includes("1.0e-4"), "真实小数不能被写成零");
  const wrappedEvidence = wrap("从「回款·7月」到「回款·8月」减少11万元，变化率约-7.746%。", 756, 28);
  assert.ok(wrappedEvidence.some((row) => row.includes("约-7.746%")), "带符号百分数不得跨行拆分");
  assert.ok(wrappedEvidence.some((row) => row.includes("「回款·8月」")), "数据引用标签不得拆成不完整身份");
  const mtdLine = render({ ...specs[2], categories: ["7月", "8月", "9月MTD"], series: [{ name: "业绩", values: [142, 131, 56] }] });
  assert.match(mtdLine, /stroke-dasharray="8 7" data-partial-period="true"/u);
  assert.match(mtdLine, /MTD 56万/u);

  const longSummary = renderAnswerSvg(Array.from({ length: 30 }, (_, i) => `第${i + 1}项：已核对文字答复中的内容。`).join("\n"));
  const summaryHeight = Number(longSummary.match(/<svg[^>]*height="(\d+)"/)[1]);
  assert.ok(summaryHeight > 900);
  assert.ok([...longSummary.matchAll(/<text[^>]* y="([\d.]+)"/g)].every((m) => Number(m[1]) < summaryHeight - 15));
  assert.match(longSummary, /…<\/text>/);
  assert.doesNotMatch(renderAnswerSvg("<script>不执行</script>"), /<script>/);

  assert.throws(() => render({ type: "pie", title: "错误类型" }), /type/);
  assert.throws(() => validateSpec({ ...specs[0], color: "red" }), /不支持字段 color/);
  assert.throws(() => validateSpec({ ...specs[0], insight: undefined }), /insight/);
  assert.throws(() => validateSpec({ ...specs[0], series: [{ name: "回款", values: ["2", 1, 0, 0] }] }), /有限数字/);
  assert.throws(() => validateSpec({ ...specs[0], series: [{ name: "回款", values: [-1, 1, 0, 0] }] }), /负数/);
  assert.throws(() => validateSpec({ ...specs[0], valueFormat: "percent", series: [{ name: "占比", values: [101, 1, 0, 0] }] }), /0–100/);
  assert.throws(() => validateSpec({ ...specs[0], categories: ["公司甲", " 公司甲 ", "公司乙", "公司丙"] }), /不能重复/);
  assert.throws(() => validateSpec({ ...specs[5], items: [{ name: "发现需求", value: 10 }, { name: "确认需求", value: 12 }] }), /非递增/);
  assert.throws(() => validateSpec({ ...percentDonut, items: Array.from({ length: 9 }, (_, index) => ({ name: `类别${index}`, value: 1 })) }), /2–8/);
  assert.throws(() => validateSpec({ ...percentDonut, items: [{ name: "课程", value: 70 }, { name: "咨询", value: 20 }] }), /合计必须为 100/);
  assert.throws(() => validateSpec({ ...percentStack, series: [{ name: "课程", values: [70, 50, 40] }, { name: "咨询", values: [20, 50, 60] }] }), /合计必须为 100/);
  assert.throws(() => validateSpec({ ...specs[0], unit: "万" }), /money 格式下必须为空/);
  assert.throws(() => validateSpec({ ...percentDonut, unit: "个百分点" }), /percent 格式下必须为空/);

  const escapedSvg = render({ ...specs[0], title: "<script>不是脚本</script>" });
  assert.doesNotMatch(escapedSvg, /<script>/i);
  assert.match(escapedSvg, /&lt;script&gt;/);

  const composite = { type: "composite", title: "综合经营分析（离线虚构验收）", subtitle: "同范围的总体构成、趋势与公司比较", note: "虚构数据仅用于渲染验收", panels: [specs[3], specs[2], specs[0]] };
  const normalizedComposite = validateSpec(composite);
  assert.deepEqual(validateSpec(normalizedComposite), normalizedComposite);
  assert.equal(parseAgentResponse(JSON.stringify({ answer: "多个维度的结论在文字中。", chart: composite })).chart.panels.length, 3);
  const compositeSvg = render(composite);
  for (const panel of composite.panels) assert.ok(compositeSvg.includes(panel.title));
  assert.doesNotMatch(compositeSvg, /关键发现|兼容概述|图内计算|结论速览/);
  const ids = [...compositeSvg.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length, "子图可访问性 ID 必须唯一");
  const compositeItem = await createWecomChartItem(composite);
  const compositePng = Buffer.from(compositeItem.image.base64, "base64");
  const compositeMetadata = await sharp(compositePng).metadata();
  assert.ok(compositeMetadata.height > metadata.height * 2);
  assert.ok(compositePng.length < 10 * 1024 * 1024);
  assert.throws(() => validateSpec({ ...composite, panels: [specs[0]] }), /2–8/);
  assert.throws(() => validateSpec({ ...composite, panels: Array(9).fill(specs[0]) }), /2–8/);
  assert.throws(() => validateSpec({ ...composite, panels: [composite, specs[0]] }), /嵌套/);
  assert.throws(() => validateSpec({ ...composite, panels: [specs[0], specs[0]] }), /不能重复/);
  assert.throws(() => validateSpec({ ...composite, panels: [specs[0], { ...specs[0], title: "只换了标题" }] }), /不能复制/u);
  const eightPanels = [...specs, { ...specs[0], title: "另一个月份的公司业绩", series: [{ name: "回款", values: [12, 9, 7, 5] }] },
    { ...specs[2], title: "订单数量趋势", series: [{ name: "订单", values: [10, 20, 16, 30, 22, 34, 31, 40] }], unit: "单" }];
  assert.equal(validateSpec({ ...composite, panels: eightPanels }).panels.length, 8);
  const eightItem = await createWecomChartItem({ ...composite, panels: eightPanels });
  const eightPng = Buffer.from(eightItem.image.base64, "base64");
  assert.ok(eightPng.length < 10 * 1024 * 1024, "8个不同子图仍满足企微PNG字节限制");
  const invalidComposite = { ...composite, panels: [specs[0], { ...specs[2], color: "red" }] };
  assert.equal(parseAgentResponse(JSON.stringify({ answer: "保留完整文字", chart: invalidComposite })).chart, null);
  if (process.env.XBB_CHART_PREVIEW_PATH) require("node:fs").writeFileSync(process.env.XBB_CHART_PREVIEW_PATH, compositePng);
  process.stdout.write(`${JSON.stringify({ success: true, chartTypes: [...specs.map((spec) => spec.type), "composite"], schemaVariants: CHART_SCHEMA.anyOf.length, wecomPng: true, png: { width: metadata.width, height: metadata.height } })}\n`);
})().catch((error) => {
  process.stderr.write(`${error.stack}\n`);
  process.exitCode = 1;
});
