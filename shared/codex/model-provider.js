"use strict";

const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const { PPIO_MODEL, PPIO_EFFORT } = require("../model-policy.js");
const TRANSPORT_URL = "http://127.0.0.1:18882/ppio/xbb/v1";
const HEALTH_URL = "http://127.0.0.1:18882/healthz";
const DIRECT_URL = "https://aiclub.zimaocloud.com/model/openApi/v1";

function readProviderProfile(config = {}) {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const profilePath = config.ppioProfilePath || (process.platform === "win32"
    ? path.join(local, "Codex", "xbb-executive-analyst", "model-provider.json")
    : "/srv/state/xbb/model-provider.json");
  let profile;
  try {
    if (process.platform !== "win32") {
      const info = fs.lstatSync(profilePath);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.uid !== process.getuid() ||
          (info.mode & 0o077) || fs.realpathSync(profilePath) !== path.resolve(profilePath)) throw new Error();
    }
    profile = JSON.parse(fs.readFileSync(profilePath, "utf8").replace(/^\uFEFF/, ""));
  }
  catch { throw new Error("请先配置销帮帮的紫猫云 DeepSeek V4.1 Flash 连接。"); }
  const validEndpoint = process.platform === "win32"
    ? profile.transport_url === TRANSPORT_URL && profile.transport_health === HEALTH_URL
    : profile.base_url === DIRECT_URL && profile.codex_command === "/opt/codex/bin/codex";
  if (profile.provider !== "zimaocloud" || profile.model !== PPIO_MODEL || !validEndpoint) {
    throw new Error("销帮帮仅支持已配置的紫猫云 DeepSeek V4.1 Flash。");
  }
  return profile;
}

function providerToken(config = {}) {
  const profile = readProviderProfile(config);
  if (process.platform !== "win32") {
    if (!/^[!-~]{16,2048}$/.test(profile.api_key || "")) throw new Error("紫猫云应用密钥未配置。");
    return profile.api_key;
  }
  if (!/^[A-Za-z0-9+/=]+$/.test(profile.protected_token || "")) throw new Error("紫猫云应用令牌未配置。");
  const script = "Add-Type -AssemblyName System.Security; $encoded=[Console]::In.ReadToEnd().Trim(); $bytes=[Convert]::FromBase64String($encoded); $clear=[System.Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Text.Encoding]::UTF8.GetString($clear))";
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "psmodulepath"));
  const result = spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    input: profile.protected_token, encoding: "utf8", windowsHide: true, timeout: 10000,
    env: environment, stdio: ["pipe", "pipe", "pipe"], maxBuffer: 8192,
  });
  if (result.error || result.status !== 0 || !/^[a-f0-9]{64}$/.test(result.stdout || "")) {
    throw new Error("无法读取当前 Windows 用户的紫猫云应用令牌。");
  }
  return result.stdout;
}

function providerArguments() {
  const windows = process.platform === "win32";
  return [
    `model=${JSON.stringify(PPIO_MODEL)}`, 'model_provider="ppio"',
    'model_providers.ppio.name="ZiMaoCloud"',
    `model_providers.ppio.base_url=${JSON.stringify(windows ? TRANSPORT_URL : DIRECT_URL)}`,
    `model_providers.ppio.env_key=${JSON.stringify(windows ? "PPIO_TRANSPORT_TOKEN" : "PPIO_API_KEY")}`,
    'model_providers.ppio.wire_api="responses"',
    'model_providers.ppio.requires_openai_auth=false',
    'model_providers.ppio.supports_websockets=false',
    `model_catalog_json=${JSON.stringify(path.join(__dirname, "ppio-models.json"))}`,
    'shell_environment_policy.exclude=["PPIO_TRANSPORT_TOKEN","PPIO_API_KEY","*PROXY*","*proxy*"]',
  ].flatMap((value) => ["-c", value]);
}

function applyProviderEnvironment(environment, config = {}) {
  if (config.inferenceProvider !== "ppio") return environment;
  if (process.platform !== "win32") {
    const clean = Object.fromEntries(Object.entries(environment).filter(([key]) => !/proxy/i.test(key)));
    return { ...clean, PPIO_API_KEY: providerToken(config),
      NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1" };
  }
  return { ...environment, PPIO_TRANSPORT_TOKEN: providerToken(config),
    NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1" };
}

function transportReady() {
  return new Promise((resolve) => {
    const request = http.get(HEALTH_URL, { timeout: 1000 }, (response) => {
      let data = "";
      response.on("data", (chunk) => { if (data.length < 4096) data += chunk; });
      response.on("end", () => {
        try { const value = JSON.parse(data); resolve(response.statusCode === 200 && value.project === "qianfan-native-ppio-transport" && value.model === PPIO_MODEL); }
        catch { resolve(false); }
      });
    });
    request.on("error", () => resolve(false));
    request.on("timeout", () => request.destroy());
  });
}

let starting = null;
async function ensureProviderTransport(config = {}) {
  if (config.inferenceProvider !== "ppio") return;
  if (process.platform !== "win32") {
    // Linux uses the app-owned provider directly; it has no Windows DPAPI bridge.
    providerToken(config);
    return;
  }
  if (await transportReady()) return;
  if (starting) return starting;
  starting = (async () => {
    const profile = readProviderProfile(config);
    if (!path.isAbsolute(profile.python || "") || !path.isAbsolute(profile.transport_launcher || "") ||
        path.basename(profile.transport_launcher) !== "local_ppio_transport.py" ||
        !fs.existsSync(profile.python) || !fs.existsSync(profile.transport_launcher)) {
      throw new Error("紫猫云本机连接入口配置无效。");
    }
    const child = spawn(profile.python, [profile.transport_launcher, "--runtime", profile.transport_runtime], {
      detached: true, windowsHide: true, shell: false, stdio: "ignore",
    });
    let startupError = null;
    child.on("error", (error) => { startupError = error; });
    child.unref();
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (startupError) break;
      if (await transportReady()) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error("紫猫云本机连接暂不可用，请联系管理员。");
  })();
  try { await starting; } finally { starting = null; }
}

module.exports = { PPIO_MODEL, PPIO_EFFORT, readProviderProfile, providerToken,
  providerArguments, applyProviderEnvironment, ensureProviderTransport, transportReady };
