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
