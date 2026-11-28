// The texts about the buyer's plan that code writes (docs/billing.md, "Fixed wording"). None
// of them is model output. A link goes in only as a placeholder: the address is sealed and put
// in by the outbox at send time, so it is never stored in a message or seen by the model.

import { secretPlaceholder } from "../secrets/vault.js";

/** The name of the sealed value a plan link is kept under in a text's payload. */
export const PLAN_LINK = "plan_link";

const LINK = secretPlaceholder(PLAN_LINK);

/** The text upgrade_to_plus and the past-the-grace "plus" or "upgrade" send. */
export const UPGRADE_TEXT = `Plus is $20 a month: a second check every day, five searches, and more messages. You can start here: ${LINK}`;

/** After a verified delivery moved the buyer to Plus. */
export const NOW_PLUS_TEXT = "You're on Plus. I now check twice a day.";

/** After a verified delivery moved the buyer back to the free plan. */
export const BACK_TO_FREE_TEXT =
  "Your Plus plan has ended, so you're on the free plan. I'm still watching your first search once a day.";

/** Added once a month when a free buyer's text reaches the allowance. */
export const ALLOWANCE_NOTICE_FREE = `That's this month's 30 free messages. I'll keep watching and texting you matches. For more messages and a second daily check, Plus is $20 a month: ${LINK}`;

/** A free buyer past the grace, at most once in 24 hours. */
export const PAST_GRACE_FREE = `I can answer again when the month turns, or right away on Plus: ${LINK} Your matches keep coming either way.`;

/**
 * What a free buyer past the grace is sent when no link can be made (payments are off or the
 * provider did not answer): it offers nothing that cannot be given.
 */
export const PAST_GRACE_NO_LINK =
  "You've reached this month's messages. Your matches keep coming, and I can answer again when the month turns.";

/**
 * A Plus buyer past the grace, at most once in 24 hours. It names the whole message that
 * reaches the page that cancels Plus, which code acts on at every point in the month.
 */
export const PAST_GRACE_PLUS = `${PAST_GRACE_NO_LINK} To change or cancel Plus, text "manage plan".`;

/**
 * The text manage_plan sends. The contract names the tool and gives no words for it, so these
 * are ours, in the same voice.
 */
export const MANAGE_PLAN_TEXT = `You can change your card or cancel Plus here: ${LINK}`;

/** Every past-the-grace line, so that "at most once in 24 hours" counts all of them as one. */
export const PAST_GRACE_LINES = [PAST_GRACE_FREE, PAST_GRACE_PLUS, PAST_GRACE_NO_LINK] as const;
