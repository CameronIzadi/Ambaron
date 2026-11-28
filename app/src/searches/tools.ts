// The tools for a buyer's saved searches: save_search, change_search, pause_search,
// resume_search, end_search, show_matches and car_details. docs/searches.md is the contract.
//
// NOT BUILT YET: this factory returns no tools. The slice that builds searches fills it in.
// Every tool here is for a run the buyer's own message started (trust ["customer"]), and none
// is marked `acts`. Nothing here imports the code of src/agent/tools.ts, only its types, so
// the two files do not load each other.

import type { ToolDef, ToolKit } from "../agent/tools.js";

/** The tools for the buyer's saved searches. None yet. */
// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function searchTools(_kit: ToolKit): ToolDef<any>[] {
  return [];
}
