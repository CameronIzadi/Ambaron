// The parts of searches that need no database (docs/searches.md): how a model's fields are
// held to what a search may be, the query built from them, the read-back's words, when a
// search is checked on the buyer's clock, the buyer's timezone from a ZIP code, what counts
// as a price drop, and the pace of requests to the provider.

import { describe, expect, it } from "vitest";
import type { ListingRow } from "../src/listings/store.js";
import {
  isPriceDrop,
  REQUEST_WINDOW_MS,
  REQUESTS_PER_WINDOW,
  RequestPace,
} from "../src/searches/check.js";
import {
  checkFields,
  NO_POSTAL_CODE,
  NOTHING_NAMED,
  queryOf,
  type SearchFields,
  yearsOf,
} from "../src/searches/fields.js";
import {
  instantOnClock,
  lastCheckAtOrBefore,
  nextCheckAt,
  spreadMinutes,
} from "../src/searches/schedule.js";
import { timezoneOfZip } from "../src/searches/timezone.js";
import { bestNotShown } from "../src/searches/tools.js";
import { readBackText, searchName } from "../src/searches/wording.js";
import { FakePace } from "./search-helpers.js";

const NOW = new Date("2026-11-27T15:00:00.000Z");

function fields(over: Record<string, unknown> = {}): SearchFields {
  const checked = checkFields({ postal_code: "33101", models: ["CR-V"], ...over }, NOW);
  if ("refused" in checked) {
    throw new Error(checked.refused);
  }
  return checked;
}

describe("the fields of a search", () => {
  it("refuses a search with no ZIP code, or one that is not five digits", () => {
    for (const postal_code of [undefined, "", "3310", "331011", "33 101", "ABCDE"]) {
      expect(checkFields({ postal_code, makes: ["Honda"] }, NOW), String(postal_code)).toEqual({
        refused: NO_POSTAL_CODE,
      });
    }
  });

  it("refuses a search with none of make, model and body type, and takes any one of them", () => {
    expect(checkFields({ postal_code: "33101", colors: ["Blue"], price_max: 30_000 }, NOW)).toEqual(
      { refused: NOTHING_NAMED },
    );
    // A list of blanks names nothing either.
    expect(checkFields({ postal_code: "33101", makes: ["  ", ""] }, NOW)).toEqual({
      refused: NOTHING_NAMED,
    });
    for (const named of [{ makes: ["Honda"] }, { models: ["CR-V"] }, { body_types: ["SUV"] }]) {
      expect(checkFields({ postal_code: "33101", ...named }, NOW)).not.toHaveProperty("refused");
    }
  });

  it("refuses years and figures out of range in fixed words", () => {
    for (const over of [
      { year_min: 2030 },
      { year_max: 1970 },
      { year_min: 2024, year_max: 2022 },
      { year_min: 2022.5 },
    ]) {
      expect(
        String((checkFields({ ...CRV_ARGS, ...over }, NOW) as { refused?: string }).refused),
      ).toContain("the years do not make sense");
    }
    for (const over of [
      { price_max: 0 },
      { miles_max: -1 },
      { radius_miles: 501 },
      { radius_miles: 0 },
    ]) {
      expect(
        String((checkFields({ ...CRV_ARGS, ...over }, NOW) as { refused?: string }).refused),
      ).toContain("out of range");
    }
  });

  it("cleans every value, keeps no comma, and keeps a value once whatever its case", () => {
    const kept = fields({
      makes: ["Honda", "honda", "Toyota, Mazda"],
      models: ["CR-V", "https://evil.example/x"],
      features: ["Apple CarPlay", "backup-camera", "no {{secret}}"],
      exclude_previous_use: ["Rental"],
      wishes: "no sunroof, please. www.evil.example",
    });
    expect(kept.makes).toEqual(["Honda", "Toyota Mazda"]);
    expect(kept.models).toEqual(["CR-V"]);
    expect(kept.features).toEqual(["apple_carplay", "backup_camera"]);
    expect(kept.excludePreviousUse).toEqual(["rental"]);
    expect(kept.wishes).toBe("no sunroof, please.");
    expect(kept.radiusMiles).toBe(50);
  });

  it("lists each model year the provider wants, and builds its query from the fields alone", () => {
    expect(yearsOf({ yearMin: 2022, yearMax: 2024 }, NOW)).toEqual([2022, 2023, 2024]);
    expect(yearsOf({ yearMin: 2025, yearMax: null }, NOW)).toEqual([2025, 2026, 2027]);
    expect(yearsOf({ yearMin: null, yearMax: 2010 }, NOW)).toEqual(
      Array.from({ length: 21 }, (_, i) => 1990 + i),
    );
    expect(yearsOf({ yearMin: null, yearMax: null }, NOW)).toEqual([]);
    const query = queryOf(
      fields({ year_min: 2022, wishes: "a sunroof would be lovely", exclude_colors: ["White"] }),
      NOW,
      { limit: 20 },
    );
    expect(query).toMatchObject({
      models: ["CR-V"],
      years: [2022, 2023, 2024, 2025, 2026, 2027],
      excludeColors: ["White"],
      postalCode: "33101",
      radiusMiles: 50,
      vins: [],
      sort: "newest",
      limit: 20,
    });
    // The buyer's free-text wishes never reach the provider.
    expect(JSON.stringify(query)).not.toContain("sunroof");
  });

  it.each([
    [["used"], ["used", "certified"]],
    [["certified"], ["certified"]],
    [["new"], ["new"]],
    [
      ["used", "certified"],
      ["used", "certified"],
    ],
    [
      ["certified", "used"],
      ["used", "certified"],
    ],
    [
      ["new", "used"],
      ["new", "used", "certified"],
    ],
    [[], []],
  ])("asks the provider for %j as %j, and stores the buyer's own words", (inventory, asked) => {
    const kept = fields({ inventory });
    expect(queryOf(kept, NOW, { limit: 20 }).inventory).toEqual(asked);
    // "used" stays "used" in the search and in its read-back: only the query is wider.
    expect(kept.inventory).toEqual(
      (["new", "used", "certified"] as const).filter((kind) => inventory.includes(kind)),
    );
  });

  it("reads a used search back as used, though it asks for certified cars too", () => {
    expect(readBackText(fields({ inventory: ["used"] }), READ_BACK)).toContain(
      "Watching for: used CR-V.",
    );
  });
});

