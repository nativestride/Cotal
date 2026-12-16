import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agyConnector,
  CPA_GATEWAY_LABEL,
  listAgyModels,
  normalizeAgyGatewayModel,
  readStrictGatewayKeyFile,
  resolveAgyGatewayCredentials,
} from "../src/index.js";

async function main(): Promise<void> {
  assert.equal(agyConnector.kind, "connector");
  assert.equal(agyConnector.name, "agy");
  assert.deepEqual(agyConnector.requires, ["agy"]);
  assert.equal(agyConnector.supportsTurnRelay, true);
  assert.equal(agyConnector.supportsModelVariant, true);
  assert.equal(agyConnector.supportsPrompt, true);

  // 1. Gateway model normalization preserves arbitrary models (Grok, GPT, Claude, Kimi, Gemini)
  //    and maps gemini-4-hydrogen-(high|xhigh) to non-stripped tiered slugs.
  assert.equal(normalizeAgyGatewayModel("grok-4.7"), "grok-4.7");
  assert.equal(normalizeAgyGatewayModel("gpt-6.3-astra"), "gpt-6.3-astra");
  assert.equal(normalizeAgyGatewayModel("claude-sonnet-5-5-medium"), "claude-sonnet-5-5-medium");
  assert.equal(normalizeAgyGatewayModel("gemini-4-hydrogen-xhigh"), "gemini-4-hydrogen-tiered-xhigh");
  assert.equal(CPA_GATEWAY_LABEL, "CPA (EasyCLIProxyAPI)");

  // 2. Strict gateway key file validation (rejects 0644, accepts 0600).
  const dir = mkdtempSync(join(tmpdir(), "cotal-agy-smoke-"));
  try {
    const keyPath = join(dir, "gateway.key");
    writeFileSync(keyPath, "test-secret-key\n", { mode: 0o644 });
    chmodSync(keyPath, 0o644);
    assert.throws(() => readStrictGatewayKeyFile(keyPath), /insecure permissions/);
    chmodSync(keyPath, 0o600);
    assert.equal(readStrictGatewayKeyFile(keyPath), "test-secret-key");

    const resolved = resolveAgyGatewayCredentials({
      COTAL_GATEWAY_URL: "http://127.0.0.1:8317/v1/",
      COTAL_GATEWAY_KEY_FILE: keyPath,
    });
    assert.deepEqual(resolved, { baseUrl: "http://127.0.0.1:8317", apiKey: "test-secret-key" });

    // 3. buildLaunch validation & material generation.
    assert.throws(
      () =>
        agyConnector.buildLaunch({
          space: "test-space",
          name: "dev_agy",
          variant: "invalid-effort",
          validateOnly: true,
        }),
      /effort variant/,
    );

    const validated = agyConnector.buildLaunch({
      space: "test-space",
      name: "dev_agy",
      model: "grok-4.7",
      variant: "high",
      prompt: "Run smoke check",
      validateOnly: true,
    });
    assert.equal(validated.command, "");

    const launched = agyConnector.buildLaunch({
      space: "test-space",
      name: "dev_agy",
      model: "gpt-6.3-astra",
      variant: "xhigh",
      once: true,
      lifecycleUid: "uid-smoke-123",
      workspaceRoot: dir,
      resolvedBinaries: { agy: "/usr/local/bin/agy" },
    });
    assert.equal(launched.env?.COTAL_MODEL, "gpt-6.3-astra");
    assert.equal(launched.env?.COTAL_VARIANT, "xhigh");
    assert.equal(launched.env?.COTAL_AGY_BIN, "/usr/local/bin/agy");
    assert.equal(launched.env?.COTAL_AGY_ONCE, "1");
    for (const artifact of launched.artifacts ?? []) {
      rmSync(artifact, { recursive: true, force: true });
    }

    // 4. Built-in model catalog includes variants.
    const catalog = await listAgyModels({});
    assert.ok(catalog.models.length >= 6);
    assert.ok(catalog.models.some((m) => m.id === "gemini-4-hydrogen-tiered-xhigh"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  console.log("✓ @cotal-ai/connector-antigravity smoke checks passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
