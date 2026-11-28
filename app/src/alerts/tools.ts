// The two tools of an alert run: send_alert and send_nothing. docs/alerts.md is the contract.
//
// NOT BUILT YET: this factory returns no tools. The slice that builds alerts fills it in.
// Both are for an alert run only (trust ["alert"]): toolsFor("alert") offers exactly the
// tools that list "alert", and no tool of a buyer's run lists it. Nothing here imports the
// code of src/agent/tools.ts, only its types.

import type { ToolDef, ToolKit } from "../agent/tools.js";

/** The tools of an alert run. None yet. */
// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function alertTools(_kit: ToolKit): ToolDef<any>[] {
  return [];
}
