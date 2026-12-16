import { runAgyMcpBridge } from "./mcp.js";

runAgyMcpBridge().catch((error) => {
  process.stderr.write(`[cotal-agy] fatal: ${(error as Error).message}\n`);
  process.exit(1);
});
