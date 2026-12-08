// Telnyx's Number Lookup (src/voice/telnyx-lookup.ts) and the stand-in (src/voice/stand-in-lookup.ts).
// Nothing reaches the network. Every key and number here is made up.

import { describe, expect, it } from "vitest";
import { StandInLineLookup } from "../src/voice/stand-in-lookup.js";
import { TelnyxLineLookup } from "../src/voice/telnyx-lookup.js";

const API_KEY = "KEYlookup-test-key-that-must-not-leak";
const PHONE = "+13055550177";

function answering(status: number, body: unknown, urls: string[] = [], inits: RequestInit[] = []) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    urls.push(String(input));
    inits.push(init ?? {});
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
}

function record(carrierType: unknown, extra: Record<string, unknown> = {}) {
  return {
    data: {
      record_type: "number_lookup",
      phone_number: PHONE,
      valid_number: true,
      carrier: { name: "Example Carrier", type: carrierType },
      ...extra,
    },
  };
}

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    const message = (error as Error).message;
    expect(message).not.toContain(API_KEY);
    expect(message).not.toContain("5550177");
    return message;
  }
  throw new Error("expected a throw");
}

describe("Telnyx's number lookup", () => {
  it("is one GET with the key, for the carrier, and maps the plain types", async () => {
    const urls: string[] = [];
    const inits: RequestInit[] = [];
    const lookup = new TelnyxLineLookup({
      apiKey: API_KEY,
      fetch: answering(200, record("fixed line"), urls, inits),
    });
    expect(await lookup.lineType(PHONE)).toBe("landline");
    expect(urls).toEqual([`https://api.telnyx.com/v2/number_lookup/${PHONE}?type=carrier`]);
    expect(inits[0]?.method).toBe("GET");
    expect(new Headers(inits[0]?.headers).get("authorization")).toBe(`Bearer ${API_KEY}`);
    for (const [type, ours] of [
      ["mobile", "mobile"],
      ["voip", "voip"],
      ["toll free", "toll_free"],
    ] as const) {
      const one = new TelnyxLineLookup({ apiKey: API_KEY, fetch: answering(200, record(type)) });
      expect(await one.lineType(PHONE)).toBe(ours);
    }
  });

  it("answers unknown for every type that does not say plainly what the line is", async () => {
    for (const type of [
      "fixed line or mobile",
      "premium rate",
      "shared cost",
      "personal number",
      "pager",
      "uan",
      "voicemail",
      "unknown",
    ]) {
      const one = new TelnyxLineLookup({ apiKey: API_KEY, fetch: answering(200, record(type)) });
      expect(await one.lineType(PHONE)).toBe("unknown");
    }
  });

  it("answers unknown for an invalid number, and when the ported line type disagrees", async () => {
    const invalid = new TelnyxLineLookup({
      apiKey: API_KEY,
      fetch: answering(200, record("fixed line", { valid_number: false })),
    });
    expect(await invalid.lineType(PHONE)).toBe("unknown");
    const ported = new TelnyxLineLookup({
      apiKey: API_KEY,
      fetch: answering(200, record("fixed line", { portability: { line_type: "mobile" } })),
    });
    expect(await ported.lineType(PHONE)).toBe("unknown");
    const agrees = new TelnyxLineLookup({
      apiKey: API_KEY,
      fetch: answering(200, record("fixed line", { portability: { line_type: "fixed line" } })),
    });
    expect(await agrees.lineType(PHONE)).toBe("landline");
  });

  it("throws for a type it does not know, another number, or no carrier", async () => {
    for (const body of [
      record("satellite"),
      record(7),
      { data: { phone_number: "+13055550178", carrier: { type: "fixed line" } } },
      { data: { phone_number: PHONE } },
      "not json",
    ]) {
      const one = new TelnyxLineLookup({ apiKey: API_KEY, fetch: answering(200, body) });
      expect(await failure(one.lineType(PHONE))).toBe(
        "Telnyx's number lookup answered in a form that cannot be read",
      );
    }
  });

  it("throws for an error answer with its status and code only", async () => {
    const one = new TelnyxLineLookup({
      apiKey: API_KEY,
      fetch: answering(422, {
        errors: [{ code: "10027", title: "Unprocessable Entity", detail: `bad ${PHONE}` }],
      }),
    });
    expect(await failure(one.lineType(PHONE))).toBe(
      "Telnyx's number lookup answered HTTP 422, Telnyx code 10027",
    );
  });

  it("throws before asking for a number not in E.164, and on a transport failure or deadline", async () => {
    const urls: string[] = [];
    const lookup = new TelnyxLineLookup({ apiKey: API_KEY, fetch: answering(200, {}, urls) });
    await failure(lookup.lineType("3055550177"));
    await failure(lookup.lineType("+1305/../x"));
    expect(urls).toHaveLength(0);
    const broken = new TelnyxLineLookup({
      apiKey: API_KEY,
      fetch: (async () => {
        throw new Error(`refused ${PHONE}`);
      }) as unknown as typeof fetch,
    });
    expect(await failure(broken.lineType(PHONE))).toBe(
      "the request to Telnyx's number lookup failed on the way",
    );
    const hanging = new TelnyxLineLookup({
      apiKey: API_KEY,
      timeoutMs: 20,
      fetch: (() => new Promise<Response>(() => {})) as unknown as typeof fetch,
    });
    expect(await failure(hanging.lineType(PHONE))).toBe(
      "Telnyx's number lookup did not answer in time",
    );
  });
});

describe("the stand-in lookup", () => {
  it("answers from its map, unknown otherwise, and fails when told", async () => {
    const lookup = new StandInLineLookup({ [PHONE]: "landline" });
    expect(await lookup.lineType(PHONE)).toBe("landline");
    expect(await lookup.lineType("+13055550100")).toBe("unknown");
    lookup.set("+13055550100", "mobile");
    expect(await lookup.lineType("+13055550100")).toBe("mobile");
    lookup.failing.add(PHONE);
    await expect(lookup.lineType(PHONE)).rejects.toThrow("the stand-in lookup could not say");
    expect(lookup.asked).toEqual([PHONE, "+13055550100", "+13055550100", PHONE]);
    const fromPairs = new StandInLineLookup([[PHONE, "toll_free"]]);
    expect(await fromPairs.lineType(PHONE)).toBe("toll_free");
  });
});
