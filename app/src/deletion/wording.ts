// The fixed sentences of a buyer's deletion (docs/deletion.md, "Words"). Drafts, the owner's to
// approve: nothing here is model output.

/**
 * The one text a deleted buyer is sent, before their rows go, unless they said STOP. Fixed, and
 * sent once whatever becomes of it.
 */
export const LAST_TEXT =
  "Your Ambaron data is deleted and your account is closed. Thanks for trying Ambaron.";

/**
 * What the account page may show when `deleteBuyer` or `check` answers `has_pass_rows`: the buyer
 * has a row in one of the Buying Pass's tables, which this build cannot delete.
 */
export const PASS_REFUSAL_TEXT =
  "We can't delete this account from the website yet because it has a Buying Pass. Nothing was deleted.";
