// The tools for the buyer's plan: upgrade_to_plus and manage_plan. docs/billing.md is the
// contract.
//
// NOT BUILT YET: this factory returns no tools. The slice that builds billing fills it in.
// Both are for a run the buyer's own message started (trust ["customer"]), and neither is
// marked `acts`: each texts the buyer a link and reaches nobody else. Nothing here imports
// the code of src/agent/tools.ts, only its types.

import type { ToolDef, ToolKit } from "../agent/tools.js";

/** The tools for the buyer's plan. None yet. */
// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function billingTools(_kit: ToolKit): ToolDef<any>[] {
  return [];
}
