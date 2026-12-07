# Timers

This note is the contract for the one kind of text Ambaron sends a buyer from a stored timer: the question whether they are still looking, and the pause that follows when they do not answer. It was first written for the product this code was forked from, whose timers were reminders and watches; those were taken out with booking. It is brought in line with the code as it stands on 27 November 2026. The other kind of unasked text, an alert from a check of the buyer's searches, is in `docs/alerts.md`; the two share the limits below.

## The rule

**A timer's text is fixed wording, from a stored timer, inside limits code sets.**

- **A timer starts no model run.** The run for a `timer.fired` event is code alone: it checks the stored rows again, writes fixed wording (`src/timers/wording.ts`), and sends one text or none. The model is not asked, so it cannot reword the text, add a second one, or decide whether to interrupt the buyer. Its trust is `system`.
- **Only code makes a timer.** No tool writes one, and the model cannot raise, schedule or move one.

## What a timer is

A timer is one row in `timers`: something to tell one customer at or after a time. It holds the customer, the kind, when it is due, the moment it was made for (`subject_at`), what it is about (`data`), and a key that is unique for each try at each step, so that planning the same thing twice writes one row.

Three kinds exist. Two are the Buying Pass's (`docs/pass.md`, rule 9): `pass_ending`, the notice `PASS_ENDING_NOTICE_DAYS` before a live pass ends, and `pass_ended`, the text once a pass has ended at its time; their `data` names the pass, `subject_at` is the end or the moment it ended, and their handlers are in `src/billing/pass-timers.ts`, handed to `TimerHandlers` as `more`. Their texts carry their pass, kind and last moment (`MessagePayload.passTimer`), which the outbox's claim checks again (`holdPassTimer`), and the timer pass picks the passes still owed one in its query, before its limit, buyers who said STOP among them: for such a buyer the handler sends nothing and keeps the text (`keepNoticeIfStopped`, ending the timer `kept for the catch-up`), and it is told in the one catch-up text at the buyer's next message, in words written then (`docs/pass.md`, rule 14). The third is `still_looking` (docs/searches.md, "An idle search stops costing money"). Its `data` says which step it is and which searches it names:

| Step    | When it is planned                                                                                                                               | What it sends                                                     |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| `ask`   | The buyer has an active search and has sent no text for `IDLE_ASK_DAYS` (21). With no text at all, the oldest active search's creation stands in | `STILL_LOOKING_TEXT`: whether they are still looking              |
| `pause` | `IDLE_PAUSE_DAYS` (7) after the question was recorded as sent, with no text from the buyer since                                                 | `STILL_LOOKING_PAUSED_TEXT`, and the searches it names are paused |

**Who may create one.** Only the timer pass, as the owner role, in housekeeping. The run role may read the buyer's timers and set `outcome` and `handled_at`, and nothing else (`drizzle/0001_row_security.sql`).

## Pacing

While the texting provider marks the buyer's chat as one-sided, unasked texts follow the provider's ladder (`docs/alerts.md`, rule 13, which says what the provider documents and what has not met it). The timers read it through the same rule (`pacingNow` in `src/timers/pacing.ts`):

- **The ordinary question** (21 quiet days) does not run in a stretch, whatever its rung: the only question of a stretch is the paced one. Outside a stretch it is planned and sent only when pacing is `open` (a stored `critical` or `opted_out` holds it). One that fires when it may not go ends `skipped: paced`, and its step is planned again by the existing rule, a day later and only once it may go.
- **The paced question.** When pacing is `question` (two unasked texts after the stretch began), the timer pass plans the `ask` step itself, marked `paced: true`, with the stretch's start as its subject, due when the ladder says (`PACING_QUESTION_DAYS` calendar days after the latest unasked text) or at the first moment outside quiet hours after it, whether or not the buyer has been quiet for `IDLE_ASK_DAYS`. It names every running search. It is sent only on `question`, and it is the stretch's third text, so pacing is `silent` after it until the buyer texts. It starts no pause clock: `idle_asked_at` is never set from it. A paced question held by quiet hours or the cap is tried again a day later, while pacing is still `question`.
- **The pause** does not run in a stretch either, on any rung, planned before it or not (it ends `skipped: paced`); outside one it is planned and sent only on `open`. For a buyer in a stretch the searches are therefore not paused: they stay active, and their checks run only on the ladder's open rungs (`docs/searches.md`). When the buyer texts, the stretch ends, the existing rule clears `idle_asked_at`, and the checks go on.
- A healthy conversation, or one with no word from the provider, is as before: the question after 21 quiet days and the pause seven days after it (`test/pacing-ladder.test.ts`; the cases of `test/downtime.test.ts` are unchanged).

