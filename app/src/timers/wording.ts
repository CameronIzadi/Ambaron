// Every word of a text that a timer sends is built here, by code, from stored values. None
// of it is model output. No relative words such as "tomorrow": a timer can be raised late,
// after quiet hours or a crash, and the text must still be true when the buyer reads it.

/** What the buyer is asked when their search has gone quiet. */
export const STILL_LOOKING_TEXT = "Still looking for a car? Reply and I'll keep watching for you.";

/**
 * The one question a buyer is asked while unasked texts are paced because they have not answered
 * recent ones (docs/alerts.md, rule 13): the provider's last message, with an easy way out. After
 * it nothing unasked goes until they text.
 */
export const STILL_LOOKING_PACED_TEXT =
  "Still looking for a car? Reply and I'll keep watching for you. Or text STOP and I won't text you first anymore.";

/**
 * What the buyer is told when their searches are paused because the question above had no
 * answer (docs/searches.md, rule 10).
 */
export const STILL_LOOKING_PAUSED_TEXT =
  "I have not heard from you in a while, so I have paused your car search. Text me when you want me to start watching again.";
