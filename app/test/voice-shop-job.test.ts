// A shop call's job is said to the shop word for word (docs/voice.md, "The shop-call port"), so it
// holds no email address, link or phone number: the port throws before anything is recorded.

import { describe, expect, it } from "vitest";
import type { VoiceEngine } from "../src/voice/engine.js";
import {
  holdsContactDetails,
  type ShopCallRequest,
  VoiceShopCaller,
} from "../src/voice/shop-caller.js";

/** An engine that is on and must never be asked: a refused job reaches nothing. */
function untouchedEngine(): { engine: VoiceEngine; asked: string[] } {
  const asked: string[] = [];
  const engine = {
    on: true,
    record: async () => {
      asked.push("record");
      throw new Error("the engine was asked");
    },
    place: async () => {
      asked.push("place");
      throw new Error("the engine was asked");
    },
  } as unknown as VoiceEngine;
  return { engine, asked };
}

function request(job: string): ShopCallRequest {
  return {
    callId: "call-made-up-0001",
    customerId: "00000000-0000-4000-8000-000000000001",
    shopId: "shop-made-up",
    phoneE164: "+15555550123",
    purpose: "quote",
    vehicle: { year: 2019, make: "Honda", model: "Civic", trim: "EX", mileage: 48_000 },
    job,
    firstName: "Maria",
    window: { notBefore: "2026-12-08T14:00:00.000Z", notAfter: "2026-12-09T21:00:00.000Z" },
  };
}

const REFUSED = [
  "brakes, call me at 305 555 0123",
  "brakes, text (305) 555-0123",
  "brakes, my number is 3055550123",
  "brakes, call 555-0123",
  "brakes, email maria@example.com",
  "brakes, I'm @maria",
  "see https://example.com/quote",
  "see www.example.com",
  "see example.com",
];

const TAKEN = [
  "front brake pads and rotors",
  "oil change at 48,000 miles",
  "a 2019 tire rotation, 4 tires",
  "part 12345-ABC, two sets",
];

describe("a shop call's job", () => {
  it("is refused when it holds an email address, a link or a phone number, before the engine is asked", async () => {
    const { engine, asked } = untouchedEngine();
    const caller = new VoiceShopCaller({
      engine,
      shopNameOf: async () => "Westside Auto Repair",
      callbackNumber: "+15555550100",
    });
    for (const job of REFUSED) {
      expect(holdsContactDetails(job), job).toBe(true);
      await expect(caller.place(request(job)), job).rejects.toThrow(
        "a shop call's job must hold no email address, link or phone number",
      );
    }
    expect(asked).toEqual([]);
  });

  it("takes a mileage, a year, a count and a part number", () => {
    for (const job of TAKEN) {
      expect(holdsContactDetails(job), job).toBe(false);
    }
  });
});