| Outcome          | When                                                                         |
| ---------------- | ---------------------------------------------------------------------------- |
| `skipped: paced` | pacing allowed neither the question nor the pause when the timer was handled |

## How a timer is made

Housekeeping runs every minute. Its timer pass (`TimerSweep.run` in `src/timers/sweep.ts`) runs first, before the check of searches, and does two things.

1. **Plan.** It looks at up to 200 buyers with an active search who have either been asked or have been quiet for `IDLE_ASK_DAYS`, and takes each one's lock in turn.
   - If they have been asked and have texted since, in any words, `idle_asked_at` is cleared and the searches keep running.
   - If they have been asked and the question they count as asked from was later reported by the provider as not delivered, `idle_asked_at` is cleared: they were not asked after all.
   - If they have been asked, `IDLE_PAUSE_DAYS` have passed and unasked texts are on, one `pause` timer is written.
   - If they have not been asked and a question of this quiet stretch is recorded as sent, and not reported as undelivered, the searches it named get `idle_asked_at` set to the moment it was sent. Only then do they count as asked, so the pause clock never starts from a question that did not reach them.
   - Otherwise, if unasked texts are on, one `ask` timer is written.
   - A step gets a new timer only when it has none yet, or when its last did not reach the buyer: held back by quiet hours, the daily cap or unasked texts turned off (when it was handled, or when its text was to be sent), a text that definitely failed, or one the provider took and later reported as not delivered. The next try is then due a day after the last one, up to 14 tries. A text that could not be confirmed is not tried again: it may have arrived. Each timer is due at the first moment outside the buyer's quiet hours and the ten minutes before them.
2. **Raise.** Each timer that is due and not yet raised is handed to the router as one `timer.fired` event whose id is the timer's own id, and is then marked as raised. Who may be texted now is decided for each customer first, and only then are timers read, so the timers of a buyer who is asleep or at their cap do not keep anyone else's waiting. A pass looks at up to 5,000 customers with a timer waiting, longest waiting first, and raises at most 50 timers, earliest due first. A hand-over that throws leaves that timer unmarked for the next pass, and the others still go.

## One timer, one event, one text

- **Raised twice is raised once.** The event's key is the timer's id. The router stores an event once, so a second hand-over, from a second worker or after a crash, is dropped as a duplicate.
- **A crash between the hand-over and the mark** leaves the timer due. The next pass hands it over again, the router drops the duplicate, and the timer is marked.
- **A crash after the event was stored and before it was queued** is the router's own case: the server's queue finds it at its next look at the database (`waitingCustomers`), and `requeueStale` queues it again.
- **A run that dies** is retried like any event, three times in all. The text has one key, made from the timer's id (`timerTextKey`), so a second try finds the first record and sends nothing twice. A text that was written down and not sent is sent by housekeeping, as every text is, unless the opt-out or quiet hours hold it by then ("Checked again when it is sent", below).
- **A text an earlier try wrote down is sent by the next try before any check is made again,** whatever the stored rows say by then, so that the timer's outcome says what really happened to it.
- **A timer event that is given up on is dropped without a text to the buyer.** The event's row says why.
- **An unknown outcome is not retried,** as for every text.

## Checked again when it fires

