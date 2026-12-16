import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CPA_LABEL,
  classifyGatewayModel,
  listGatewayModels,
  readStrictKeyFile,
  writeAntigravityGatewayProfile,
  writeOpenAiGatewayClientConfig,
} from "../src/index.js";

async function main(): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), "cotal-model-gateway-smoke-"));
  try {
    // 1. Strict 0600 key enforcement
    const badKey = join(tmp, "bad-key");
    writeFileSync(badKey, "ecpa_test_123\n", { mode: 0o644 });
    chmodSync(badKey, 0o644);
    assert.throws(() => readStrictKeyFile(badKey), /mode 0600/);

    const goodKey = join(tmp, "ecpa-key");
    writeFileSync(goodKey, "ecpa_live_key_test\n", { mode: 0o600 });
    chmodSync(goodKey, 0o600);
    assert.equal(readStrictKeyFile(goodKey), "ecpa_live_key_test");

    // 2. Vendor & protocol classification for Antigravity, Grok, Kimi, DeepSeek, Claude, OpenAI
    const grok = classifyGatewayModel("x-ai/grok-4", "http://127.0.0.1:8317");
    assert.equal(grok.vendor, "grok");
    assert.equal(grok.protocol, "openai-chat");
    assert.equal(grok.apiBase, "http://127.0.0.1:8317/v1");

    const kimi = classifyGatewayModel("moonshotai/Kimi-K3.1-Pro", "http://127.0.0.1:8317");
    assert.equal(kimi.vendor, "kimi");
    assert.equal(kimi.protocol, "openai-chat");
    assert.equal(kimi.apiBase, "http://127.0.0.1:8317/v1");

    const agy = classifyGatewayModel("gemini-4-neon", "http://127.0.0.1:8317", { harness: "antigravity" });
    assert.equal(agy.vendor, "antigravity");
    assert.equal(agy.protocol, "gemini-cpa");
    assert.equal(agy.apiBase, "http://127.0.0.1:8317");

    // 3. Antigravity CLI (`agy`) isolated 0700/0600 profile generation
    const agyProfile = writeAntigravityGatewayProfile({
      stateRootDir: join(tmp, "agy-state"),
      model: "x-ai/grok-4",
      gatewayUrl: "http://127.0.0.1:8317",
    });
    assert.equal(lstatSync(agyProfile.settingsPath).mode & 0o777, 0o600);
    const agyJson = JSON.parse(readFileSync(agyProfile.settingsPath, "utf8")) as {
      customModelsConfig: { customModels: Record<string, { modelName: string }> };
    };
    assert.equal(agyJson.customModelsConfig.customModels[DEFAULT_CPA_LABEL]?.modelName, "x-ai/grok-4");

    // 4. OpenAI-compatible client config generation for Kimi & Grok (zero plaintext key written to disk)
    const kimiCfg = writeOpenAiGatewayClientConfig({
      stateRootDir: join(tmp, "client-state"),
      model: "moonshotai/Kimi-K3.1-Pro",
      gatewayUrl: "http://127.0.0.1:8317",
      reasoningEffort: "high",
    });
    assert.equal(lstatSync(kimiCfg.configPath).mode & 0o777, 0o600);
    const rawCfg = readFileSync(kimiCfg.configPath, "utf8");
    assert.equal(rawCfg.includes("ecpa_live_key_test"), false);
    assert.equal(JSON.parse(rawCfg).model, "moonshotai/Kimi-K3.1-Pro");

    // 5. Gateway /v1/models discovery & vendor filtering
    const models = await listGatewayModels({
      gatewayUrl: "http://127.0.0.1:8317",
      keyFile: goodKey,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: "gemini-4-neon" },
              { id: "x-ai/grok-4" },
              { id: "moonshotai/Kimi-K3.1-Pro" },
              { id: "deepseek/deepseek-v4.1-flash" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as typeof globalThis.fetch,
    });
    assert.equal(models.length, 4);
    assert.deepEqual(
      models.map((m) => m.vendor),
      ["antigravity", "grok", "kimi", "deepseek"],
    );

    console.log("✓ @cotal-ai/model-gateway (Antigravity, Grok, Kimi, DeepSeek) smoke checks passed");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

await main();
