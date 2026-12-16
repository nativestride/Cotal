import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type GatewayVendor = "antigravity" | "grok" | "kimi" | "deepseek" | "anthropic" | "openai" | "generic";
export type WireProtocol = "openai-chat" | "openai-responses" | "anthropic" | "gemini-cpa";

export interface ModelRouteDescriptor {
  model: string;
  vendor: GatewayVendor;
  protocol: WireProtocol;
  apiBase: string;
  tier?: string;
}

export interface AntigravityProfileResult {
  geminiDir: string;
  settingsPath: string;
  cpaLabel: string;
  model: string;
  baseUrl: string;
  cliArgs: string[];
}

export interface FreehandGatewayConfigResult {
  configDir: string;
  configPath: string;
  provider: string;
  apiBase: string;
  model: string;
}

export const DEFAULT_CPA_LABEL = "CPA (EasyCLIProxyAPI)";

/**
 * Read a secret token exclusively from a regular mode-0600 file owned by the current UID.
 * Never logs or includes the secret value in error messages.
 */
export function readStrictKeyFile(filePath: string): string {
  const st = lstatSync(filePath);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error(`Key path must be a regular file, not a symlink: ${filePath}`);
  }
  const mode = st.mode & 0o777;
  if (mode !== 0o600) {
    throw new Error(`Key file must have mode 0600 (found 0${mode.toString(8)}): ${filePath}`);
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new Error(`Key file uid mismatch for ${filePath}`);
  }
  const val = readFileSync(filePath, "utf8").trim();
  if (!val) {
    throw new Error(`Key file is empty: ${filePath}`);
  }
  return val;
}

/**
 * Classify vendor family and wire protocol for Antigravity, Grok, Kimi, DeepSeek, Claude, and GPT models.
 */
export function classifyGatewayModel(
  model: string,
  gatewayUrl: string,
  opts?: { harness?: "antigravity" | "freehand" | "opencode" | "codex"; levelsMap?: Record<string, string> },
): ModelRouteDescriptor {
  const cleanBase = gatewayUrl.replace(/\/+$/, "");
  const low = model.toLowerCase();
  const tier = opts?.levelsMap?.[model];

  let vendor: GatewayVendor = "generic";
  if (low.startsWith("gemini-") || low.startsWith("google/") || opts?.harness === "antigravity") {
    vendor = "antigravity";
  } else if (low.startsWith("x-ai/grok") || low.startsWith("grok-")) {
    vendor = "grok";
  } else if (low.startsWith("moonshotai/kimi") || low.startsWith("kimi-")) {
    vendor = "kimi";
  } else if (low.startsWith("deepseek/") || low.startsWith("deepseek-")) {
    vendor = "deepseek";
  } else if (low.startsWith("claude-") || low.startsWith("anthropic/")) {
    vendor = "anthropic";
  } else if (low.startsWith("gpt-") || low.startsWith("openai/")) {
    vendor = "openai";
  }

  let protocol: WireProtocol = "openai-chat";
  let apiBase = cleanBase.endsWith("/v1") ? cleanBase : `${cleanBase}/v1`;

  if (opts?.harness === "antigravity") {
    protocol = "gemini-cpa";
    apiBase = cleanBase.replace(/\/v1$/, "");
  } else if (vendor === "anthropic") {
    protocol = "anthropic";
    apiBase = cleanBase.replace(/\/v1$/, "");
  } else if (vendor === "openai") {
    protocol = "openai-responses";
  }

  return {
    model,
    vendor,
    protocol,
    apiBase,
    ...(tier ? { tier } : {}),
  };
}

function sanitizeSlug(input: string): string {
  const cleaned = input.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned || "default";
}

/**
 * Write an isolated mode-0700/0600 Google Antigravity CLI (`agy`) profile directory wiring any
 * model (Gemini 4, Grok, Kimi, Claude, DeepSeek) through an EasyCLIProxyAPI / Gemini-compatible gateway.
 */
