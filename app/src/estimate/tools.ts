// The tools of the out-the-door estimate and of the plan's features built on it. None yet.
// A tool added here is registered by this list alone (ALL_TOOLS in src/agent/tools.ts), and
// follows AGENTS.md, "New tool": this folder imports only types from src/agent/tools.ts.

import type { ToolDef, ToolKit } from "../agent/tools.js";

// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function estimateTools(_kit: ToolKit): ToolDef<any>[] {
  return [];
}
