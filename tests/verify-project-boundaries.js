"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { builtinModules, isBuiltin } = require("node:module");
const { validateSuiteManifest, windowsPowerShellEnvironment } = require("../scripts/run-tests.js");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const BUILTINS = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
// The existing responsibilities in AGENTS.md are enforceable dependency rules.
// Same-layer imports are allowed; lower layers must not import a consumer.
const ALLOWED_LAYERS = {
  config: new Set(["model-policy"]),
  "model-policy": new Set(),
  security: new Set(),
  observability: new Set(["security"]),
  langchain: new Set(),
  xbb: new Set(["security", "observability", "langchain", "chart-contract"]),
  rag: new Set(["security", "observability", "langchain"]),
  codex: new Set(["security", "observability", "langchain", "xbb", "rag", "chart-contract", "model-policy"]),
  wecom: new Set(["config", "security", "observability", "xbb", "rag", "codex"]),
  web: new Set(["config", "security", "codex", "xbb", "model-policy"]),
  "chart-contract": new Set(),
};
const ALLOWED_PACKAGES = {
  langchain: new Set(["@langchain/core/singletons", "langsmith/run_trees", "langsmith/traceable"]),
  xbb: new Set(["sharp", "@langchain/core/tools"]),
  rag: new Set(["@langchain/core/retrievers", "@langchain/core/documents", "@langchain/core/runnables"]),
  codex: new Set(["ws", "@langchain/langgraph", "@langchain/core/output_parsers", "@langchain/core/prompts", "@langchain/core/runnables"]),
  wecom: new Set(["@wecom/aibot-node-sdk", "sharp"]),
  web: new Set(["sharp"]),
};
// Transport may format/render a result and recover orphaned workers at startup.
// It must never compile facts or invoke the business query gateway directly.
const WECOM_XBB_MODULES = new Set([
  "shared/xbb/query-progress.js",
  "shared/xbb/render-chart.js",
  "shared/xbb/chart-primitives.js",
  "shared/xbb/runner-isolation.js",
]);
const CODEX_XBB_MODULES = new Set([
  "shared/xbb/chart-preview.js",
  "shared/xbb/tool-gateway.js",
  "shared/xbb/runner-isolation.js",
  "shared/xbb/model-fact-view.js",
  "shared/xbb/query-tool.js",
  "shared/xbb/langchain-query-tool.js",
  "shared/xbb/fast-query-plan.js",
  "shared/xbb/query-progress.js",
]);
const CHART_MODULES = new Set([
  "skills/xbb-executive-chart/scripts/chart-contract.js",
  "skills/xbb-executive-chart/scripts/chart-findings.js"
]);

function sourceFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(absolute) : /\.(?:js|cjs|mjs)$/.test(entry.name) ? [absolute] : [];
  });
}

function relative(file) {
  return path.relative(PROJECT_ROOT, file).split(path.sep).join("/");
}

function layerOf(file) {
  const name = relative(file);
  if (CHART_MODULES.has(name)) return "chart-contract";
  if (name === "shared/model-policy.js") return "model-policy";
  if (name === "shared/config.js") return "config";
  const match = /^shared\/([^/]+)\//.exec(name);
  assert.ok(match && Object.hasOwn(ALLOWED_LAYERS, match[1]), `Unowned runtime module: ${name}`);
  return match[1];
}

const files = [...sourceFiles(path.join(PROJECT_ROOT, "shared")), ...[...CHART_MODULES].map((file) => path.join(PROJECT_ROOT, file))];
const graph = new Map(files.map((file) => [file, []]));
let dependencies = 0;

