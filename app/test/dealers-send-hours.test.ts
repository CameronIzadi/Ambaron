// Dealers' send hours (src/dealers/send-hours.ts): the days and hours on Florida's clock in which
// a first email or a follow-up is recorded, at the edges of the hours and of the days, and on both
// sides of each clock change of 2026 and 2027 in America/New_York.

import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { businessDaysBetween, FLORIDA_TIMEZONE } from "../src/dealers/open-thread.js";
import { inDealerSendHours, type SendHoursSettings } from "../src/dealers/send-hours.js";

const settings = (days?: string, hours?: string): SendHoursSettings =>
  loadConfig({
    ...(days ? { DEALER_SEND_DAYS: days } : {}),
    ...(hours ? { DEALER_SEND_HOURS: hours } : {}),
  } as NodeJS.ProcessEnv);

const DEFAULTS = settings();
const at = (iso: string) => new Date(iso);
/** One millisecond before a moment. */
const justBefore = (iso: string) => new Date(at(iso).getTime() - 1);
const inHours = (moment: Date, given = DEFAULTS) => inDealerSendHours(moment, given);

describe("dealers' send hours, Monday to Saturday from 8:00 up to 18:00 by default", () => {
  it("opens at 8:00 and closes at 18:00 on Florida's clock, to the millisecond", () => {
    // Tuesday 1 December 2026, Eastern Standard Time (UTC-5).
    expect(inHours(justBefore("2026-12-01T13:00:00Z"))).toBe(false);
    expect(inHours(at("2026-12-01T13:00:00Z"))).toBe(true);
    expect(inHours(justBefore("2026-12-01T23:00:00Z"))).toBe(true);
    expect(inHours(at("2026-12-01T23:00:00Z"))).toBe(false);
    // Wednesday 1 July 2026, Eastern Daylight Time (UTC-4).
    expect(inHours(justBefore("2026-07-01T12:00:00Z"))).toBe(false);
    expect(inHours(at("2026-07-01T12:00:00Z"))).toBe(true);
    expect(inHours(justBefore("2026-07-01T22:00:00Z"))).toBe(true);
    expect(inHours(at("2026-07-01T22:00:00Z"))).toBe(false);
  });

  it("is open on Monday and Saturday and closed all Sunday, by Florida's date and not UTC's", () => {
    // Saturday 5 December 2026 at 17:59 in Florida is already Saturday night in UTC.
    expect(inHours(at("2026-12-05T22:59:00Z"))).toBe(true);
    // Sunday 6 December 2026 at noon.
    expect(inHours(at("2026-12-06T17:00:00Z"))).toBe(false);
    // Monday 7 December 2026 at 8:00, which is 13:00 UTC.
    expect(inHours(at("2026-12-07T13:00:00Z"))).toBe(true);
    // Sunday 6 December at 23:30 in Florida is Monday in UTC: Sunday's, by Florida's date.
    expect(inHours(at("2026-12-07T04:30:00Z"), settings("1-7", "0-24"))).toBe(true);
    expect(inHours(at("2026-12-07T04:30:00Z"), settings("1-6", "0-24"))).toBe(false);
    // Monday from 0:00 exactly to the moment before Tuesday's 0:00, with every hour open.
    const mondays = settings("1", "0-24");
    expect(inHours(justBefore("2026-12-07T05:00:00Z"), mondays)).toBe(false);
    expect(inHours(at("2026-12-07T05:00:00Z"), mondays)).toBe(true);
    expect(inHours(justBefore("2026-12-08T05:00:00Z"), mondays)).toBe(true);
    expect(inHours(at("2026-12-08T05:00:00Z"), mondays)).toBe(false);
  });

  it("keeps its hours on both sides of the clock change of 8 March 2026", () => {
    // Saturday 7 March: standard time.
    expect(inHours(justBefore("2026-03-07T13:00:00Z"))).toBe(false);
    expect(inHours(at("2026-03-07T13:00:00Z"))).toBe(true);
    expect(inHours(justBefore("2026-03-07T23:00:00Z"))).toBe(true);
    expect(inHours(at("2026-03-07T23:00:00Z"))).toBe(false);
    // Monday 9 March: daylight time, an hour earlier in UTC.
    expect(inHours(justBefore("2026-03-09T12:00:00Z"))).toBe(false);
    expect(inHours(at("2026-03-09T12:00:00Z"))).toBe(true);
    expect(inHours(justBefore("2026-03-09T22:00:00Z"))).toBe(true);
    expect(inHours(at("2026-03-09T22:00:00Z"))).toBe(false);
    // On the Sunday itself, with Sunday open from 1:00 to 3:00: 1:59 standard time is inside, and
    // the next moment is 3:00 daylight time, outside. The hour from 2:00 never happens.
    const sunday = settings("7", "1-3");
    expect(inHours(at("2026-03-08T06:00:00Z"), sunday)).toBe(true);
    expect(inHours(justBefore("2026-03-08T07:00:00Z"), sunday)).toBe(true);
    expect(inHours(at("2026-03-08T07:00:00Z"), sunday)).toBe(false);
  });

  it("keeps its hours on both sides of the clock change of 1 November 2026", () => {
    // Saturday 31 October: daylight time.
    expect(inHours(justBefore("2026-10-31T12:00:00Z"))).toBe(false);
    expect(inHours(at("2026-10-31T12:00:00Z"))).toBe(true);
    expect(inHours(justBefore("2026-10-31T22:00:00Z"))).toBe(true);
    expect(inHours(at("2026-10-31T22:00:00Z"))).toBe(false);
    // Monday 2 November: standard time, an hour later in UTC.
    expect(inHours(at("2026-11-02T12:00:00Z"))).toBe(false);
    expect(inHours(justBefore("2026-11-02T13:00:00Z"))).toBe(false);
    expect(inHours(at("2026-11-02T13:00:00Z"))).toBe(true);
    expect(inHours(justBefore("2026-11-02T23:00:00Z"))).toBe(true);
    expect(inHours(at("2026-11-02T23:00:00Z"))).toBe(false);
    // On the Sunday itself the hour from 1:00 happens twice, and is inside both times.
    const sunday = settings("7", "1-2");
    expect(inHours(at("2026-11-01T05:30:00Z"), sunday)).toBe(true);
    expect(inHours(at("2026-11-01T06:30:00Z"), sunday)).toBe(true);
    expect(inHours(at("2026-11-01T07:00:00Z"), sunday)).toBe(false);
  });

  it("keeps its hours on both sides of the clock changes of 14 March and 7 November 2027", () => {
    // Saturday 13 March 2027, standard time; Monday 15 March, daylight time.
    expect(inHours(justBefore("2027-03-13T13:00:00Z"))).toBe(false);
    expect(inHours(at("2027-03-13T13:00:00Z"))).toBe(true);
    expect(inHours(at("2027-03-13T23:00:00Z"))).toBe(false);
    expect(inHours(justBefore("2027-03-15T12:00:00Z"))).toBe(false);
    expect(inHours(at("2027-03-15T12:00:00Z"))).toBe(true);
    expect(inHours(justBefore("2027-03-15T22:00:00Z"))).toBe(true);
    expect(inHours(at("2027-03-15T22:00:00Z"))).toBe(false);
    // Saturday 6 November 2027, daylight time; Monday 8 November, standard time.
    expect(inHours(at("2027-11-06T12:00:00Z"))).toBe(true);
    expect(inHours(at("2027-11-06T22:00:00Z"))).toBe(false);
    expect(inHours(at("2027-11-08T12:00:00Z"))).toBe(false);
    expect(inHours(at("2027-11-08T13:00:00Z"))).toBe(true);
    expect(inHours(justBefore("2027-11-08T23:00:00Z"))).toBe(true);
    expect(inHours(at("2027-11-08T23:00:00Z"))).toBe(false);
    // The Sundays themselves are closed by default.
    expect(inHours(at("2027-03-14T16:00:00Z"))).toBe(false);
    expect(inHours(at("2027-11-07T16:00:00Z"))).toBe(false);
  });

  it("follows the days and hours a setting gives", () => {
    const weekdays = settings("1-5", "9-17");
    // Saturday 5 December 2026 at noon, and Friday 4 December at 9:00 and at 17:00.
    expect(inHours(at("2026-12-05T17:00:00Z"), weekdays)).toBe(false);
    expect(inHours(justBefore("2026-12-04T14:00:00Z"), weekdays)).toBe(false);
    expect(inHours(at("2026-12-04T14:00:00Z"), weekdays)).toBe(true);
    expect(inHours(justBefore("2026-12-04T22:00:00Z"), weekdays)).toBe(true);
    expect(inHours(at("2026-12-04T22:00:00Z"), weekdays)).toBe(false);
  });
});

describe("business days, unchanged by sharing the clock", () => {
  it("still counts a first email on Friday at ten as three business days on Wednesday at ten", () => {
    // Friday 4 December 2026 at 10:00 and Wednesday 9 December at 10:00, Eastern Standard Time.
    const friday = at("2026-12-04T15:00:00Z");
    expect(businessDaysBetween(friday, at("2026-12-09T15:00:00Z"), FLORIDA_TIMEZONE)).toBe(3);
    expect(businessDaysBetween(friday, justBefore("2026-12-09T15:00:00Z"), FLORIDA_TIMEZONE)).toBe(
      2,
    );
  });
});