The run reads the timer under the buyer's lock, in their scope (`TimerHandlers` in `src/timers/handlers.ts`). An event that names no timer of the buyer's of that kind says nothing. One that names a timer before it is due is ignored, and the row is left for its own time. One already handled ends with the outcome on record. Otherwise, in the one transaction that would write the text, it sends nothing when the facts have moved:

- **unasked texts are off** (`customers.unasked_off_at`, set by the opt-out words in `docs/alerts.md`);
- **the buyer has texted** since the moment the timer was made for;
- **no named search is still running** in the state the step needs: active and not yet asked for `ask`, active and asked for `pause`.

The `pause` step pauses the searches and writes its text in that same transaction, so the searches are never paused without the text being written down. How a timer ended (`sent`, `not confirmed`, or `skipped:` and the reason) is written on its row.

## Limits on texting the buyer

These are settings, checked in code when a timer is planned or raised and again when its run would send. They are shared with alerts (`docs/alerts.md`, rule 6).

- **Quiet hours.** Nothing is raised or sent between `QUIET_HOURS_START` (20, 8 p.m.) and `QUIET_HOURS_END` (9, 9 a.m.) on the buyer's own clock, nor in the ten minutes before quiet hours start (`mustWait` in `src/timers/settings.ts`). Equal hours mean no quiet hours. The buyer's clock is `customers.timezone`: `America/New_York` for a buyer who has none yet, and set from the ZIP code of a search they save (`timezoneOfZip`); a ZIP the lookup does not know leaves it as it was. A timezone that cannot be read is treated as the default. Until 2026-12-01 the hours were 9 p.m. to 8 a.m.; they were moved because the texting platforms the research of that day read (Klaviyo and Postscript) hold texts to Florida buyers outside 8 a.m. to 8 p.m., and Postscript advises 9 a.m. to 8 p.m. "to be safe". Whether Florida's hours apply to these texts at all is counsel's question.
- **The daily cap.** At most `UNASKED_TEXTS_PER_DAY` (3) unasked texts on the buyer's calendar day, from midnight to midnight on their own clock, not the last 24 hours. The count (`unaskedTextsToday` in `src/timers/unasked.ts`) is of the buyer's `message.send` actions whose payload is tagged `unasked: true` (a timer's or an alert's) that went out, may have, or are on their way (approved, sending, sent, unknown). Each is placed on the day it was sent, or, while it has not been, on the day it was recorded, so a text recorded before midnight and sent after it counts on the day it reached the buyer. A text that failed or was ended unsent, a timer whose run sent nothing and an alert run that sent nothing are not counted. The timer pass adds the timers it raised in the last day whose run has not ended and has not yet written its text down, so that a slow queue cannot let one pass raise more than the cap, and a timer whose text is written is counted once, by its text.
- **Checked again when it is handled.** The run reads the clock under the buyer's lock, at that moment. A timer handled inside quiet hours ends `skipped: quiet hours`, and one past the cap ends `skipped: daily cap`. Both checks are in the transaction that would write the text, so two timers handled together cannot both find room. A timer held back this way is finished, and the next try at its step is planned a day later.
- **Checked again when it is sent.** A timer's text is recorded with `unasked: true`. In the one step that claims an action for sending (`Outbox.dispatch`), whatever path sends it (the run itself, a retry of its event, the sweep of approved actions after a crash), such a text is not sent when the buyer has turned unasked texts off or it is their quiet hours at that moment (`isQuiet`: the ten-minute margin is for raising and recording, not for sending). It is marked `failed` with a fixed reason (`UNASKED_HELD` in `src/actions/outbox.ts`), and no notice is raised. Its timer then ends `skipped: quiet hours` or `skipped: unasked texts are off`, as one held back when it was handled, and its step is planned again. The cap is not checked again at this step: the text was counted when it was recorded. A text the buyer's own message asked for (a reply, a plan text, the opt-out confirmation) is never tagged and is sent whatever the hour.

## The queue

The in-process queue and Inngest are served by the same code. Housekeeping is one function in both (`housekeeping` in `src/app.ts`, the Inngest cron). The timer pass is part of it, and a raised timer reaches the queue through the router like any event.

