# Timers, reminders and watches

This note is the contract for the part of Ambaron that speaks first: a reminder before an appointment, a nudge when something the buyer does regularly is due, and a text when a time the buyer asked about opens. It was written on 15 November 2026, before the code, and was brought in line with the code the same day where the code moved. It says what must hold, and leaves the layout of the code to whoever builds it.

Two rules from the research review govern it. Interruptions are controlled in code, not by the model. And a watch compares snapshots in code, so that nothing runs for the buyer unless something moved.

## The rule

**Ambaron texts the buyer unasked only from a stored timer, in words code wrote, inside limits code sets.**

- **A timer starts no model run.** The run for a `timer.fired` event is code alone: it checks the stored rows again, writes fixed wording, and sends one text or none. The model is not asked, so it cannot reword a reminder, add a second text, or decide whether to interrupt the buyer. This is narrower than rule 6 in `AGENTS.md` was when this was written: it let a run started by a timer tell the buyer and take notes. Rule 6 now says a timer starts no model run, and rule 12 there is this rule. The tools for such a run stay as they are, in case a later kind of timer needs the model.
- **Code writes every word.** The texts are constants with stored values put in: names a booking platform gave (cleaned when they were stored), a time read on the business's clock, and for upkeep the label stored when the buyer set it up, cleaned again before it is used.
- **A time the buyer can pick is a stored offer.** When a watch finds a time, code stores it as an offer and texts them a numbered line, through the same record and send as `find_open_times`. Rule 10 is unchanged: `book_offer` books it only when the buyer's own answer picks it.

## What a timer is

A timer is one row: something to tell one customer at or after a time. It holds the customer, the kind, when it is due, what it is about (an appointment, an upkeep item or a watch, each linked with the customer id), and a key that is unique for the thing it is about.

Four kinds exist:

| Kind                   | What it is about                          | When it is due                    |
| ---------------------- | ----------------------------------------- | --------------------------------- |
| `appointment_reminder` | One booking, at the start time it had     | A set time before the appointment |
| `upkeep_due`           | One upkeep item, at the due time it had   | When the item comes due           |
| `watch_found`          | One watch, and the times a poll found new | At once                           |
| `watch_ended`          | One watch that can no longer be checked   | At once                           |

**Who may create one.** Only code, as the owner role, in the housekeeping pass. No tool creates a timer, and the run role cannot write the table apart from noting how a timer ended. What the buyer can do, in a run their own message started, is set up the things timers come from: an upkeep item (`set_upkeep`) and a watch (`watch_open_times`). A booking creates its reminder with no tool at all.

## How a timer is made

Housekeeping runs every minute. Its timer pass does three things, in this order.

1. **Plan.** For each booked appointment whose reminder time is still ahead and that has no timer for its present start time, one timer is written. For each upkeep item that has come due, one timer is written and the item's next due time moves on to the first time after now that is a whole number of cadences later, in the same transaction. One pass plans at most 200 reminders and 200 upkeep items, earliest first, and the rest wait for the next. The key holds the appointment and its start time, or the item and its due time, so planning the same thing twice writes nothing.
2. **Poll watches** (below). A poll that finds something new writes one timer in the same transaction that saves the new snapshot.
3. **Raise.** Each timer that is due and not yet raised is handed to the router as one `timer.fired` event whose id is the timer's own id, and is then marked as raised. Who may be texted now is decided for each customer first, and only then are timers read, so the timers of a customer who is asleep or at their cap do not keep anyone else's waiting. A pass looks at up to 5,000 customers with a timer waiting, longest waiting first, and raises at most 50 timers, earliest due first. The rest wait for the next pass. A hand-over that throws leaves that timer unmarked for the next pass, and the others still go.

Nothing else needs to know about timers. A booking that is cancelled or moved changes its own row, and that is enough: see "Checked again when it fires".

## One timer, one event, one text

- **Raised twice is raised once.** The event's key is the timer's id. The router stores an event once, so a second hand-over, from a second worker or after a crash, is dropped as a duplicate.
- **A crash between the hand-over and the mark** leaves the timer due. The next pass hands it over again, the router drops the duplicate, and the timer is marked.
- **A crash after the event was stored and before it was queued** is the router's own case: `requeueStale` queues it again.
- **A run that dies** is retried like any event, three times in all. The text it sends has one key, made from the timer's id, so a second try finds the first record and sends nothing twice. A text that was written down and not sent is sent by housekeeping, as every text is.
- **A text that an earlier try wrote down is sent by the next try before any check is made again.** The next try looks for the text by its key first. If it is there, that text is sent, or what became of it is reported, whatever the stored rows say by then: housekeeping would send it in any case, and the timer's outcome must say what really happened to it. So a reminder written down a moment before the booking changed can still go out as written.
- **A timer event that is given up on is dropped without a text to the buyer.** The event's row says why. A reminder about a reminder would be worse than the gap.
- **An unknown outcome is not retried,** as for every text. The next run the buyer's own message starts is shown it for a day.

## Checked again when it fires

The run reads the timer and what it is about, in the buyer's scope, and sends nothing when the facts have moved:

- **A reminder** goes out only if the appointment is still `booked`, still starts at the time the timer was made for, and has not started yet. A booking that failed, was never confirmed, was cancelled or was moved gets no reminder from the old timer. A moved booking gets a new timer at the next planning pass, because its start time is new.
- **An upkeep nudge** goes out only if the item still exists and has not been stopped. A deleted item leaves its timer rows behind, with the link to the item emptied: the day's count still holds them, and a timer whose item is gone says nothing.
- **A found time** goes out only if the watch is still live and the time is still open: the business is asked again at that moment, and only times that are still there, have not started and need no deposit are shown. The watch is read once more, under the buyer's lock, in the transaction that writes the list.

