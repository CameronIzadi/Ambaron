// The closed list of the owner's faults (docs/owner.md). A fault is something the owner must act
// on himself, that code cannot settle: not a count, not news, not something code handles by
// itself. Each entry is the sentence he reads, the sentence of what he does, and the kind of the
// one id that goes with it. Nothing else of a fault ever leaves the server.
//
// A later piece adds its own entry here and calls tellOwner in the transaction of the fact that
// makes it a fault (src/owner/tell.ts). The words are the owner's to approve.

/**
 * What a fault's `about` is: "id", the uuid of one of our own rows; or "day", a calendar day
 * written YYYY-MM-DD. Never anything a buyer or a dealer wrote, and never a provider's id.
 */
export type AboutKind = "id" | "day";

export interface OwnerFaultEntry {
  /** The fixed sentence the owner reads. */
  readonly says: string;
  /** The fixed sentence of what he does. */
  readonly toDo: string;
  readonly about: AboutKind;
}

export const OWNER_FAULTS = {
  // Raised by the sender's pass (src/owner/send.ts) when the provider refused an alert email.
  // Never emailed itself, since the channel is what failed: it is in the list only. Its id is the
  // refused fault's own row.
  owner_alerts_refused: {
    says: "An alert email was refused. Faults are in the list until it is fixed.",
    toDo: "Check the mail provider's settings and the owner's address, then run npm run faults.",
    about: "id",
  },
  // Raised by the dealer list (src/dealers/directory.ts) when a dealer's confirmation email
  // failed, its outcome is not known, or it was not sent in time. Its id is the opt-in's row.
  dealer_confirmation_not_sent: {
    says: "A dealership's confirmation email did not go out, or may not have. It needs a new invite.",
    toDo: "Run npm run dealers -- list to see which store and why, and make it a new invite.",
    about: "id",
  },
  // Raised by the listings desk (src/listings/desk.ts) when the day's spending reached
  // LISTINGS_DAILY_BUDGET_CENTS. Its day is the UTC day the desk counts.
  listings_budget_reached: {
    says: "The day's budget for car listings is used up. Searches and checks are refused until midnight UTC.",
    toDo: "Raise LISTINGS_DAILY_BUDGET_CENTS if the spending is expected, or read the log for what spent it.",
    about: "day",
  },
  // For the deletion of a buyer's data, which raises it when a deletion has not finished after an
  // hour (continueAll in src/deletion/deletions.ts, docs/deletion.md). Its id is the deletion's.
  deletion_stuck: {
    says: "A buyer's deletion has not finished after an hour.",
    toDo: "Run the deletions command to see the step it stopped at, and fix what that step names.",
    about: "id",
  },
  // Raised by the Buying Pass's refunds (src/billing/pass-refund-store.ts, markRefund) when a
  // refund of ours failed after it was made or after 45 days of a short balance (returned,
  // balance_gave_up), and by the pass's reading of the provider (src/billing/pass-store.ts,
  // followProvider) when a refund made at the provider later failed. Its id is the pass's.
  refund_returned_by_bank: {
    says: "A buyer's refund was sent back by their bank. It has to be paid another way.",
    toDo: "Run npm run passes -- owed, pay the buyer another way, then record it with npm run passes -- paid-another-way.",
    about: "id",
  },
  // Raised by the Buying Pass's refunds when a refund's outcome is still unknown as its key's day
  // runs out (src/billing/pass-store.ts, refundDeadlines; markRefund for unknown_after_a_day and
  // unknown_after_replay). Its id is the pass's.
  refund_unknown_after_a_day: {
    says: "A refund's outcome is still unknown after a day. Ask the payment provider's support before anything is tried again.",
    toDo: "Ask the payment provider's support what became of it. npm run passes -- owed lists it, and no command records their answer.",
    about: "id",
  },
  // Raised by the Buying Pass's refunds (markRefund) when the provider holds a refund pending for
  // a short balance (balance_short). Its id is the pass's.
  provider_balance_short: {
    says: "A refund is waiting because the balance at the payment provider is too low.",
    toDo: "Add funds at the payment provider, which then completes the refund itself.",
    about: "id",
  },
  // Raised by the Buying Pass's refunds (src/billing/pass-store.ts, recordRefundRefused) when
  // the provider refused a refund's request, already-refunded included, for any code but a
  // payment it cannot find. Its id is the pass's.
  refund_refused: {
    says: "The payment provider refused a refund and gave a reason. It is in the list of passes owed.",
    toDo: "Run npm run passes -- owed, read the code beside the pass and act on it.",
    about: "id",
  },
  // Raised by the Buying Pass's reading of the provider (src/billing/pass-store.ts,
  // applyPassAnswer) when a pass's payment is first recorded as disputed. Its id is the pass's.
  payment_disputed: {
    says: "A Buying Pass payment was disputed with the buyer's bank. The answer is due at the payment provider.",
    toDo: "Answer or accept the dispute at the payment provider before its deadline.",
    about: "id",
  },
  // Raised by the Buying Pass's refunds (recordRefundRefused) when the provider refused a refund
  // because the payment the pass was paid with does not exist there (resource_missing). Its id is
  // the pass's.
  payment_missing_at_provider: {
    says: "A pass's payment was not found at the payment provider. This is a fault in the code.",
    toDo: "Tell whoever maintains the code: the database should make this impossible.",
    about: "id",
  },
  // Raised by the runner (src/agent/runner.ts, giveUp) in the same transaction that gives an
  // event up after its last try, whatever its kind, a run that kept dying included. Its id is the
  // event's own row.
  event_given_up: {
    says: "An event was given up on after its last try. If it was a buyer's text, they are sent the apology and get no answer.",
    toDo: "Run npm run faults -- event with this id to see its kind and the stored reason, then fix what the reason names.",
    about: "id",
  },
  // Raised by the runner (src/agent/runner.ts) in the transaction that records an event's failed
  // try, or its give-up, when that try and the one before it both failed because the model
  // provider refused us for a cause that is ours: the key, the quota or a model's name. Its day is
  // the UTC day of the second refusal, so it is stored once a day at most.
  model_provider_refusing: {
    says: "The model provider is refusing Ambaron's requests for a cause on our side: the key, the account's quota or a model's name. Buyers' texts are going unanswered.",
    toDo: "Check the key, the billing and the model settings at the model provider. A text given up on meanwhile is sent the apology and is not answered again.",
    about: "day",
  },
  // Raised by the outbox (src/actions/outbox.ts, where it records why an email to a dealer failed)
  // when the email provider refused for the whole account and not for one address: sending
  // paused, the account suspended, a sending identity or domain not verified, the sandbox's
  // limits, credentials or permissions refused, a missing configuration set, the daily quota
  // (DefiniteFailure.accountRefused). Its day is the UTC day of the refusal, so once a day.
  dealer_mail_refused: {
    says: "The email provider is refusing dealer emails for the whole account. Emails that were refused are not sent again.",
    toDo: "Read the provider's own notice, fix the account, and check the passes it touched with npm run dealers -- counts.",
    about: "day",
  },
  // Raised by sign-in by email (src/account/service.ts, emailCodeMailed), in the transaction that
  // records a code's mail as failed, when the email provider refused it for the whole account and
  // not for one address: sending paused, the account suspended, an identity not verified, the
  // sandbox's limits, the credentials (BuyerMailOutcome's `account`). Its day is the UTC day of
  // the refusal, so once a day. While the account is paused this alert's own email cannot go
  // either when it uses the same account: AWS's own email to the account's address is the signal.
  sign_in_mail_refused: {
    says: "The email provider is refusing sign-in code emails for the whole account. Nobody gets a code by email until it is fixed.",
    toDo: "Read the provider's notice sent to the AWS account's email address, fix the account, then ask for a code to check.",
    about: "day",
  },
  // Raised by the Buying Pass's refunds (src/billing/pass-refund-store.ts, markRefund) when a read
  // of the provider records a refund code cannot settle: mismatch, ambiguous_refunds,
  // requires_action, or found_other_refunds (settleRefund). Never for stopped_by_hand, and never
  // beside refund_refused for the same fact. Its id is the pass's, so once for a pass.
  refund_needs_owner: {
    says: "A Buying Pass refund cannot be settled by code. It is in the list of passes owed, with its reason.",
    toDo: "Run npm run passes -- owed, read the reason beside the pass, and settle it at the payment provider.",
    about: "id",
  },
  // --- Step 4: the one-off repair job (docs/repair-job.md). ---
  // Raised by a repair job's refund (src/repair-jobs/store.ts, refundNeedsOwner) when code cannot
  // settle it: the provider refused it, it failed after it was made, it waits on a short balance,
  // its outcome is still unknown as its key's day runs out, or the payment carries refunds that
  // are not ours. Its id is the job's, so once for a job.
  repair_job_refund_needs_owner: {
    says: "A repair job's refund cannot be settled by code. The job's row holds the reason.",
    toDo: "Read the job's refund_reason and refund_detail, and settle the refund at the payment provider or pay the customer another way.",
    about: "id",
  },
  // Raised by a repair job's reading of the provider (src/repair-jobs/store.ts, applyJobAnswer)
  // when the job's payment is first seen disputed. Its id is the job's.
  repair_job_disputed: {
    says: "A repair job's payment was disputed with the customer's bank. The answer is due at the payment provider.",
    toDo: "Answer or accept the dispute at the payment provider before its deadline.",
    about: "id",
  },
} as const satisfies Record<string, OwnerFaultEntry>;