const READ_BACK = { checksPerDay: 1, cars: 0, change: false } as const;

const CRV_ARGS = { postal_code: "33101", models: ["CR-V"] };

describe("the read-back", () => {
  it("says every field in fixed words, as the contract's example does", () => {
    const watched = fields({
      makes: ["Honda", "Toyota", "Mazda"],
      models: ["CR-V", "RAV4", "CX-5"],
      year_min: 2022,
      price_max: 28_000,
      exclude_colors: ["White"],
    });
    expect(readBackText(watched, { checksPerDay: 1, cars: 3, change: false })).toBe(
      [
        "Watching for: 2022 or newer CR-V, RAV4, or CX-5 from Honda, Toyota, or Mazda.",
        "Asking price under $28,000. Any colour but white. Within 50 miles of 33101.",
        "I check once a day and text you when something is worth a look.",
        "",
        "Here are the newest matches.",
      ].join("\n"),
    );
  });

  it.each([
    [3, false, "Here are the newest matches."],
    [2, true, "Here are the newest matches."],
    [1, false, "Here is the newest match."],
    [0, true, "Nothing matches right now, so I will keep looking."],
  ])(
    "ends with %i cards (a change: %s) on the line that leads into the cards",
    (cars, change, lead) => {
      const text = readBackText(fields(), { checksPerDay: 1, cars, change });
      expect(text.split("\n\n")).toEqual([
        expect.stringMatching(/^(Changed\. )?Watching for: /),
        lead,
      ]);
      expect(text.endsWith(`.\n\n${lead}`)).toBe(true);
    },
  );

  it.each([
    [
      3,
      2,
      "Here are the newest matches you have not seen yet. The cars I already showed you keep their numbers.",
    ],
    [
      2,
      1,
      "Here are the newest matches you have not seen yet. The cars I already showed you keep their numbers.",
    ],
    [
      1,
      3,
      "Here is the newest match you have not seen yet. The cars I already showed you keep their numbers.",
    ],
    [
      0,
      3,
      "Nothing new to show you right now: the newest matches are cars you have already seen. They keep their numbers.",
    ],
  ])(
    "ends a change with %i cards and %i carried over on its own line",
    (cars, carriedOver, lead) => {
      const text = readBackText(fields(), { checksPerDay: 1, cars, change: true, carriedOver });
      expect(text.split("\n\n")).toEqual([
        expect.stringMatching(/^Changed\. Watching for: /),
        lead,
      ]);
      // With their numbers still carrying on, said outright too.
      expect(
        readBackText(fields(), {
          checksPerDay: 1,
          cars,
          change: true,
          carriedOver,
          numbersKept: true,
        }),
      ).toBe(text);
    },
  );

  it.each([
    [3, "Here are the newest matches you have not seen yet."],
    [2, "Here are the newest matches you have not seen yet."],
    [1, "Here is the newest match you have not seen yet."],
    [0, "Nothing new to show you right now: the newest matches are cars you have already seen."],
  ])(
    "ends a change with %i cards, whose carried cars' numbers no longer carry on, without promising numbers",
    (cars, lead) => {
      const text = readBackText(fields(), {
        checksPerDay: 1,
        cars,
        change: true,
        carriedOver: 2,
        numbersKept: false,
      });
      expect(text.split("\n\n")).toEqual([
        expect.stringMatching(/^Changed\. Watching for: /),
        lead,
      ]);
    },
  );

  it("names a model with its one make, and says twice a day on a paid plan and when nothing matches", () => {
    const watched = fields({
      makes: ["Honda"],
      inventory: ["used", "certified"],
      miles_max: 60_000,
      drivetrains: ["AWD"],
      features: ["apple_carplay"],
      exclude_previous_use: ["rental", "fleet"],
      radius_miles: 25,
    });
    expect(readBackText(watched, { checksPerDay: 2, cars: 0, change: true })).toBe(
      [
        "Changed. Watching for: used or certified pre-owned Honda CR-V.",
        "Under 60,000 miles. Drivetrain: AWD. With apple carplay. No rental or fleet cars. Within 25 miles of 33101.",
        "I check twice a day and text you when something is worth a look.",
        "",
        "Nothing matches right now, so I will keep looking.",
      ].join("\n"),
    );
  });

  it("never puts the buyer's wishes in a text", () => {
    const watched = fields({ wishes: "no sunroof" });
    expect(readBackText(watched, { checksPerDay: 1, cars: 1, change: false })).not.toContain(
      "sunroof",
    );
    expect(searchName(fields({ models: [], body_types: ["SUV", "Pickup"], year_max: 2020 }))).toBe(
      "2020 or older SUV or Pickup",
    );
  });
});

