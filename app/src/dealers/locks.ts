// The one order of locks for a dealer's no and for what may write to a dealer (docs/dealers.md,
// "A dealer's no"). Every step that writes a suppression, opens a thread, claims an email to a
// dealer for sending, claims a confirmation email, or moves an invite or an opt-in takes its locks
// through lockDealerKeys, and so in this one order:
//
//   1. the buyer's lock (lockCustomer), where there is a buyer;
//   2. each dealer's lock, dealers in the order of their ids;
//   3. each address's lock, addresses lower-cased and in their order;
//   4. only then a row lock of an invite or an opt-in (SELECT ... FOR UPDATE).
//
// All are transaction-scoped advisory locks, held to the commit. So a suppression cannot commit
// between a claim's check and the claim's own commit: the claim holds the dealer's and the
// address's locks across both, and the suppression waits for them (and the reverse). The claim
// that committed first is the cutoff: an email it moved to sending is already on its way.

import type { Tx } from "../db/client.js";
import { lockCustomer, lockKey } from "../db/queries.js";

export async function lockDealerKeys(
  tx: Tx,
  keys: {
    customerId?: string | null | undefined;
    dealerIds?: readonly (string | null | undefined)[];
    addresses?: readonly (string | null | undefined)[];
  },
): Promise<void> {
  if (keys.customerId) {
    await lockCustomer(tx, keys.customerId);
  }
  const dealerIds = [
    ...new Set((keys.dealerIds ?? []).filter((id): id is string => !!id).map(lower)),
  ].sort();
  for (const id of dealerIds) {
    await lockKey(tx, `dealer:${id}`);
  }
  const addresses = [
    ...new Set((keys.addresses ?? []).filter((one): one is string => !!one).map(lower)),
  ].sort();
  for (const address of addresses) {
    await lockKey(tx, `dealer-address:${address}`);
  }
}

function lower(value: string): string {
  return value.trim().toLowerCase();
}
