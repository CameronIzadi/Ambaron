// Every word of a text that a timer sends is built here, by code, from stored values. None
// of it is model output. No relative words such as "tomorrow": a timer can be raised late,
// after quiet hours or a crash, and the text must still be true when the buyer reads it.

/** What the buyer is asked when their search has gone quiet. */
export const STILL_LOOKING_TEXT = "Still looking for a car? Reply and I'll keep watching for you.";