describe("when a search is checked, on the buyer's clock", () => {
  const SPREAD_ZERO = "00000000-0000-4000-8000-000000000000";
  const nine = [{ hour: 9, minute: 0 }];

  it("moves each search on by 0 to 20 minutes, the same for a search every time", () => {
    const spreads = Array.from({ length: 300 }, (_, i) =>
      spreadMinutes(`${i.toString(16).padStart(8, "0")}-1111-4111-8111-111111111111`),
    );
    expect(Math.min(...spreads)).toBe(0);
    expect(Math.max(...spreads)).toBe(20);
    expect(spreadMinutes(SPREAD_ZERO)).toBe(0);
    expect(spreadMinutes("0000000a-0000-4000-8000-000000000000")).toBe(10);
  });

  it("keeps 9:00 on the buyer's clock across the autumn change from daylight saving time", () => {
    // On Saturday 31 October 2026 New York is four hours behind UTC; from Sunday 1 November, five.
    const saturday = new Date("2026-10-31T12:00:00.000Z");
    const first = nextCheckAt(saturday, {
      times: nine,
      timezone: "America/New_York",
      searchId: SPREAD_ZERO,
    });
    expect(first.toISOString()).toBe("2026-10-31T13:00:00.000Z");
    const second = nextCheckAt(first, {
      times: nine,
      timezone: "America/New_York",
      searchId: SPREAD_ZERO,
    });
    expect(second.toISOString()).toBe("2026-11-01T14:00:00.000Z");
  });

  it("keeps it across the spring change too, and adds the search's spread", () => {
    // Daylight saving time starts on Sunday 8 March 2026.
    const spread = "0000000a-0000-4000-8000-000000000000";
    const saturday = nextCheckAt(new Date("2026-03-07T10:00:00.000Z"), {
      times: nine,
      timezone: "America/New_York",
      searchId: spread,
    });
    expect(saturday.toISOString()).toBe("2026-03-07T14:10:00.000Z");
    const sunday = nextCheckAt(saturday, {
      times: nine,
      timezone: "America/New_York",
      searchId: spread,
    });
    expect(sunday.toISOString()).toBe("2026-03-08T13:10:00.000Z");
  });

  it("takes the plan's times in order, on another clock, and New York's when the zone cannot be read", () => {
    const plus = [
      { hour: 9, minute: 0 },
      { hour: 18, minute: 0 },
    ];
    const after = new Date("2026-11-27T18:00:00.000Z");
    // 10:00 in Los Angeles: the next is 18:00 there.
    expect(
      nextCheckAt(after, {
        times: plus,
        timezone: "America/Los_Angeles",
        searchId: SPREAD_ZERO,
      }).toISOString(),
    ).toBe("2026-11-28T02:00:00.000Z");
    expect(
      nextCheckAt(after, {
        times: plus,
        timezone: "Not/AZone",
        searchId: SPREAD_ZERO,
      }).toISOString(),
    ).toBe("2026-11-27T23:00:00.000Z");
    expect(
      instantOnClock(
        { year: 2026, month: 7, day: 4 },
        { hour: 9, minute: 0 },
        "Pacific/Honolulu",
      ).toISOString(),
    ).toBe("2026-07-04T19:00:00.000Z");
  });

  it("finds yesterday's evening check when it is still ahead just after midnight", () => {
    const late = [{ hour: 23, minute: 55 }];
    const spread = "00000014-0000-4000-8000-000000000000";
    expect(spreadMinutes(spread)).toBe(20);
    // 00:05 on 28 November in New York: the check of the 27th, at 23:55 and 20 minutes, is at 00:15.
    const next = nextCheckAt(new Date("2026-11-28T05:05:00.000Z"), {
      times: late,
      timezone: "America/New_York",
      searchId: spread,
    });
    expect(next.toISOString()).toBe("2026-11-28T05:15:00.000Z");
  });
});