export function writeAntigravityGatewayProfile(opts: {
  stateRootDir: string;
  model: string;
  gatewayUrl: string;
  cpaLabel?: string;
}): AntigravityProfileResult {
  const label = opts.cpaLabel ?? DEFAULT_CPA_LABEL;
  const cleanUrl = opts.gatewayUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
  const geminiDir = join(opts.stateRootDir, sanitizeSlug(opts.model));
  const acliDir = join(geminiDir, "antigravity-cli");
  mkdirSync(acliDir, { recursive: true, mode: 0o700 });
  chmodSync(geminiDir, 0o700);
  chmodSync(acliDir, 0o700);

  const settingsPath = join(acliDir, "settings.json");
  const tmpPath = `${settingsPath}.tmp`;
  const payload = {
    modelProvider: "gemini",
    customModelsConfig: {
      customModels: {
        [label]: { modelName: opts.model },
      },
    },
  };
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, settingsPath);

  return {
    geminiDir,
    settingsPath,
    cpaLabel: label,
    model: opts.model,
    baseUrl: cleanUrl,
    cliArgs: [`--gemini_dir=${geminiDir}`, `--model=${label}`],
  };
}

/**
 * Write an isolated mode-0700/0600 OpenAI/Anthropic-compatible client configuration (FreeHand / OpenCode)
 * for xAI Grok, Moonshot Kimi, DeepSeek, Claude, or GPT models without writing plaintext secrets to disk.
 */
export function writeOpenAiGatewayClientConfig(opts: {
  stateRootDir: string;
  model: string;
  gatewayUrl: string;
  reasoningEffort?: "low" | "medium" | "high";
  apiKeyEnvVar?: string;
  trustedWorkspaceDir?: string;
}): FreehandGatewayConfigResult {
  const effort = opts.reasoningEffort ?? "medium";
  const keyEnv = opts.apiKeyEnvVar ?? "COTAL_GATEWAY_API_KEY";
  const route = classifyGatewayModel(opts.model, opts.gatewayUrl, { harness: "freehand" });
  const configDir = join(opts.stateRootDir, sanitizeSlug(`${opts.model}-${effort}`));
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  chmodSync(configDir, 0o700);

  const configPath = join(configDir, "config.json");
  const tmpPath = `${configPath}.tmp`;
  const projects: Record<string, { trusted: boolean }> = {};
  if (opts.trustedWorkspaceDir) {
    projects[opts.trustedWorkspaceDir] = { trusted: true };
  }
  const payload = {
    provider: route.protocol,
    api_base: route.apiBase,
    api_key_env: keyEnv,
    auth: "api_key",
    model: opts.model,
    reasoning_effort: effort,
    projects,
  };
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, configPath);

  return {
    configDir,
    configPath,
    provider: route.protocol,
    apiBase: route.apiBase,
    model: opts.model,
  };
}

/**
 * Query `/v1/models` on an EasyCLIProxyAPI or OpenRouter gateway using a strict 0600 key file.
 */
export async function listGatewayModels(opts: {
  gatewayUrl: string;
  keyFile: string;
  vendorFilter?: GatewayVendor;
  fetchImpl?: typeof globalThis.fetch;
}): Promise<ModelRouteDescriptor[]> {
  const token = readStrictKeyFile(opts.keyFile);
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const base = opts.gatewayUrl.replace(/\/+$/, "");
  const url = base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;

  const resp = await fetchFn(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`Gateway GET ${url} failed (HTTP ${resp.status})`);
  }
  const parsed = JSON.parse(text) as { data?: Array<{ id?: unknown }> };
  const rows = Array.isArray(parsed.data) ? parsed.data : [];
  const descriptors = rows
    .map((r) => (typeof r.id === "string" ? r.id.trim() : ""))
    .filter((id) => id.length > 0)
    .map((id) => classifyGatewayModel(id, opts.gatewayUrl));

  if (opts.vendorFilter) {
    return descriptors.filter((d) => d.vendor === opts.vendorFilter);
  }
  return descriptors;
}
