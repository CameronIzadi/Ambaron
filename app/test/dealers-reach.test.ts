// How a dealer on Ambaron's own list is reached (docs/dealers.md, "How a dealer is reached"):
// reachOf for every combination, in its order of preference. Pure: no database, no network.

import { describe, expect, it } from "vitest";
import type { StoredFormField } from "../src/db/schema/pass.js";
import {
  type DealerRow,
  formFactsOf,
  reachOf,
  type SuppressionRow,
  storedFact,
} from "../src/dealers/reach.js";

const DEALER_ID = "11111111-1111-4111-8111-111111111111";

function dealer(over: Partial<DealerRow> = {}): DealerRow {
  return {
    id: DEALER_ID,
    provider: "stand-in",
    providerRef: "d1",
    name: "Bayside Motors",
    website: "https://bayside.example/",
    publishedAddress: null,
    addressKind: null,
    addressVisible: null,
    addressMail: null,
    formUrl: null,
    formFields: null,
    formByScript: false,
    formComplete: null,
    siteState: "unread",
    siteRefusedStep: null,
    agreedAddress: null,
    ...over,
  };
}

const AGREED = { agreedAddress: "quotes@bayside.example" };
const ROLE = {
  publishedAddress: "sales@bayside.example",
  addressKind: "role" as const,
  addressVisible: true,
  addressMail: "accepts" as const,
  siteState: "read" as const,
};
const STAFF = {
  publishedAddress: "pat@bayside.example",
  addressKind: "internet_sales_staff" as const,
  addressVisible: true,
  addressMail: "accepts" as const,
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

  it("uses a published address only when its domain's mail servers were found; an agreed one needs none", () => {
    for (const addressMail of ["null_mx", "no_mx", "no_domain"] as const) {
      expect(reachOf(dealer({ ...ROLE, addressMail }), []), addressMail).toMatchObject({
        kind: "not_reachable",
        reason: "no_mail_server",
      });
      expect(reachOf(dealer({ ...STAFF, addressMail }), [])).toMatchObject({
        reason: "no_mail_server",
      });
    }
    for (const addressMail of ["not_known", null] as const) {
      expect(reachOf(dealer({ ...ROLE, addressMail }), [])).toMatchObject({
        kind: "not_reachable",
        reason: "mail_server_not_known",
      });
    }
    expect(reachOf(dealer({ ...ROLE, addressMail: "no_mx", ...AGREED }), [])).toEqual({
      kind: "agreed_address",
      address: "quotes@bayside.example",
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

  it("uses a published address only when it is stored as visible: not visible and not known are the same", () => {
    for (const addressVisible of [false, null]) {
      expect(
        reachOf(dealer({ ...ROLE, addressVisible }), []),
        String(addressVisible),
      ).toMatchObject({ kind: "not_reachable", reason: "no_visible_address" });
    }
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
      formDemandsPhone: "unknown",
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
    expect(
      reachOf(dealer({ ...withForm, formFields: PHONE_OPTIONAL, formComplete: true }), []),
    ).toMatchObject({ hasForm: true, formDemandsPhone: false });
    // A form read only in part may demand a phone among the fields not read.
    for (const formComplete of [false, null]) {
      expect(
        reachOf(dealer({ ...withForm, formFields: PHONE_OPTIONAL, formComplete }), []),
      ).toMatchObject({ hasForm: true, formDemandsPhone: "unknown" });
    }
    // A form found on a later page before the site refused still counts.
    expect(
      reachOf(dealer({ ...withForm, siteState: "refused", siteRefusedStep: "later_page" }), []),
    ).toMatchObject({ reason: "site_refused", refusedAt: "later_page", hasForm: true });
    // A later page refused after a visible address was read: the address's reason, and no step,
    // since the stored row takes a step only with site_refused.
    for (const addressMail of ["no_mx", "not_known"] as const) {
      expect(
        reachOf(
          dealer({ ...ROLE, addressMail, siteState: "refused", siteRefusedStep: "later_page" }),
          [],
        ),
      ).toMatchObject({
        reason: addressMail === "no_mx" ? "no_mail_server" : "mail_server_not_known",
        refusedAt: null,
      });
    }
  });

  it("gives the form's facts for every dealer, reachable or not", () => {
    const withForm = {
      ...ROLE,
      formUrl: "https://bayside.example/contact",
      formFields: PHONE_REQUIRED,
    };
    expect(formFactsOf(dealer(withForm))).toEqual({ hasForm: true, formDemandsPhone: true });
    expect(reachOf(dealer(withForm), [])).toMatchObject({ kind: "published_sales_address" });
  });

  it("stores each fact as yes, no or unknown", () => {
    expect([storedFact(true), storedFact(false), storedFact("unknown")]).toEqual([
      "yes",
      "no",
      "unknown",
    ]);
  });
});