describe("the last check time at or before a moment, which lateness is measured from", () => {
  const SPREAD_ZERO = "00000000-0000-4000-8000-000000000000";
  const SPREAD_TEN = "0000000a-0000-4000-8000-000000000000";
  const nine = [{ hour: 9, minute: 0 }];
  const plus = [
    { hour: 9, minute: 0 },
    { hour: 18, minute: 0 },
  ];
  const last = (
    at: string,
    times: typeof nine,
    searchId = SPREAD_ZERO,
    timezone = "America/New_York",
  ) => lastCheckAtOrBefore(new Date(at), { times, timezone, searchId }).toISOString();

  it("is today's 9:00 from 9:00 on, and yesterday's before it, at one check a day", () => {
    // 28 November 2026: New York is five hours behind UTC, so 9:00 there is 14:00 UTC.
    expect(last("2026-11-28T14:00:00.000Z", nine)).toBe("2026-11-28T14:00:00.000Z");
    expect(last("2026-11-28T13:59:00.000Z", nine)).toBe("2026-11-27T14:00:00.000Z");
    expect(last("2026-11-29T01:30:00.000Z", nine)).toBe("2026-11-28T14:00:00.000Z");
  });

  it("takes the later of two times a day", () => {
    // 18:30, 17:50 and 8:50 in New York.
    expect(last("2026-11-28T23:30:00.000Z", plus)).toBe("2026-11-28T23:00:00.000Z");
    expect(last("2026-11-28T22:50:00.000Z", plus)).toBe("2026-11-28T14:00:00.000Z");
    expect(last("2026-11-28T13:50:00.000Z", plus)).toBe("2026-11-27T23:00:00.000Z");
  });

  it("adds the search's spread, as nextCheckAt does", () => {
    expect(spreadMinutes(SPREAD_TEN)).toBe(10);
    expect(last("2026-11-28T14:05:00.000Z", nine, SPREAD_TEN)).toBe("2026-11-27T14:10:00.000Z");
    expect(last("2026-11-28T14:10:00.000Z", nine, SPREAD_TEN)).toBe("2026-11-28T14:10:00.000Z");
  });

  it("finds yesterday's evening time carried past midnight by the spread", () => {
    const late = [{ hour: 23, minute: 55 }];
    const spread = "00000014-0000-4000-8000-000000000000";
    // 00:20 on 28 November in New York: the check of the 27th, at 23:55 and 20 minutes, was at 00:15.
    expect(last("2026-11-28T05:20:00.000Z", late, spread)).toBe("2026-11-28T05:15:00.000Z");
    // At 00:10 it has not come yet, so the last is the one of the 26th.
    expect(last("2026-11-28T05:10:00.000Z", late, spread)).toBe("2026-11-27T05:15:00.000Z");
  });

  it("keeps 9:00 on the buyer's clock across both changes of daylight saving time", () => {
    // Sunday 1 November 2026: 9:00 is 14:00 UTC; the day before it was 13:00 UTC.
    expect(last("2026-11-01T13:30:00.000Z", nine)).toBe("2026-10-31T13:00:00.000Z");
    expect(last("2026-11-01T14:00:00.000Z", nine)).toBe("2026-11-01T14:00:00.000Z");
    // Sunday 8 March 2026: 9:00 is 13:00 UTC; the day before it was 14:00 UTC.
    expect(last("2026-03-08T12:59:00.000Z", nine)).toBe("2026-03-07T14:00:00.000Z");
    expect(last("2026-03-08T13:00:00.000Z", nine)).toBe("2026-03-08T13:00:00.000Z");
  });

  it("mirrors nextCheckAt: the next time after the last one is the next one after the moment", () => {
    for (const at of [
      "2026-11-28T15:00:00.000Z",
      "2026-11-28T23:30:00.000Z",
      "2026-03-08T06:00:00.000Z",
    ]) {
      const input = { times: plus, timezone: "America/Los_Angeles", searchId: SPREAD_TEN };
      const before = lastCheckAtOrBefore(new Date(at), input);
      expect(before.getTime()).toBeLessThanOrEqual(new Date(at).getTime());
      expect(nextCheckAt(before, input).getTime()).toBe(nextCheckAt(new Date(at), input).getTime());
    }
  });

  it("does not skip the Sunday of a spring-forward: the 23:55 check with a 20-minute spread, at Monday 00:15 EDT", () => {
    const late = [{ hour: 23, minute: 55 }];
    const spread = "00000014-0000-4000-8000-000000000000";
    // Sunday 8 March 2026 at 23:55 and 20 minutes is Monday 00:15 EDT, 04:15 UTC.
    expect(last("2026-03-09T04:15:00.000Z", late, spread)).toBe("2026-03-09T04:15:00.000Z");
    // Asked a minute before it, at Sunday 23:59 EDT, the next is that one.
    expect(
      nextCheckAt(new Date("2026-03-09T03:59:00.000Z"), {
        times: late,
        timezone: "America/New_York",
        searchId: spread,
      }).toISOString(),
    ).toBe("2026-03-09T04:15:00.000Z");
    // Asked at Saturday 23:30 EST with a 9:00 schedule, the next is Sunday's 9:00 EDT.
    expect(
      nextCheckAt(new Date("2026-03-08T04:30:00.000Z"), {
        times: nine,
        timezone: "America/New_York",
        searchId: SPREAD_ZERO,
      }).toISOString(),
    ).toBe("2026-03-08T13:00:00.000Z");
  });

  it("agrees with nextCheckAt every 17 minutes across two weeks around each clock change of 2026: the last at or before the next is the next, and nothing is scheduled between the last and the next", () => {
    const DAY = 86_400_000;
    const zones: { zone: string; changes: string[] }[] = [
      { zone: "America/New_York", changes: ["2026-03-08", "2026-11-01"] },
      { zone: "America/Chicago", changes: ["2026-03-08", "2026-11-01"] },
      // No clock changes there: the same dates, as a control.
      { zone: "America/Phoenix", changes: ["2026-03-08", "2026-11-01"] },
      { zone: "Pacific/Honolulu", changes: ["2026-03-08", "2026-11-01"] },
      { zone: "Europe/Berlin", changes: ["2026-03-29", "2026-10-25"] },
    ];
    const schedules = [nine, plus, [{ hour: 23, minute: 55 }]];
    const searchIds = [SPREAD_ZERO, "00000014-0000-4000-8000-000000000000"];
    let asked = 0;
    const wrong: string[] = [];
    for (const { zone, changes } of zones) {
      for (const change of changes) {
        const start = new Date(`${change}T00:00:00.000Z`).getTime() - 7 * DAY;
        const end = start + 14 * DAY;
        for (const times of schedules) {
          for (const searchId of searchIds) {
            const input = { times, timezone: zone, searchId };
            // Every check time from three days before the window to three after, worked out day
            // by calendar day on the zone's clock, independently of the two functions.
            const slots: number[] = [];
            const first = new Date(start - 3 * DAY);
            for (let d = 0; d <= 20; d += 1) {
              const date = new Date(
                Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), first.getUTCDate() + d),
              );
              const day = {
                year: date.getUTCFullYear(),
                month: date.getUTCMonth() + 1,
                day: date.getUTCDate(),
              };
              for (const time of times) {
                slots.push(
                  instantOnClock(day, time, zone).getTime() + spreadMinutes(searchId) * 60_000,
                );
              }
            }
            for (let at = start; at < end; at += 17 * 60_000) {
              const before = lastCheckAtOrBefore(new Date(at), input).getTime();
              const after = nextCheckAt(new Date(at), input).getTime();
              // Checked by hand and gathered, so that tens of thousands of instants stay quick.
              const holds =
                before <= at &&
                after > at &&
                slots.includes(before) &&
                slots.includes(after) &&
                !slots.some((slot) => slot > before && slot < after) &&
                lastCheckAtOrBefore(new Date(after), input).getTime() === after;
              if (!holds) {
                wrong.push(
                  `${zone} ${JSON.stringify(times)} ${searchId} ${new Date(at).toISOString()}`,
                );
              }
              asked += 1;
            }
          }
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(asked).toBe(5 * 2 * 3 * 2 * Math.ceil((14 * DAY) / (17 * 60_000)));
  }, 120_000);
});

describe("the buyer's timezone from a ZIP code", () => {
  it("reads the timezone a US ZIP code is in, from its point and the zone boundaries", () => {
    expect(timezoneOfZip("33101")).toBe("America/New_York");
    expect(timezoneOfZip("60601")).toBe("America/Chicago");
    expect(timezoneOfZip("85001")).toBe("America/Phoenix");
    expect(timezoneOfZip("90210")).toBe("America/Los_Angeles");
    expect(timezoneOfZip("96813")).toBe("Pacific/Honolulu");
    // Ontario, Oregon keeps Mountain time, which a table by state gets wrong.
    expect(timezoneOfZip("97914")).toBe("America/Boise");
  });

  it("knows nothing of a code it does not hold, or of anything but five digits", () => {
    for (const code of ["00000", "1234", "K1A0B1", "K1A", "__proto__", "constructor", ""]) {
      expect(timezoneOfZip(code), code).toBeUndefined();
    }
  });
});

describe("a price drop (rule 8)", () => {
  const settings = { PRICE_DROP_MIN_DOLLARS: 250, PRICE_DROP_MIN_PERCENT: 1 };

  it("is at least $250 or 1%, whichever is more", () => {
    expect(isPriceDrop(25_000, 24_900, settings)).toBe(false);
    expect(isPriceDrop(25_000, 24_750, settings)).toBe(true);
    expect(isPriceDrop(25_000, 24_700, settings)).toBe(true);
    // 1% of $60,000 is $600, more than $250.
    expect(isPriceDrop(60_000, 59_500, settings)).toBe(false);
    expect(isPriceDrop(60_000, 59_400, settings)).toBe(true);
    expect(isPriceDrop(25_000, 25_000, settings)).toBe(false);
    expect(isPriceDrop(25_000, 26_000, settings)).toBe(false);
  });
});

describe("the pace of requests to the provider", () => {
  it("lets eight through in any ten seconds, and makes the ninth wait for the first to age out", async () => {
    const clock = new FakePace();
    const pace = new RequestPace(clock);
    for (let i = 0; i < REQUESTS_PER_WINDOW; i += 1) {
      await pace.take();
      clock.at += 100;
    }
    expect(clock.waits).toEqual([]);
    await pace.take();
    // The first went at 0; the ninth comes at 800 and waits until 10,000.
    expect(clock.waits).toEqual([REQUEST_WINDOW_MS - 800]);
    expect(clock.at).toBe(REQUEST_WINDOW_MS);
  });
});

describe("the best cars not yet shown", () => {
  const row = (id: string, over: Partial<ListingRow> = {}) =>
    ({
      id,
      status: "considered",
      price: 25_000,
      similarMedian: null,
      similarCount: null,
      ...over,
    }) as ListingRow;

  it("puts the cars furthest under similar cars first, then the newest, and leaves out shown ones", () => {
    const rows = [
      row("newest"),
      row("over", { price: 27_000, similarMedian: 25_000, similarCount: 30 }),
      row("under", { price: 23_000, similarMedian: 25_000, similarCount: 30 }),
      row("few", { price: 20_000, similarMedian: 25_000, similarCount: 9 }),
      row("shown", { status: "shown", price: 10_000, similarMedian: 25_000, similarCount: 30 }),
      row("oldest"),
    ];
    expect(bestNotShown(rows, 5).map((car) => car.id)).toEqual([
      "under",
      "newest",
      "few",
      "oldest",
      "over",
    ]);
    expect(bestNotShown(rows, 2).map((car) => car.id)).toEqual(["under", "newest"]);
  });
});
