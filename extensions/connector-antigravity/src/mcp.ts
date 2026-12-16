import { createConnection } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage, RequestId } from "@modelcontextprotocol/sdk/types.js";
import { cotalToolSpecs, DOCS_VERSION, parseToolArgs, type AgentConfig, type ToolResult } from "@cotal-ai/connector-core";

const MAX_REPLY_BYTES = 4 * 1024 * 1024;

class ClosedStdioServerTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: Transport["onmessage"];
  private readonly input = new ReadBuffer();
  private raw = Buffer.alloc(0);
  private started = false;

  async start(): Promise<void> {
    if (this.started) throw new Error("ClosedStdioServerTransport already started");
    this.started = true;
    process.stdin.on("data", this.read);
    process.stdin.on("error", this.onError);
  }

  async close(): Promise<void> {
    process.stdin.off("data", this.read);
    process.stdin.off("error", this.onError);
    if (process.stdin.listenerCount("data") === 0) process.stdin.pause();
    this.input.clear();
    this.onclose?.();
  }

  async send(message: JSONRPCMessage): Promise<void> {
    await new Promise<void>((resolve) => {
      if (process.stdout.write(serializeMessage(message))) resolve();
      else process.stdout.once("drain", resolve);
    });
  }

  private onError = (error: Error): void => this.onerror?.(error);

  private rejectPrototypeKey(id: unknown): void {
    if (typeof id !== "string" && typeof id !== "number") return;
    void this.send({
      jsonrpc: "2.0",
      id: id as RequestId,
      result: {
        content: [{ type: "text", text: "cotal tool: unknown argument(s): __proto__ — the argument is not accepted" }],
        isError: true,
      },
    });
  }

  private dispatch(line: Buffer): void {
    this.input.append(Buffer.concat([line, Buffer.from("\n")]));
    for (;;) {
      try {
        const message = this.input.readMessage();
        if (message === null) return;
        this.onmessage?.(message);
      } catch (error) {
        this.onerror?.(error as Error);
      }
    }
  }

  private read = (chunk: Buffer): void => {
    this.raw = Buffer.concat([this.raw, chunk]);
    for (;;) {
      const newline = this.raw.indexOf(0x0a);
      if (newline < 0) return;
      const line = this.raw.subarray(0, newline);
      this.raw = this.raw.subarray(newline + 1);
      if (line.length === 0) continue;
      try {
        const frame = JSON.parse(line.toString("utf8")) as { id?: unknown; method?: unknown; params?: { arguments?: unknown } };
        if (frame.method === "tools/call" && Object.hasOwn(frame.params?.arguments ?? {}, "__proto__")) {
          this.rejectPrototypeKey(frame.id);
          continue;
        }
      } catch {
        // Malformed frames pass through for standard JSON-RPC error reporting.
      }
      this.dispatch(line);
    }
  };
}

function content(result: ToolResult) {
  const parts: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [
    { type: "text" as const, text: result.text },
  ];
  for (const image of result.images ?? []) {
    parts.push({ type: "image" as const, data: image.data, mimeType: image.mimeType });
  }
  return result.isError ? { content: parts, isError: true as const } : { content: parts };
}

function relayConfig(): AgentConfig {
  const raw = process.env.COTAL_AGY_MCP_CONFIG?.trim();
  if (!raw) throw new Error("agy connector: COTAL_AGY_MCP_CONFIG is not set");
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("agy connector: COTAL_AGY_MCP_CONFIG must be an object");
  }
  return parsed as AgentConfig;
}

async function invoke(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const socketPath = process.env.COTAL_AGY_MCP_SOCKET?.trim();
  const token = process.env.COTAL_AGY_MCP_TOKEN?.trim();
  if (!socketPath || !token) throw new Error("agy connector: MCP relay socket or token is missing");
  return new Promise<ToolResult>((resolve, reject) => {
    const socket = createConnection(socketPath);
    let response = "";
    const finish = (error?: Error): void => {
      socket.destroy();
      if (error) reject(error);
    };
    socket.setEncoding("utf8");
    socket.setTimeout(30_000, () => finish(new Error(`agy connector: ${name} relay timed out`)));
    socket.once("error", (error) => finish(new Error(`agy connector: ${name} relay failed: ${error.message}`)));
    socket.on("data", (chunk: string) => {
      response += chunk;
      if (response.length > MAX_REPLY_BYTES) return finish(new Error(`agy connector: ${name} relay response is too large`));
      const newline = response.indexOf("\n");
      if (newline < 0) return;
      try {
        const frame = JSON.parse(response.slice(0, newline)) as { result?: ToolResult; error?: unknown };
        if (frame.error) return finish(new Error(String(frame.error)));
        if (!frame.result || typeof frame.result.text !== "string") {
          return finish(new Error(`agy connector: ${name} relay returned no tool result`));
        }
        socket.destroy();
        resolve(frame.result);
      } catch (error) {
        finish(new Error(`agy connector: ${name} relay returned invalid JSON: ${(error as Error).message}`));
      }
    });
    socket.once("connect", () => socket.write(JSON.stringify({ token, name, args }) + "\n"));
  });
}

export async function runAgyMcpBridge(): Promise<void> {
  const config = relayConfig();
  const server = new McpServer({ name: "cotal", version: DOCS_VERSION });
  for (const spec of cotalToolSpecs(config, "agy")) {
    server.registerTool(
      spec.name,
      { title: spec.title, description: spec.description, inputSchema: spec.schema.strict() },
      async (args: Record<string, unknown>) => {
        try {
          return content(await invoke(spec.name, parseToolArgs(spec, args)));
        } catch (error) {
          return content({ text: `${spec.name}: ${(error as Error).message}`, isError: true });
        }
      },
    );
  }
  await server.connect(new ClosedStdioServerTransport());
}
