// The tools of the dealer channel and the Buying Pass. None yet. A tool added here is
// registered by this list alone (ALL_TOOLS in src/agent/tools.ts), and follows AGENTS.md, "New
// tool": this folder imports only types from src/agent/tools.ts, a tool that contacts a dealer
// acts and so carries `acts: true` and goes through `propose`, and a tool for a run a dealer's
// email starts names "dealer" in its trust and no tool of another level does.

import type { ToolDef, ToolKit } from "../agent/tools.js";

// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function dealerTools(_kit: ToolKit): ToolDef<any>[] {
  return [];
}
