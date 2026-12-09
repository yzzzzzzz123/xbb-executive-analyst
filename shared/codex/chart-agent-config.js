"use strict";

const fs = require("node:fs");
const path = require("node:path");

const CHART_AGENT_MODEL = "deepseek-v4-1-flash";
const CHART_AGENT_EFFORT = "low";
const CHART_AGENT_CONFIG = Object.freeze({
  "features.multi_agent": true,
  "features.multi_agent_v2": false,
  "agents.enabled": true,
  "agents.xbb_chart.description": "经营图分析与校验，仅使用父 Agent 本轮授权事实。",
  "agents.xbb_chart.config_file": path.resolve(__dirname, "../../.codex/agents/xbb-chart.toml"),
  "agents.max_concurrent_threads_per_session": 1,
  "agents.default_subagent_model": CHART_AGENT_MODEL,
  "agents.default_subagent_reasoning_effort": CHART_AGENT_EFFORT
});

function chartAgentContract(projectRoot) {
  return fs.readFileSync(path.join(projectRoot, ".codex", "agents", "xbb-chart.toml"), "utf8");
}

module.exports = { CHART_AGENT_MODEL, CHART_AGENT_EFFORT, CHART_AGENT_CONFIG, chartAgentContract };