How a timer ended (`sent`, or the reason nothing was sent) is written on its row.

A second source of reminders, such as an entry the buyer booked themselves, needs one more planning query and one more loader for the words and the check. The rest is shared.

## Limits on texting the buyer

These are settings, checked in code when a timer is raised and again when its run would send.

- **Checked again when it is handled.** The run of a `timer.fired` event reads the clock under the buyer's lock, at that moment. An event that names a timer before it is due is ignored, and the row is left for its own time. A timer handled inside the buyer's quiet hours or the ten minutes before them is not sent, and its outcome is `skipped: quiet hours`. A timer handled when the buyer has already had the day's cap of unasked texts (below) is not sent, and its outcome is `skipped: daily cap`. Both checks are in the transaction that would write the text, so two timers handled together cannot both find room. A timer skipped this way is not queued again: it is finished, and the buyer hears nothing from it.

- **Quiet hours.** No timer is raised between 9 p.m. and 8 a.m. on the buyer's own clock. A timer that comes due in that time waits and is raised at the first pass after 8 a.m. The buyer's clock is `customers.timezone`. Nothing sets that column yet, so every customer is on its default, `America/New_York`. A timezone that cannot be read is treated as the default. Quiet hours hold everything of the buyer's, an appointment reminder included.
- **The ten minutes before quiet hours.** Nothing is raised in the last ten minutes before the buyer's quiet hours start either (`mustWait`, `TIMER_LIMITS.quietMarginMinutes`). A raised timer is sent by a run that the queue starts a moment later, and that moment must not carry the text into them. The run checks the same limits again before it sends, so a queue that is slower than that is held too.
- **A daily cap.** At most `UNASKED_TEXTS_PER_DAY` (three) unasked texts on the buyer's calendar day, on their own clock (`customers.timezone`): from midnight to midnight where they are, not the last 24 hours. Checks of searches run at fixed times of the buyer's day, so a rolling window would hold one back because of its own alert of the day before, sent a minute later on the clock. One function, `unaskedTextsToday` in `src/timers/unasked.ts`, says how many the buyer has had: `message.send` actions recorded today for a timer (`timerTextKey`) or for an alert (`alertTextKey`, docs/alerts.md) that are `approved`, `sending`, `sent` or `unknown`. A text that failed, a timer whose run found nothing to say and an alert run that sent nothing are not counted. The timer handler, the timer pass, the scheduled check of searches and the alert tool all ask it. The timer pass adds the timers it raised in the last day whose run has not ended, since their texts are not written yet, so that a slow queue cannot let one pass raise more than the cap; within the pass, each timer it raises holds a place. A fourth timer waits for the buyer's next day.
- **One reminder per appointment,** 24 hours before it. A booking made less than 24 hours ahead gets none: the buyer has just been told.
- **One nudge per upkeep item per cadence.** After it, the item is next due one cadence later, whether or not the buyer answers.
- **A watch reports at most three times in one text,** and after a report it is not polled for two hours.

Watches are not polled for a customer who is in their quiet hours, in the ten minutes before them, or at their cap: there would be nobody to tell. Such a watch is put back by one poll interval and comes round again at its next turn.

## The queue

The in-process queue and Inngest are served by the same code. Housekeeping is already one function in both (`Ambaron.housekeeping`, the Inngest cron). The timer pass is part of it, and a raised timer reaches the queue through the router like any event.

## Choices made here that someone should confirm

- **A timer starts no model run.** Every unasked text is fixed wording.
- **One reminder, 24 hours before.** No second one on the day. A booking made inside 24 hours gets none.
- **Quiet hours are 9 p.m. to 8 a.m.** on the buyer's clock, and their clock is New York's until something sets it.
- **Three unasked texts on the buyer's calendar day,** timers and alerts together.
- **An upkeep nudge comes on the due day,** not some days before it, and repeats every cadence until the buyer stops it (`stop_upkeep`).
- **A watch tells the buyer only about times that opened after it was made.**
- **A watch is for one connected business.** Watching every connected business for a service is not built.
- **A watch has no filter by person.**
- **Three live watches, a poll every 15 minutes, 14 days at most, two hours of rest after a report.**
- **A watch ends without a text** when its time runs out or the buyer books, and with one when the business is disconnected.
- **A new list from a watch retires the list the buyer was holding,** as any newer list does. If the buyer was about to answer the older one, the buyer has to ask again.
- **A timer event that fails three times is dropped in silence.**
- **Nothing is raised in the ten minutes before quiet hours,** and nothing checks the hour again when the run sends. A run that starts more than ten minutes late can send in quiet hours.
- **The daily cap counts unasked texts that went out, may have, or are on their way,** and not the timers or alert runs that sent nothing. A text that could not be confirmed is counted; one that failed is not.
- **A text an earlier try wrote down is sent as written,** even if the appointment, the item or the watch has changed since.
- **When more than three times open at once, the three earliest are shown and the rest wait for the watch's next poll,** two hours later.
- **The two hours of rest are counted from the poll that found the times,** not from the moment the text went out.
- **A time that closes and opens again is news again.** Only the last snapshot is compared, so a watch can tell the buyer of the same time twice if it went and came back.
- **A watch on a stretch with 50 or more open times is refused,** and a place and a service give a watch of at most two services.
- **A pass looks at up to 5,000 customers and raises at most 50 timers,** plans at most 200 reminders and 200 upkeep items, and looks at 20 watches.
- **A watch that is held back by quiet hours or the cap is not polled,** so a time that opens and goes in that stretch is missed.

## Not built

Watches for prices or products. Watching several businesses at once. A reminder for something the buyer booked themselves or by phone: only a direct booking has a row to remind them of. A way to set the buyer's timezone or their own quiet hours. Standing permissions.
