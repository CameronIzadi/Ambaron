// The recalls desk's list of counted campaigns (docs/recalls.md, "The campaigns behind a
// count"): the same four fields, the same campaigns the count counts, from the same cache and
// under the same cap, and nothing changed for lookUp's callers. Nothing reaches the network.

import { describe, expect, it } from "vitest";
import { ManualClock } from "../src/core/clock.js";
import { campaignsFrom, factsFrom, RecallDesk } from "../src/recalls/desk.js";
import { FakeRecalls } from "../src/recalls/fake.js";
import type { RecallAnswer, RecallProvider, RecallQuery } from "../src/recalls/types.js";

const START = "2026-12-08T15:00:00.000Z";
const CRV: RecallQuery = { year: 2019, make: "Honda", model: "CR-V" };
const MARK = "FREE-TEXT-MARK-3f1a";

function record(over: Record<string, unknown>): Record<string, unknown> {
  return {
    NHTSACampaignNumber: "19V000001",
    parkIt: false,
    parkOutSide: false,
    ReportReceivedDate: "05/12/2019",
    Summary: `${MARK} this car has no recall`,
    Remedy: MARK,
    ...over,
  };
}

function counting(answer: RecallAnswer): RecallProvider & { calls: number } {
  const provider = {
    name: "stub",
    calls: 0,
    async byVehicle() {
      provider.calls += 1;
      return answer;
    },
  };
  return provider;
}

function desk(provider: RecallProvider | undefined, dailyMax = 300) {
  return new RecallDesk({
    provider,
    clock: new ManualClock(START),
    dailyMax,
    log: () => {},
  });
}

describe("the campaigns behind a count", () => {
  it("lists exactly the campaigns the count counts, each once, newest first", () => {
    const records = [
      record({ NHTSACampaignNumber: "19V000001", ReportReceivedDate: "05/12/2019" }),
      record({ NHTSACampaignNumber: "21V000002", ReportReceivedDate: "01/02/2021", parkIt: true }),
      // Listed twice: the newer date and the warning of either record are kept.
      record({ NHTSACampaignNumber: "20V000003", ReportReceivedDate: "10/03/2020" }),
      record({
        NHTSACampaignNumber: "20V000003",
        ReportReceivedDate: "11/03/2020",
        parkOutSide: true,
      }),
      // Equipment, malformed and not a record: none counts.
      record({ NHTSACampaignNumber: "06E023000" }),
      record({ NHTSACampaignNumber: "19v000004" }),
      "not a record",
      record({ NHTSACampaignNumber: "22V000005", ReportReceivedDate: "not a date" }),
    ];
    const list = campaignsFrom(records);
    expect(list).toEqual([
      { campaign: "21V000002", reportedOn: "2021-02-01", parkWarning: true },
      { campaign: "20V000003", reportedOn: "2020-03-11", parkWarning: true },
      { campaign: "19V000001", reportedOn: "2019-12-05", parkWarning: false },
      { campaign: "22V000005", reportedOn: null, parkWarning: false },
    ]);
    expect(list.length).toBe(factsFrom(records).campaigns);
    expect(JSON.stringify(list)).not.toContain(MARK);
  });

  it("orders campaigns of one date by number, whatever order the provider gave", () => {
    const one = campaignsFrom([
      record({ NHTSACampaignNumber: "19V000009" }),
      record({ NHTSACampaignNumber: "19V000002" }),
    ]);
    const other = campaignsFrom([
      record({ NHTSACampaignNumber: "19V000002" }),
      record({ NHTSACampaignNumber: "19V000009" }),
    ]);
    expect(one).toEqual(other);
    expect(one.map((c) => c.campaign)).toEqual(["19V000002", "19V000009"]);
  });

  it("gives the list beside a listed answer, with the same facts lookUp gives", async () => {
    const recalls = desk(new FakeRecalls());
    const plain = await recalls.lookUp(CRV);
    const withList = await recalls.lookUpCampaigns(CRV);
    expect(withList.outcome).toBe("listed");
    if (withList.outcome !== "listed" || plain.outcome !== "listed") {
      throw new Error("expected listed");
    }
    expect(withList.facts).toEqual(plain.facts);
    expect(withList.list.length).toBe(plain.facts.campaigns);
    expect(withList.list.some((c) => c.parkWarning)).toBe(plain.facts.parkWarning);
    // lookUp's answer is unchanged: no list on it.
    expect("list" in plain).toBe(false);
  });

  it("shares the cache and the cap with lookUp: one request for both", async () => {
    const provider = counting({ kind: "records", records: [record({})] });
    const recalls = desk(provider);
    await recalls.lookUp(CRV);
    await recalls.lookUpCampaigns(CRV);
    await recalls.lookUpCampaigns({ year: 2019, make: "HONDA", model: "cr-v" });
    expect(provider.calls).toBe(1);
    expect(recalls.requestsToday()).toBe(1);
  });

  it("never reads a miss, the cap or a failure as an empty list", async () => {
    const missed = await desk(counting({ kind: "not_matched" })).lookUpCampaigns(CRV);
    expect(missed.outcome).toBe("not_matched");
    expect("list" in missed).toBe(false);

    const capped = await desk(counting({ kind: "records", records: [] }), 0).lookUpCampaigns(CRV);
    expect(capped).toMatchObject({ outcome: "not_asked", reason: "over_cap" });

    const failing: RecallProvider = {
      name: "failing",
      async byVehicle() {
        throw new Error(`${MARK} socket said something`);
      },
    };
    const failed = await desk(failing).lookUpCampaigns(CRV);
    expect(failed).toMatchObject({ outcome: "not_asked", reason: "failed" });
    expect(JSON.stringify(failed)).not.toContain(MARK);

    const off = await desk(undefined).lookUpCampaigns(CRV);
    expect(off).toMatchObject({ outcome: "not_asked", reason: "off" });
  });

  it("hands out copies, so a caller cannot change what is kept", async () => {
    const recalls = desk(counting({ kind: "records", records: [record({})] }));
    const first = await recalls.lookUpCampaigns(CRV);
    if (first.outcome !== "listed") {
      throw new Error("expected listed");
    }
    const [head] = first.list;
    if (head) {
      head.campaign = "changed";
    }
    first.list.push({ campaign: "99V999999", reportedOn: null, parkWarning: true });
    const second = await recalls.lookUpCampaigns(CRV);
    if (second.outcome !== "listed") {
      throw new Error("expected listed");
    }
    expect(second.list).toEqual([
      { campaign: "19V000001", reportedOn: "2019-12-05", parkWarning: false },
    ]);
  });

  it("gives an empty list for a model the provider knows with no campaign", async () => {
    const result = await desk(new FakeRecalls()).lookUpCampaigns({
      year: 2022,
      make: "Toyota",
      model: "RAV4",
    });
    expect(result).toMatchObject({ outcome: "listed", list: [], facts: { campaigns: 0 } });
  });
});
