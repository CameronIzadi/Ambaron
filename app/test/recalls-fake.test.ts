// The recalls stand-in: its fixed answers, which tests and the demo rely on, and its helpers.

import { describe, expect, it } from "vitest";
import { ManualClock } from "../src/core/clock.js";
import { RecallDesk } from "../src/recalls/desk.js";
import { FakeRecalls, fakeRecord } from "../src/recalls/fake.js";
import { RECALL_CODES, RecallLookupError, type RecallResult } from "../src/recalls/types.js";

function desk(fake: FakeRecalls) {
  return new RecallDesk({
    provider: fake,
    clock: new ManualClock("2026-11-29T15:00:00.000Z"),
    dailyMax: 300,
    log: () => {},
  });
}

function summary(result: RecallResult) {
  if (result.outcome === "not_asked") {
    return result.outcome;
  }
  const { checkedAt: _at, ...facts } = result.facts;
  return { outcome: result.outcome, ...facts };
}

describe("the recalls stand-in", () => {
  it("gives the same answers every time for the stand-in listings' cars", async () => {
    const fake = new FakeRecalls();
    const ask = async (year: number, make: string, model: string) =>
      summary(await desk(fake).lookUp({ year, make, model }));
    expect(await ask(2019, "Honda", "CR-V")).toEqual({
      outcome: "listed",
      matched: true,
      campaigns: 3,
      parkWarning: true,
      newestReportedOn: "2022-08-22",
    });
    expect(await ask(2020, "Honda", "CR-V")).toMatchObject({ campaigns: 2, parkWarning: false });
    expect(await ask(2021, "Honda", "CR-V")).toMatchObject({ campaigns: 2, parkWarning: true });
    expect(await ask(2022, "Honda", "CR-V")).toMatchObject({
      campaigns: 3,
      parkWarning: false,
      newestReportedOn: "2024-02-28",
    });
    expect(await ask(2023, "Honda", "CR-V")).toMatchObject({ campaigns: 1 });
    expect(await ask(2024, "Honda", "CR-V")).toMatchObject({ campaigns: 1 });
    for (let year = 2020; year <= 2025; year += 1) {
      expect(await ask(year, "Toyota", "RAV4")).toEqual({
        outcome: "listed",
        matched: true,
        campaigns: 0,
        parkWarning: false,
        newestReportedOn: null,
      });
    }
    expect((await ask(2022, "Mazda", "CX-5")) as unknown).toMatchObject({
      outcome: "not_matched",
      matched: false,
    });
    expect(await ask(2019, "Honda", "CRV")).toMatchObject({ outcome: "not_matched" });
  });

  it("answers in the provider's raw shape, free text, equipment and a broken record among it", async () => {
    const fake = new FakeRecalls();
    const answer = await fake.byVehicle({ year: 2019, make: "Honda", model: "CR-V" });
    if (answer.kind !== "records") {
      throw new Error("expected records");
    }
    expect(answer.records).toHaveLength(5);
    const numbers = answer.records.map(
      (record) => (record as Record<string, unknown>).NHTSACampaignNumber,
    );
    expect(numbers).toContain("19E990104");
    expect(numbers).toContain(19_990_105);
    for (const record of answer.records) {
      expect(Object.keys(record as object)).toEqual(
        expect.arrayContaining(["Summary", "Consequence", "Remedy", "Notes", "ReportReceivedDate"]),
      );
    }
    // A copy each time: a caller who changes it changes nothing kept.
    (answer.records[0] as Record<string, unknown>).NHTSACampaignNumber = "changed";
    const again = await fake.byVehicle({ year: 2019, make: "Honda", model: "CR-V" });
    expect(again.kind === "records" && again.records[0]).toMatchObject({
      NHTSACampaignNumber: "19V990101",
    });
  });

  it("takes answers a test sets, fails once when told to, and counts its calls", async () => {
    const fake = new FakeRecalls();
    const query = { year: 2018, make: "Kia", model: "Sportage" };
    fake.setAnswer(query, [fakeRecord(query, "18V000001", "01/02/2018", { parkOutSide: true })]);
    expect(summary(await desk(fake).lookUp(query))).toMatchObject({
      campaigns: 1,
      parkWarning: true,
    });
    fake.setAnswer({ year: 2019, make: "Honda", model: "CR-V" }, "not_matched");
    expect(summary(await desk(fake).lookUp({ year: 2019, make: "Honda", model: "CR-V" }))).toEqual(
      expect.objectContaining({ outcome: "not_matched" }),
    );
    fake.failNext();
    await expect(fake.byVehicle(query)).rejects.toBeInstanceOf(RecallLookupError);
    // Only the next call fails.
    expect((await fake.byVehicle(query)).kind).toBe("records");
    fake.failNext(new RecallLookupError("custom", { code: RECALL_CODES.timeout }));
    await expect(fake.byVehicle(query)).rejects.toThrow("custom");
    expect(fake.calls).toBe(5);
    expect(fake.queries.at(-1)).toEqual(query);
  });
});
