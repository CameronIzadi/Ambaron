// Thread addresses (docs/dealers.md, "The thread address"). Each thread between one buyer and
// one dealer or shipper has an address of its own on our subdomain, random and never reused.
// A dealer's reply finds its thread by the address it was sent to and by nothing else: no part
// of an address is read for meaning, and an inbound address is compared lower-cased and whole.

import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { dealerThreads, type ReachedBy } from "../db/schema/pass.js";
import type { Counterparty } from "./types.js";
import { emailFault } from "./types.js";

/**
 * The letters and digits a thread address is written in: lower case, with none that a person
 * retyping it could misread (no 0, o, 1 or l). Thirty-two of them, so each carries five bits.
 */
export const ADDRESS_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";
/** The random part's length: 16 characters of five bits, 80 bits from node:crypto. */
const RANDOM_LENGTH = 16;
/** How many fresh addresses are tried when one is taken, which at 80 bits never happens. */
const TRIES = 5;

/**
 * A fresh address on the domain: "q-" and 80 random bits in ADDRESS_ALPHABET. No "+", which some
 * dealers' forms and mail systems strip or refuse.
 */
export function threadAddress(domain: string): string {
  const bytes = randomBytes(10);
  let bits = 0;
  let held = 0;
  let out = "";
  for (const byte of bytes) {
    held = (held << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ADDRESS_ALPHABET[(held >> bits) & 31];
    }
    held &= (1 << bits) - 1;
  }
  if (out.length !== RANDOM_LENGTH) {
    throw new Error("a thread address came out the wrong length");
  }
  return `q-${out}@${domain.toLowerCase()}`;
}

/** An inbound address as it is compared with a thread's: trimmed and lower-cased, nothing more. */
export function comparedAddress(address: string): string {
  return address.trim().toLowerCase();
}

/**
 * Opens a thread for the buyer whose scope the transaction is in, on a fresh address, and
 * returns it. A taken address is never given out again: on a collision a new one is tried.
 * The other side's address must be one code writes (emailFault's check).
 */
export async function openThread(
  tx: Tx,
  input: {
    customerId: string;
    counterparty: Counterparty;
    theirAddress: string;
    domain: string;
    /** What a dealer's thread of a Buying Pass is about (openDealerThread in open-thread.ts). */
    about?:
      | {
          passId: string;
          listingId: string | null;
          dealerId: string;
          wave: 1 | 2;
          reachedBy: ReachedBy;
        }
      | undefined;
  },
): Promise<typeof dealerThreads.$inferSelect> {
  const theirAddress = comparedAddress(input.theirAddress);
  for (let tried = 0; tried < TRIES; tried += 1) {
    const ourAddress = threadAddress(input.domain);
    const fault = emailFault({
      from: ourAddress,
      to: theirAddress,
      counterparty: input.counterparty,
      subject: "x",
      text: "x",
    });
    if (fault) {
      throw new Error(`a thread cannot be opened: ${fault}`);
    }
    const [opened] = await tx
      .insert(dealerThreads)
      .values({
        customerId: input.customerId,
        counterparty: input.counterparty,
        ourAddress,
        theirAddress,
        ...(input.about ?? {}),
      })
      .onConflictDoNothing({ target: dealerThreads.ourAddress })
      .returning();
    if (opened) {
      return opened;
    }
  }
  throw new Error("no free thread address was found");
}

/** The buyer's thread with this id, in the transaction's scope, or undefined. */
export async function threadById(
  tx: Tx,
  threadId: string,
): Promise<typeof dealerThreads.$inferSelect | undefined> {
  const [thread] = await tx
    .select()
    .from(dealerThreads)
    .where(eq(dealerThreads.id, threadId))
    .limit(1);
  return thread;
}
