// Gates: code that may settle a buyer's text before any model is asked. Two rules need one:
// the opt-out words (docs/alerts.md, rule 11) and the monthly allowance (docs/billing.md,
// rule 4). The runner asks each gate in turn, after the buyer's message is stored and before
// the context is built (handle in src/agent/runner.ts). The first that answers "handled"
// ends the event: no model is asked, the event finishes normally, and the never-silent
// fixed line is not sent, because the gate has written whatever text is owed.

import type { Outbox } from "../actions/outbox.js";
import type { Config } from "../config.js";
import type { Clock } from "../core/clock.js";
import type { Channel } from "../db/schema.js";
import type { Scope } from "../db/scope.js";

/** The buyer's message as it was stored: the words a gate reads, never the model's view of them. */
export interface StoredMessage {
  id: string;
  conversationId: string;
  channel: Channel;
  /** As stored, after redaction. A gate compares whole messages and parses nothing. */
  body: string;
  createdAt: Date;
}

export interface GateInput {
  /** The buyer's scope, holding the event's claim: every transaction renews it. */
  scope: Scope;
  /** The event's id. A gate that records a text keys it from this, so a re-run does not send twice. */
  eventId: string;
  message: StoredMessage;
  /**
   * True when the texting provider recovered the text late (MessageReceived.late). Unless it is
   * the buyer's first text, it is history, and only a gate that says `readsLateTexts` is asked.
   */
  late?: boolean;
}

/**
 * "go_on": the gate has nothing to do with this text, and the next gate, then the model, is
 * asked. "handled": the gate has settled the text and recorded, through the outbox like any
 * other text, whatever fixed text is owed.
 */
export type GateAnswer = "go_on" | "handled";

/**
 * A gate is asked again when an event is retried, after a crash or a failed try, and its
 * first answer may already have changed rows. So it must give the same answer for the same
 * event: it works that answer out from the message and from stored rows that its own action
 * does not flip. A gate that reads a row it then changes would answer "handled" the first
 * time and "go_on" on the retry, and the model would be asked about a text already settled.
 *
 * "handled" with no text recorded is allowed, and means deliberate silence: the buyer is
 * owed nothing, and the never-silent line is not sent either.
 */
export interface MessageGate {
  /** A short name, for the run's record and for tests. */
  readonly name: string;
  /**
   * True for the one gate asked about a text recovered late, the opt-out gate, so that a stop is
   * always honoured. Every other gate is skipped for such a text, which nothing else answers.
   */
  readonly readsLateTexts?: true;
  check(input: GateInput): Promise<GateAnswer>;
}

/** What a gate is built with in src/app.ts. */
export interface GateDeps {
  outbox: Outbox;
  clock: Clock;
  config: Config;
}