/** A fault's name. A name that is not on the list does not compile. */
export type OwnerFault = keyof typeof OWNER_FAULTS;

/** Every name on the list, in the list's order. */
export const OWNER_FAULT_NAMES: readonly OwnerFault[] = Object.freeze(
  Object.keys(OWNER_FAULTS) as OwnerFault[],
);

/** Whether a value is a name on the list. Object.hasOwn, so "constructor" is none. */
export function isOwnerFault(name: unknown): name is OwnerFault {
  return typeof name === "string" && Object.hasOwn(OWNER_FAULTS, name);
}

/** A uuid as the database writes one: lower case, with its hyphens. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAY = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;

/** Whether a text is a calendar day that exists, written YYYY-MM-DD. */
export function isDay(text: string): boolean {
  const match = DAY.exec(text);
  if (!match) {
    return false;
  }
  const [, year, month, day] = match.map(Number) as [number, number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/**
 * Whether `about` is of the kind the fault declares: a uuid for "id", a real day for "day". This is
 * the guard that keeps a number, an address or a word out of what leaves the server.
 */
export function isAboutOfKind(kind: AboutKind, about: unknown): about is string {
  if (typeof about !== "string") {
    return false;
  }
  return kind === "id" ? UUID.test(about) : isDay(about);
}
