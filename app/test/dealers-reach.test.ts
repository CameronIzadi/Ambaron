// How a dealer on Ambaron's own list is reached (docs/dealers.md, "How a dealer is reached"):
// reachOf for every combination, in its order of preference, and the two questions the evidence
// asks of a reading of a dealer's site. Pure: no database, no network.

import { describe, expect, it } from "vitest";
import type { StoredFormField } from "../src/db/schema/pass.js";
import { type DealerRow, reachOf, type SuppressionRow, storedFact } from "../src/dealers/reach.js";
import { formDemandsPhone, hasInquiryForm, type SiteReading } from "../src/dealers/site.js";

const DEALER_ID = "11111111-1111-4111-8111-111111111111";

function dealer(over: Partial<DealerRow> = {}): DealerRow {
  return {
    id: DEALER_ID,
    provider: "stand-in",
    providerRef: "d1",
    name: "Bayside Motors",
    website: "https://bayside.example/",
    firstSeenAt: new Date("2026-11-29T00:00:00Z"),
    publishedAddress: null,
    addressKind: null,
    addressSourceUrl: null,
    addressVisible: null,
    addressTitle: null,
    addressFoundAt: null,
    formUrl: null,
    formFields: null,
    formChallenge: null,
    formByScript: false,
    formFoundAt: null,
    siteMaker: null,
    siteState: "unread",
    siteRefusedStep: null,
    siteReadAt: null,
    agreedAddress: null,
    agreedVia: null,
    agreedAt: null,
    agreedOptinId: null,
    askedAboutFutureAt: null,
    ...over,
  };
}

const AGREED = {
  agreedAddress: "quotes@bayside.example",
  agreedVia: "invite" as const,
  agreedAt: new Date(),
  agreedOptinId: "22222222-2222-4222-8222-222222222222",
};
const ROLE = {
  publishedAddress: "sales@bayside.example",
  addressKind: "role" as const,
  addressVisible: true,
  siteState: "read" as const,
};
const STAFF = {
  publishedAddress: "pat@bayside.example",
  addressKind: "internet_sales_staff" as const,
  addressVisible: true,
  siteState: "read" as const,
};

const noAddress = (address: string): SuppressionRow => ({
  scope: "address",
  address,
  dealerId: null,
});
const noDealer: SuppressionRow = { scope: "dealer", address: null, dealerId: DEALER_ID };

const PHONE_REQUIRED: StoredFormField[] = [
  { kind: "email", label: "Email", required: true },
  { kind: "phone", label: "Phone", required: true },
];
const PHONE_OPTIONAL: StoredFormField[] = [
  { kind: "email", label: "Email", required: true },
  { kind: "phone", label: "Phone", required: false },
];

