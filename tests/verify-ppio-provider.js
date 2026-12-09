"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "../shared/codex/model-provider.js"), "utf8");
const fixture = { provider: "zimaocloud", model: "deepseek-v4-1-flash", base_url: "https://aiclub.zimaocloud.com/model/openApi/v1",
  codex_command: "/opt/codex/bin/codex", api_key: "sk_fixture_for_provider_contract_only" };
let calls = 0;
function load(changes = {}, info = {}) {
  const module = { exports: {} };
  vm.runInNewContext(source, { module, exports: module.exports, __dirname,
    process: { platform: "linux", getuid: () => 1000, env: {} },
    require(name) {
      if (name === "node:fs") return {
        lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false, nlink: 1, uid: 1000, mode: 0o600, ...info }),
        realpathSync: (p) => path.resolve(p),
        readFileSync: () => JSON.stringify({ ...fixture, ...changes }),
        existsSync: () => true,
      };
      if (name === "node:http") return { get: () => { calls++; throw new Error("No network allowed"); } };
      if (name === "node:child_process") return { spawn: () => { calls++; throw new Error("No process allowed"); } };
      if (name === "../model-policy.js") return require("../shared/model-policy.js");
      return require(name);
    }, setTimeout, clearTimeout });
  return module.exports;
}
(async () => {
  const provider = load();
  assert.equal(provider.providerToken(), fixture.api_key);
  const args = Array.from(provider.providerArguments()).join(" ");
  assert(args.includes('model_providers.ppio.base_url="https://aiclub.zimaocloud.com/model/openApi/v1"'));
  assert(args.includes('model_providers.ppio.env_key="PPIO_API_KEY"'));
  assert(args.includes('"PPIO_API_KEY","*PROXY*","*proxy*"'));
  const env = provider.applyProviderEnvironment({ PATH: "fixture", HTTPS_PROXY: "http://proxy.invalid", http_proxy: "http://proxy.invalid" }, { inferenceProvider: "ppio" });
  assert.equal(env.PPIO_API_KEY, fixture.api_key);
  assert.equal(env.HTTPS_PROXY, undefined);
  assert.equal(env.http_proxy, undefined);
  assert.equal(env.PATH, "fixture");
  await provider.ensureProviderTransport({ inferenceProvider: "ppio" });
  assert.equal(calls, 0);
  for (const info of [{ mode: 0o644 }, { uid: 1001 }, { nlink: 2 }, { isSymbolicLink: () => true }]) {
    assert.throws(() => load({}, info).readProviderProfile());
  }
  for (const change of [{ model: "different" }, { base_url: "https://untrusted.invalid" }, { codex_command: "/tmp/untrusted" }, { api_key: "invalid" }]) {
    assert.throws(() => load(change).providerToken());
  }
  console.log(JSON.stringify({ success: true, platform: "linux", networkCalls: calls, privateFileGuards: 4, invalidProfilesRejected: 4 }));
})().catch((error) => { console.error(error); process.exitCode = 1; });