## When the server was not running

At launch housekeeping runs only on the server's own timer: a pass as the server starts and then one a minute while the process runs, never two at a time (`src/workflows/ticker.ts`, covered by `test/stop.test.ts`). Nothing outside the process wakes it. So a timer, or a text, whose time came while nothing ran waits for the first pass after the server is back. Each statement below is proved by `test/downtime.test.ts`, unless it says it was read from the code. Those tests move the clock and then run passes by hand on one app; they do not stop and start a server.

- **A question that came due in the gap is sent once, at the first pass after the server is back.** It is planned at that pass, when it was not planned before, and raised in the same pass when the buyer is awake. One question for one quiet stretch, however long the gap. A timer planned before the gap and due in it is raised the same way: the pass raises every timer whose due time has passed (read from the code).
- **The pause counts its seven days from when the question was sent, not from when it was owed.** Owed on day 21 and sent on day 25 after a gap, the question is followed by the pause on day 32.
- **A pause that came due in the gap comes at the second pass after the server is back, outside quiet hours.** When the server stopped before the pass that follows the question, the first pass back records when the question was sent, and the second plans the pause. Back at 23:00 on day 30, nine and a half days after the question, the pause was due at 9:01 the next morning, the first moment outside quiet hours looked for ten minutes at a time, and was sent then.
- **Downtime never brings the question and the pause closer than `IDLE_PAUSE_DAYS`.** The pause is planned only once seven days have passed since the question was sent. A gap only moves them further apart.
- **Quiet hours and the cap.** A timer due in the gap is not raised while it is the buyer's quiet hours, and stays due. Read from the code and covered by `test/timers.test.ts`: it is not raised for a buyer at the day's cap either, and goes at the first pass they have room. Also read from the code: the timer pass runs before the check in each pass, so after a gap the question goes before any alert of the same pass, and counts toward the day.

### Texts recorded and not sent

- **A reply recorded and not sent is sent at the first pass after a gap of an hour.** After a day it is too old, and is marked failed and never sent. Read from the code and covered by `test/outbox.test.ts`: the limit is six hours, and the buyer's next run is shown such a text among the texts that did not go through.
- **An unasked text recorded and not sent is sent late when the server is back within six hours, outside quiet hours.** Back in quiet hours it is ended unsent (`UNASKED_HELD`) and not sent in the morning. Read from the code: its timer is then planned again a day later, or its alert's cars are offered by the next check.

### The rest of housekeeping

Read from the code (`housekeeping` in `src/app.ts`), and not tested for a gap:

- **A text left mid-send** (`sending` for ten minutes) is marked unknown at the first pass, an hour or a day later alike, and never sent again (`Outbox.sweepStuck`).
- **An event that was stored and never run** is started by the server's queue at its first look at the database, a few seconds after a server is back, whatever the event's age (`Router.waitingCustomers`, covered by `test/two-instances.test.ts`). After an hour or a day the buyer's text is answered then, that long late. A check's event is run too, and sends nothing once it is more than `CHECK_LATE_HOURS` (6) old: the next check offers its cars (`docs/searches.md`, "When the server was not running", covered by `test/downtime.test.ts`). A timer's event has no such limit, and its own checks decide. **One whose run was cut off** by a stop signal was let go of as the server stopped and is started the same way; one cut off by a crash is taken over once its hold is ten minutes old.
- **Emails to customers that housekeeping owes** (`MailHousekeeping` in `src/alerts/mail-housekeeping.ts`, after the checks, only with buyer mail on): the idle pause by email of a search nobody has read for `MAIL_IDLE_PAUSE_DAYS`, and the one reminder of a Buying Pass credit about to lapse unstarted (`docs/alerts.md`, "Alerts by email"). Each email is recorded in the transaction that makes its change, under a key of its own, so a gap only delays it. The `still_looking` question and pause are planned only for a buyer Ambaron texts (`channelOf`).
- **Old sign-ups, sign-in links and ended sessions** are removed at the first pass, as their age says; a gap only delays it (`Account.sweep` in `src/account/service.ts`).
- **Numbers that were turned away** are forgotten at the first pass once their time is up; a gap only delays it (`Router.sweepTurnedAway`).
- **Stored cars whose time is up** are deleted at the first pass, after that pass's checks (`ListingSweep.run`). A gap of more than seven days can let a car of a search's backlog run out unoffered.
- **The payment provider is asked again** for every buyer whose ask is owed, five buyers a pass, last in the pass (`Billing.reconcile`). Only a delivery the server received sets an ask owed: one the provider sent while nothing ran is the provider's to send again.

