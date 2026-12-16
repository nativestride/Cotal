import { lstatSync, readFileSync } from "node:fs";
import { launchEnv } from "@cotal-ai/connector-core";
import type { ModelCatalog, ModelCatalogOpts, ModelInfo } from "@cotal-ai/core";

export const AGY_EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"] as const;
export type AgyEffortLevel = (typeof AGY_EFFORT_LEVELS)[number];

export const AGY_PROVIDER_KEYS = [
  "GEMINI_API_KEY",
  "GOOGLE_GEMINI_BASE_URL",
  "AGY_ADC_AUTH",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "COTAL_GATEWAY_URL",
  "COTAL_GATEWAY_KEY_FILE",
] as const;

export const CPA_GATEWAY_LABEL = "CPA (EasyCLIProxyAPI)";

const GATEWAY_MODEL_ALIASES: Readonly<Record<string, string>> = {
  "gemini-4-hydrogen-high": "gemini-4-hydrogen-tiered-high",
  "gemini-4-hydrogen-xhigh": "gemini-4-hydrogen-tiered-xhigh",
  "gemini-4-neon-medium": "gemini-pro-orchestrator-neon",
  "gemini-4-neon-high": "gemini-pro-orchestrator-neon",
  "gemini-4-neon-xhigh": "gemini-pro-orchestrator-neon",
};

/** Normalize slugs that Antigravity CLI 1.5.x would otherwise strip trailing effort suffixes from
 *  before calling a Gemini-compatible multi-model gateway (`EasyCLIProxyAPI`). */
export function normalizeAgyGatewayModel(model: string): string {
  return GATEWAY_MODEL_ALIASES[model] ?? model;
}

export function readStrictGatewayKeyFile(filePath: string): string {
  const st = lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`agy connector: gateway key file ${filePath} must be a regular non-symlink file`);
  }
  if (process.platform !== "win32") {
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    if (uid >= 0 && st.uid !== uid && st.uid !== 0) {
      throw new Error(`agy connector: gateway key file ${filePath} must be owned by current user or root`);
    }
    const mode = st.mode & 0o777;
    if (mode !== 0o600 && mode !== 0o640 && mode !== 0o400) {
      throw new Error(`agy connector: gateway key file ${filePath} has insecure permissions 0${mode.toString(8)} (expected 0600 or 0640)`);
    }
  }
  const secret = readFileSync(filePath, "utf8").split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (!secret) {
    throw new Error(`agy connector: gateway key file ${filePath} is empty`);
  }
  return secret;
}

export interface AgyGatewayCredentials {
  readonly baseUrl: string;
  readonly apiKey: string;
}

export function resolveAgyGatewayCredentials(env: NodeJS.ProcessEnv): AgyGatewayCredentials | undefined {
  const rawUrl = (env.COTAL_GATEWAY_URL ?? env.GOOGLE_GEMINI_BASE_URL ?? "").trim().replace(/\/+$/, "");
  if (!rawUrl) return undefined;
  const keyFile = env.COTAL_GATEWAY_KEY_FILE?.trim();
  const apiKey = keyFile ? readStrictGatewayKeyFile(keyFile) : (env.GEMINI_API_KEY ?? "").trim();
  if (!apiKey) {
    throw new Error("agy connector: gateway URL is set without COTAL_GATEWAY_KEY_FILE or GEMINI_API_KEY");
  }
  return { baseUrl: rawUrl.replace(/\/v1$/, ""), apiKey };
}

function classifyProvider(id: string): string {
  const low = id.toLowerCase();
  if (low.includes("claude")) return "anthropic";
  if (low.includes("gpt") || low.includes("codex")) return "openai";
  if (low.includes("grok")) return "xai";
  if (low.includes("kimi") || low.includes("moonshot")) return "moonshot";
  if (low.includes("deepseek")) return "deepseek";
  if (low.includes("gemini")) return "google";
  return "gateway";
}

const BUILTIN_AGY_MODELS: readonly { id: string; name: string; provider: string }[] = [
  { id: "gemini-4-neon", name: "Gemini 4 Neon", provider: "google" },
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", provider: "google" },
  { id: "gemini-4-hydrogen-tiered-xhigh", name: "Gemini 4 Hydrogen Tiered (XHigh)", provider: "google" },
  { id: "gemini-4-hydrogen-sonar", name: "Gemini 4 Hydrogen Sonar", provider: "google" },
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon", provider: "google" },
  { id: "gemini-3-flash", name: "Gemini 3 Flash", provider: "google" },
  { id: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Antigravity)", provider: "anthropic" },
  { id: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Antigravity)", provider: "anthropic" },
];

export async function listAgyModels(opts: ModelCatalogOpts = {}): Promise<ModelCatalog> {
  const env = launchEnv({ providerKeys: AGY_PROVIDER_KEYS, envAllow: opts.envAllow, path: opts.resolvedPath });
  const variants = AGY_EFFORT_LEVELS.map((name) => ({ name }));
  const byId = new Map<string, ModelInfo>();
  for (const m of BUILTIN_AGY_MODELS) {
    byId.set(m.id, { id: m.id, name: m.name, provider: m.provider, variants });
  }

  let source = "agy built-in catalog";
  const creds = (() => {
    try {
      return resolveAgyGatewayCredentials(env);
    } catch {
      return undefined;
    }
  })();

  if (creds) {
    try {
      const res = await fetch(`${creds.baseUrl}/v1/models`, {
        headers: { Authorization: `Bearer ${creds.apiKey}`, Accept: "application/json" },
        signal: AbortSignal.timeout(4_000),
      });
      if (res.ok) {
        const body = (await res.json()) as { data?: { id?: unknown }[] };
        if (Array.isArray(body.data)) {
          for (const entry of body.data) {
            if (typeof entry?.id === "string" && entry.id.trim()) {
              const id = entry.id.trim();
              byId.set(id, { id, provider: classifyProvider(id), variants });
            }
          }
          source = `agy + gateway (${creds.baseUrl}/v1/models)`;
        }
      }
    } catch {
      // Keep built-in catalog when gateway probe is offline.
    }
  }
  return { source, models: [...byId.values()] };
}
