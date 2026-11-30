// Whether a car's dealer is in Florida, by the state the listings provider gives it: the one rule
// the reach shown before paying counts by and openDealerThread opens a thread by, so the reach can
// never count a dealer that outreach would refuse (docs/pass.md, "The reach shown before paying").

/** "FL" or "Florida", in any case, with spaces around it trimmed. Anything else is not Florida. */
export function isFloridaDealerState(dealerState: string | null | undefined): boolean {
  const state = (dealerState ?? "").trim().toLowerCase();
  return state === "fl" || state === "florida";
}
