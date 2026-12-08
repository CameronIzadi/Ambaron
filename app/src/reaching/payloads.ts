// The payload of a text to a dealer (actions.kind "dealer_text.send"; docs/reaching.md). Written by
// code alone, never a model: a text goes from the thread's live line, read when it is sent. A first
// text also keeps the dealer's number the buyer was shown, so their YES lends a line for that number
// and for no other.

import { z } from "zod";

/** The longest text code sends a dealer: three ordinary segments of a long message. */
export const DEALER_TEXT_OUT_MAX = 459;

export const DealerTextPayload = z
  .strictObject({
    threadId: z.uuid(),
    /** Code's words, with TEXT_DESK_MARKER and TEXT_ADDRESS_MARKER where code fills them in. */
    body: z.string().min(1).max(DEALER_TEXT_OUT_MAX),
    /** "first": the thread's first text, sent on the buyer's YES. "answer": code's reply to a dealer's text. "help": code's answer to HELP. */
    textKind: z.enum(["first", "answer", "help"]),
    /**
     * For "first" only: the dealer's published number the buyer was shown in the question, which the
     * line is lent for at their YES. Code's, from dealer_phones; never a model's.
     */
    toPhone: z
      .string()
      .regex(/^\+1[2-9][0-9]{2}[2-9][0-9]{6}$/)
      .optional(),
  })
  .refine((p) => (p.textKind === "first") === (p.toPhone !== undefined), {
    message: "a first text names the number it was shown for, and no other text names one",
  });
export type DealerTextPayload = z.infer<typeof DealerTextPayload>;
