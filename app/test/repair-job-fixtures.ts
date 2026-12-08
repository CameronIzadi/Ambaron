// A repair estimate as the free check stores it, for the repair job's tests (docs/repair-job.md).

import type { CheckResult } from "../src/check/store.js";
import { money, none, sampleRepair, text } from "./check-sample.js";

/** A repair estimate read whole: a 2019 Toyota Camry, two lines and a total of $450. */
export function repairResult(totalCents = 45_000): CheckResult {
  const reading = sampleRepair();
  const quantity = reading.vehicle.odometer;
  return {
    kind: "repair",
    documentType: "repair_estimate",
    reading: {
      ...reading,
      parts: [
        {
          description: text("Front brake pads"),
          quantity,
          unitPrice: none,
          lineTotal: money(18_000, "Parts"),
        },
      ],
      labour: [
        {
          description: text("Replace front brake pads"),
          hours: quantity,
          rate: none,
          lineTotal: money(27_000, "Labor"),
        },
      ],
      total: money(totalCents, "Total"),
    },
    findings: [],
    checkedAt: new Date("2026-12-08T12:00:00Z").toISOString(),
  };
}
