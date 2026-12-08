// The outbox's door for a text to a dealer (docs/reaching.md, "Sending a text"). The outbox owns
// the action's states (AGENTS.md, rule 3); this door says only whether the text may go now, sends
// its one request, and stores the text in the step that records it as sent. It is handed to the
// outbox, never imported by it, so that src/reaching/ may read what the outbox exports.

import type { Tx } from "../db/client.js";

/** One action of kind dealer_text.send, as the outbox claimed it. */
export interface ClaimedDealerText {
  id: string;
  customerId: string;
  idempotencyKey: string;
  payload: unknown;
}

export interface DealerTextDoor {
  /**
   * Asked in the step that claims the text, inside the claim's transaction: fixed words when the
   * text must not go now (its thread closed, its pass no longer live, the number or the dealer
   * said no, no line), and undefined when it may. Takes the locks it needs itself.
   */
  hold(tx: Tx, input: { customerId: string; actionId: string }): Promise<string | undefined>;
  /**
   * Sends the one request. Throws the outbox's DefiniteFailure for a definite refusal, anything
   * else for an unknown outcome. `finalize` runs in the run-role transaction that marks the
   * action sent, and stores the text in its thread.
   */
  send(
    text: ClaimedDealerText,
  ): Promise<{ providerRef: string; finalize: (tx: Tx) => Promise<void> }>;
}