describe("reachOf", () => {
  it("prefers the agreed address, then a published sales address, then an internet-sales person", () => {
    expect(reachOf(dealer({ ...ROLE, ...AGREED }), [])).toEqual({
      kind: "agreed_address",
      address: "quotes@bayside.example",
    });
    expect(reachOf(dealer(ROLE), [])).toEqual({
      kind: "published_sales_address",
      address: "sales@bayside.example",
    });
    expect(reachOf(dealer(STAFF), [])).toEqual({
      kind: "internet_sales_person",
      address: "pat@bayside.example",
    });
    expect(reachOf(dealer({ ...STAFF, ...AGREED }), [])).toMatchObject({
      kind: "agreed_address",
    });
  });

  it("passes over an address that said no for the next, and is suppressed when none is left", () => {
    expect(reachOf(dealer({ ...ROLE, ...AGREED }), [noAddress("quotes@bayside.example")])).toEqual({
      kind: "published_sales_address",
      address: "sales@bayside.example",
    });
    // Compared in lower case.
    expect(reachOf(dealer(ROLE), [noAddress("SALES@Bayside.example")])).toEqual({
      kind: "suppressed",
    });
    expect(
      reachOf(dealer({ ...ROLE, ...AGREED }), [
        noAddress("quotes@bayside.example"),
        noAddress("sales@bayside.example"),
      ]),
    ).toEqual({ kind: "suppressed" });
    // Another address's no changes nothing.
    expect(reachOf(dealer(ROLE), [noAddress("other@bayside.example")])).toMatchObject({
      kind: "published_sales_address",
    });
  });

  it("is suppressed whatever its addresses when the dealer itself said no, even with none", () => {
    for (const over of [{ ...ROLE, ...AGREED }, STAFF, {}, { website: null }]) {
      expect(reachOf(dealer(over), [noDealer])).toEqual({ kind: "suppressed" });
    }
    // Another dealer's no is not this one's.
    expect(
      reachOf(dealer(ROLE), [{ ...noDealer, dealerId: "33333333-3333-4333-8333-333333333333" }]),
    ).toMatchObject({ kind: "published_sales_address" });
  });

  it("never uses an address stored as not visible", () => {
    expect(reachOf(dealer({ ...ROLE, addressVisible: false }), [])).toMatchObject({
      kind: "not_reachable",
      reason: "no_visible_address",
    });
  });

  it("says why a dealer cannot be written to, with its form's two facts", () => {
    expect(reachOf(dealer({ website: null }), [])).toEqual({
      kind: "not_reachable",
      reason: "no_website",
      refusedAt: null,
      hasForm: "unknown",
      formDemandsPhone: "unknown",
    });
    expect(reachOf(dealer(), [])).toMatchObject({ reason: "not_read_yet", hasForm: "unknown" });
    expect(reachOf(dealer({ siteState: "refused", siteRefusedStep: "home" }), [])).toEqual({
      kind: "not_reachable",
      reason: "site_refused",
      refusedAt: "home",
      hasForm: "unknown",
      formDemandsPhone: "unknown",
    });
    expect(reachOf(dealer({ siteState: "unreadable" }), [])).toMatchObject({
      reason: "site_unreadable",
      refusedAt: null,
    });
    expect(reachOf(dealer({ siteState: "read" }), [])).toEqual({
      kind: "not_reachable",
      reason: "no_visible_address",
      refusedAt: null,
      hasForm: false,
      formDemandsPhone: false,
    });
    expect(reachOf(dealer({ siteState: "read", formByScript: true }), [])).toMatchObject({
      hasForm: "unknown",
      formDemandsPhone: "unknown",
    });
    const withForm = { siteState: "read" as const, formUrl: "https://bayside.example/contact" };
    expect(reachOf(dealer({ ...withForm, formFields: PHONE_REQUIRED }), [])).toMatchObject({
      hasForm: true,
      formDemandsPhone: true,
    });
    expect(reachOf(dealer({ ...withForm, formFields: PHONE_OPTIONAL }), [])).toMatchObject({
      hasForm: true,
      formDemandsPhone: false,
    });
    // A form found on a later page before the site refused still counts.
    expect(
      reachOf(dealer({ ...withForm, siteState: "refused", siteRefusedStep: "later_page" }), []),
    ).toMatchObject({ reason: "site_refused", refusedAt: "later_page", hasForm: true });
  });

  it("stores each fact as yes, no or unknown", () => {
    expect([storedFact(true), storedFact(false), storedFact("unknown")]).toEqual([
      "yes",
      "no",
      "unknown",
    ]);
  });
});

function reading(over: Partial<SiteReading> = {}): SiteReading {
  return {
    state: "read",
    stoppedAt: null,
    reason: null,
    pages: ["https://bayside.example/"],
    address: null,
    form: null,
    formByScript: false,
    siteMaker: null,
    hiddenAddressSeen: false,
    readAt: new Date(),
    ...over,
  };
}

describe("what a reading of a dealer's site says about its form", () => {
  it("answers true, false or unknown for the form, and for a phone it demands", () => {
    const form = (fields: StoredFormField[]) => ({
      url: "https://bayside.example/contact",
      fields,
      challenge: false,
    });
    expect([hasInquiryForm(reading()), formDemandsPhone(reading())]).toEqual([false, false]);
    expect(
      [true, false].map((byScript) => hasInquiryForm(reading({ formByScript: byScript }))),
    ).toEqual(["unknown", false]);
    expect(formDemandsPhone(reading({ formByScript: true }))).toBe("unknown");
    for (const state of ["refused", "unreadable"] as const) {
      expect(hasInquiryForm(reading({ state, stoppedAt: "home" })), state).toBe("unknown");
      expect(formDemandsPhone(reading({ state, stoppedAt: "home" })), state).toBe("unknown");
    }
    expect(formDemandsPhone(reading({ form: form(PHONE_REQUIRED) }))).toBe(true);
    expect(formDemandsPhone(reading({ form: form(PHONE_OPTIONAL) }))).toBe(false);
    expect(
      hasInquiryForm(reading({ state: "refused", stoppedAt: "later_page", form: form([]) })),
    ).toBe(true);
  });
});
