import { registry, type Command } from "@cotal-ai/core";
import {
  classifyGatewayModel,
  listGatewayModels,
  writeAntigravityGatewayProfile,
  writeOpenAiGatewayClientConfig,
  type GatewayVendor,
} from "./gateway.js";

const USAGE = `cotal gateway <subcommand> [options]

Subcommands:
  classify         Classify vendor & protocol (antigravity, grok, kimi, deepseek, anthropic, openai)
  models           Discover live /v1/models from an EasyCLIProxyAPI or OpenRouter gateway (0600 key)
  antigravity-dir  Generate isolated 0600 Antigravity CLI (agy) profile wired to the gateway
  client-config    Generate isolated 0600 OpenAI/Anthropic-compatible agent config (Grok, Kimi, DeepSeek)
`;

function emit(values: Record<string, unknown>, record: Record<string, unknown>, plain: string): void {
  if (values.plain === true) {
    process.stdout.write(plain + "\n");
    return;
  }
  process.stdout.write(JSON.stringify(record) + "\n");
}

const gatewayCommand: Command = {
  kind: "command",
  name: "gateway",
  group: "Integrations",
  summary: "EasyCLIProxyAPI / OpenRouter gateway for Google Antigravity (agy), xAI Grok, Moonshot Kimi, and DeepSeek",
  usage: USAGE,
  positionals: "<subcommand> …",
  prepareMeshTarget: false,
  outputs: ["json", "plain"],
  flags: [
    { name: "json", short: "j", type: "boolean", description: "structured output on stdout" },
    { name: "plain", type: "boolean", description: "plain line-oriented output" },
    { name: "url", type: "string", value: "<url>", description: "gateway base URL (default http://127.0.0.1:8317)" },
    { name: "key-file", type: "string", value: "<path>", description: "strict 0600 API key file" },
    { name: "model", type: "string", value: "<id>", description: "model identifier (e.g. x-ai/grok-4, moonshotai/Kimi-K3.1-Pro, gemini-4-neon)" },
    { name: "vendor", type: "string", value: "<vendor>", description: "optional filter: antigravity|grok|kimi|deepseek|anthropic|openai" },
    { name: "harness", type: "string", value: "<name>", description: "target harness: antigravity|freehand|opencode|codex" },
    { name: "state-dir", type: "string", value: "<dir>", description: "isolated 0700 state root directory for generated profile" },
    { name: "effort", type: "string", value: "<low|medium|high>", description: "reasoning effort level (default medium)" },
  ],
  run: async (ctx) => {
    const sub = ctx.positionals[0] ?? "";
    const flag = (k: string): string | undefined => {
      const v = ctx.values[k];
      return typeof v === "string" ? v : undefined;
    };
    const gatewayUrl = flag("url") ?? "http://127.0.0.1:8317";

    if (sub === "classify") {
      const model = flag("model");
      if (!model) throw new Error("classify requires --model <id>");
      const harness = flag("harness") as "antigravity" | "freehand" | "opencode" | "codex" | undefined;
      const res = classifyGatewayModel(model, gatewayUrl, harness ? { harness } : undefined);
      emit(ctx.values, res as unknown as Record<string, unknown>, `${res.model}\t${res.vendor}\t${res.protocol}\t${res.apiBase}`);
      return;
    }

    if (sub === "models") {
      const keyFile = flag("key-file");
      if (!keyFile) throw new Error("models requires --key-file <0600-path>");
      const vendorFilter = flag("vendor") as GatewayVendor | undefined;
      const list = await listGatewayModels({
        gatewayUrl,
        keyFile,
        ...(vendorFilter ? { vendorFilter } : {}),
      });
      const plain = list.map((m) => `${m.model}\t${m.vendor}\t${m.protocol}`).join("\n");
      emit(ctx.values, { count: list.length, models: list }, plain);
      return;
    }

    if (sub === "antigravity-dir") {
      const model = flag("model");
      const stateRootDir = flag("state-dir");
      if (!model || !stateRootDir) {
        throw new Error("antigravity-dir requires --model <id> and --state-dir <dir>");
      }
      const res = writeAntigravityGatewayProfile({ stateRootDir, model, gatewayUrl });
      emit(ctx.values, res as unknown as Record<string, unknown>, res.cliArgs.join(" "));
      return;
    }

    if (sub === "client-config") {
      const model = flag("model");
      const stateRootDir = flag("state-dir");
      if (!model || !stateRootDir) {
        throw new Error("client-config requires --model <id> and --state-dir <dir>");
      }
      const rawEffort = flag("effort");
      const reasoningEffort: "low" | "medium" | "high" =
        rawEffort === "low" || rawEffort === "high" ? rawEffort : "medium";
      const res = writeOpenAiGatewayClientConfig({ stateRootDir, model, gatewayUrl, reasoningEffort });
      emit(ctx.values, res as unknown as Record<string, unknown>, `${res.configPath}\t${res.provider}\t${res.apiBase}`);
      return;
    }

    throw new Error(
      `Unknown gateway subcommand '${sub}'. Expected classify, models, antigravity-dir, or client-config.`,
    );
  },
};

registry.register(gatewayCommand);

export {
  DEFAULT_CPA_LABEL,
  classifyGatewayModel,
  listGatewayModels,
  readStrictKeyFile,
  writeAntigravityGatewayProfile,
  writeOpenAiGatewayClientConfig,
  type AntigravityProfileResult,
  type FreehandGatewayConfigResult,
  type GatewayVendor,
  type ModelRouteDescriptor,
  type WireProtocol,
} from "./gateway.js";