### Seen and not changed

- **A pause owed in the gap comes as soon as the server is back.** A buyer asked nine and a half days before is paused the next morning, with no word in between.
- **An unasked text held in quiet hours after a gap is never sent.** The buyer hears of its news only from its timer's next try or the next check.
- **A Buying Pass's timer held by quiet hours can miss its own cutoff in the hour the 2026-12-01 change added.** Read from the code (`src/billing/pass-timers.ts`) and not tested. A due timer is not raised in quiet hours and goes at the first pass after they end, now 9:00 rather than 8:00, and its handler then checks its cutoff on the clock of that moment: `pass_ending` is skipped once the pass ends within `PASS_NOTICE_LAST_HOURS` (24), and `pass_ended` once the pass ended more than `PASS_ENDED_TEXT_DAYS` (3) ago, and the outbox drops a recorded one at its claim past the same moment (`holdPassTimer`). So a notice due at 08:30 after downtime, whose cutoff is 08:45, is raised at 9:00 and dropped as too late, where the old hours would have sent it at 08:30; the same holds for a cutoff between 19:50 and 20:50 now that quiet hours start at 20:00. Kept: it needs a cutoff that falls in one of the added hours (08:00 to 09:00, or 19:50 to 20:50, since nothing is raised in the ten minutes before quiet hours) and a timer that comes due before it, after downtime or otherwise, while texts are held, and a run the buyer's own text starts is still told the pass's state in its note (`buyer_pass`).

## Choices made here that someone should confirm

- **A timer starts no model run.** Every timer's text is fixed wording. (An alert does ask a model: `docs/alerts.md`.)
- **The question after 21 days with no text, and the pause 7 days after it was sent.**
- **Any text from the buyer after the question keeps the searches running,** in any words.
- **A step whose text did not reach the buyer (held back, definitely failed, or reported undelivered) is tried again a day later, up to 14 times.** One that could not be confirmed is not.
- **Quiet hours are 8 p.m. to 9 a.m.** (since 2026-12-01; 9 p.m. to 8 a.m. before) on the buyer's clock, and their clock is New York's until a saved search's ZIP code sets it.
- **Three unasked texts on the buyer's calendar day,** timers and alerts together.
- **A timer event that fails three times is dropped in silence.**
- **A text an earlier try wrote down is sent as written,** even if the searches have changed since.
- **The daily cap counts unasked texts that went out, may have, or are on their way,** and not the timers or alert runs that sent nothing. A text that could not be confirmed is counted; one that failed is not.
- **An unasked text held when it was to be sent is marked `failed`,** as an approved text too old to send is, and the buyer's next conversation run does not see it among the texts that did not go through: no text tagged `unasked` is listed there, since its timer's step is tried again a day later, or its alert's cars are offered by the next check.
- **A pass looks at up to 200 quiet buyers and 5,000 customers with a timer waiting, and raises at most 50 timers.**
- **Pacing** (Cameron's decision of 30 November 2026, "Yes, pace them"; the details are the lead's design, to confirm): a stretch outlasts the provider's return to healthy and ends only on the buyer's text; the question comes three calendar days after the second text of a stretch; the paced question's new words, "Still looking for a car? Reply and I'll keep watching for you. Or text STOP and I won't text you first anymore."; no pause during a stretch; and our own switch for unasked texts is never written from the provider's status.

## Not built

A way for the buyer to set their own timezone or quiet hours. Any other kind of timer.
