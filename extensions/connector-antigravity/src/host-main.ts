import { runAgyHost } from "./host.js";

runAgyHost().catch((error) => {
  process.stderr.write(`[cotal-agy] fatal: ${(error as Error).message}\n`);
  process.exit(1);
});