for (const file of files) {
  const source = fs.readFileSync(file, "utf8");
  const sourceLayer = layerOf(file);
  // Runtime is CommonJS. Computed imports would hide dependencies from this gate.
  assert.notEqual(path.extname(file), ".mjs", `Add an ESM-aware boundary parser before introducing ESM runtime modules: ${relative(file)}`);
  assert.ok(!/\bimport\s*\(/.test(source), `Dynamic import is not covered by CommonJS boundary checks: ${relative(file)}`);
  const imports = [...source.matchAll(/\brequire\s*\(\s*(["'])([^"']+)\1\s*\)/g)];
  assert.equal(imports.length, [...source.matchAll(/\brequire\s*\(/g)].length, `Computed require is not covered by boundary checks: ${relative(file)}`);
  if (["codex", "wecom", "web", "rag"].includes(sourceLayer)) {
    assert.ok(!/credentials\.json|process\.env\.XBB_(?:API_BASE|API_TOKEN|CORPID)\b/.test(source), `Business credentials bypass the approved runner: ${relative(file)}`);
  }
  for (const [, , specifier] of imports) {
    dependencies += 1;
    if (BUILTINS.has(specifier) || isBuiltin(specifier)) {
      if (["security", "observability", "langchain", "rag", "chart-contract"].includes(sourceLayer)) {
        assert.ok(!/^(?:node:)?(?:https?|http2|net|tls|dgram|child_process|worker_threads)$/.test(specifier), `Foundation layer starts network/process work: ${relative(file)} -> ${specifier}`);
      }
      continue;
    }
    if (!specifier.startsWith(".")) {
      assert.ok(ALLOWED_PACKAGES[sourceLayer]?.has(specifier), `Undeclared external layer dependency: ${relative(file)} -> ${specifier}`);
      continue;
    }
    const target = require.resolve(path.resolve(path.dirname(file), specifier));
    assert.ok(graph.has(target), `Runtime reaches outside its owned modules: ${relative(file)} -> ${relative(target)}`);
    const targetLayer = layerOf(target);
    assert.ok(sourceLayer === targetLayer || ALLOWED_LAYERS[sourceLayer].has(targetLayer), `Layer violation: ${relative(file)} -> ${relative(target)}`);
    if (sourceLayer === "wecom" && targetLayer === "xbb") {
      assert.ok(WECOM_XBB_MODULES.has(relative(target)), `Transport directly invokes business internals: ${relative(file)} -> ${relative(target)}`);
    }
    if (sourceLayer === "codex" && targetLayer === "xbb") {
      assert.ok(CODEX_XBB_MODULES.has(relative(target)), `Agent bypasses its governed business interface: ${relative(file)} -> ${relative(target)}`);
    }
    if (sourceLayer === "web" && targetLayer === "xbb") {
      assert.equal(relative(target), "shared/xbb/render-chart.js", `Web transport directly invokes business internals: ${relative(file)} -> ${relative(target)}`);
    }
    graph.get(file).push(target);
  }
}

const complete = new Set();
function assertAcyclic(file, stack = []) {
  assert.ok(!stack.includes(file), `Runtime dependency cycle: ${[...stack, file].map(relative).join(" -> ")}`);
  if (complete.has(file)) return;
  for (const target of graph.get(file)) assertAcyclic(target, [...stack, file]);
  complete.add(file);
}
for (const file of files) assertAcyclic(file);

const suites = validateSuiteManifest();
const inheritedEnvironment = Object.freeze({
  PSModulePath: "synthetic-core-modules",
  PSMODULEPATH: "synthetic-uppercase-core-modules",
  psmodulepath: "synthetic-lowercase-core-modules",
  PsMoDuLePaTh: "synthetic-mixed-case-core-modules",
  PATH: "synthetic-executable-search-path",
  TEMP: "synthetic-temp",
  TMP: "synthetic-tmp",
  SystemRoot: "synthetic-system-root",
  TEST_FLAG: "preserved",
});
assert.deepEqual(windowsPowerShellEnvironment(inheritedEnvironment), {
  PATH: inheritedEnvironment.PATH,
  TEMP: inheritedEnvironment.TEMP,
  TMP: inheritedEnvironment.TMP,
  SystemRoot: inheritedEnvironment.SystemRoot,
  TEST_FLAG: inheritedEnvironment.TEST_FLAG,
}, "PowerShell 5.1 子进程只移除继承的 PSModulePath，其他环境值保持不变");
assert.equal(inheritedEnvironment.PSModulePath, "synthetic-core-modules", "不得修改 Node 测试父进程环境");
assert.deepEqual(windowsPowerShellEnvironment({ PATH: "unchanged" }), { PATH: "unchanged" });
process.stdout.write(`${JSON.stringify({ success: true, runtimeModules: files.length, dependencies, registeredSuites: suites, cycles: 0 })}\n`);
