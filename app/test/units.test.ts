import { describe, expect, it } from "vitest";
import { toolsFor } from "../src/agent/tools.js";
import { PaymentsError } from "../src/billing/payments.js";
import { loadConfig } from "../src/config.js";
import { actionDigest, idempotencyKey, newToken, stableJson } from "../src/core/ids.js";
import { ListingSearchError } from "../src/listings/types.js";
import { redactInbound, safeErrorText, scrubValues } from "../src/secrets/redact.js";
import { insertSecrets, secretPlaceholder, Vault } from "../src/secrets/vault.js";

describe("vault", () => {
  it("opens what it sealed", () => {
    const vault = Vault.ephemeral();
    expect(vault.open(vault.seal("https://ambaron.test/a/token"))).toBe(
      "https://ambaron.test/a/token",
    );
  });

  it("gives a different sealed value each time", () => {
    const vault = Vault.ephemeral();
    expect(vault.seal("same")).not.toBe(vault.seal("same"));
  });

  it("refuses a sealed value that was changed, or sealed with another key", () => {
    const vault = Vault.ephemeral();
    const sealed = vault.seal("secret");
    const changed = `${sealed.slice(0, -2)}${sealed.endsWith("AA") ? "BB" : "AA"}`;
    expect(() => vault.open(changed)).toThrow();
    expect(() => Vault.ephemeral().open(sealed)).toThrow();
  });

  it("needs a 32-byte key", () => {
    expect(() => new Vault(Buffer.alloc(16))).toThrow();
  });

  it("puts secrets into a text at send time, and fails loudly if one is missing", () => {
    const vault = Vault.ephemeral();
    const text = `Approve here: ${secretPlaceholder("approval_link")}`;
    expect(
      insertSecrets(text, { approval_link: vault.seal("https://ambaron.test/a/abc") }, vault),
    ).toBe("Approve here: https://ambaron.test/a/abc");
    expect(() => insertSecrets(text, {}, vault)).toThrow();
    expect(insertSecrets("no placeholders", undefined, vault)).toBe("no placeholders");
  });
});

/** A small, well-behaved random generator with a fixed seed, so the same cases run every time. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The check digit rule cards use, written apart from the code under test. */
function passesCheckDigit(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let n = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      n = n * 2 > 9 ? n * 2 - 9 : n * 2;
    }
    sum += n;
  }
  return sum % 10 === 0;
}

/**
 * The layout of a generated text: every digit becomes a 9, so two texts that differ only in
 * their digits count as one layout. A generated test counts these, because an earlier one
 * had a faulty generator and tried almost one layout only.
 */
const shapeOf = (text: string) => text.replace(/\d/g, "9");
/**
 * Whether more digits straight after a generated card make it a longer card of its brand:
 * the brand has cards of that length, the card is written in fours, and the check digit
 * holds. The filter then removes those digits with the card, so a generated test that
 * expects them to stay has to know.
 */
const LONGER_LENGTHS: Record<string, number[]> = {
  visa: [19],
  discover: [17, 18, 19],
  jcb: [17, 18, 19],
  diners: [16, 17, 18, 19],
};
const makesLongerCard = (brand: string, layout: number[], card: string, more: string) =>
  more.length > 0 &&
  layout.every((size) => size === 4) &&
  (LONGER_LENGTHS[brand] ?? []).includes(card.length + more.length) &&
  passesCheckDigit(card + more);
/** The digits a tail begins with, when only a space or a line break is in front of them. */
const firstDigits = (tail: string) => /^[ \n](\d+)/.exec(tail)?.[1] ?? "";
/**
 * Whether some other card starts inside this written card and runs on into what follows it.
 * The filter then removes up to the later end, so what follows is not ordinary text after a
 * card. Asked of the filter itself: with the card's first group blanked out, the rest of
 * the card should come through untouched unless a card starts inside it.
 */
const runsOn = (text: string, written: string, firstSize: number) => {
  if (written.length <= firstSize) {
    return false;
  }
  const at = text.indexOf(written);
  const blanked = text.slice(0, at) + "0".repeat(firstSize) + text.slice(at + firstSize);
  return !redactInbound(blanked).includes(written.slice(firstSize));
};
const CARD_ONE_MIN = 300;
const CARD_TWO_MIN = 350;
const NO_CARD_MIN = 18;

describe("removing what must not be stored", () => {
  it("removes card numbers, with or without spaces and dashes", () => {
    expect(redactInbound("card 4111 1111 1111 1111 ok")).toBe("card [card number removed] ok");
    expect(redactInbound("card 4111-1111-1111-1111")).toBe("card [card number removed]");
    expect(redactInbound("amex 378282246310005.")).toBe("amex [card number removed].");
  });

  it("removes a pasted sign-in link wherever it stands in the buyer's text", () => {
    for (let i = 0; i < 50; i += 1) {
      const token = newToken();
      expect(token).toHaveLength(43);
      const link = `https://ambaron.test/sign-in-link/${token}`;
      const gone = "https://ambaron.test/sign-in-link/[link removed]";
      for (const [before, after] of [
        ["", ""],
        ["", " is this safe?"],
        ["is this safe? ", ""],
        ["look ", " thanks"],
        ["(", ")"],
        ["", "."],
        ["", ","],
        ["", "!"],
        ['"', '"'],
        ["'", "'"],
        ["<", ">"],
        ["", "?x=1"],
        ["", "#top"],
        ["", "/"],
        ["first line\n", "\nnext line"],
        ["", "\r\nnext line"],
      ] as const) {
        const text = `${before}${link}${after}`;
        expect(redactInbound(text), text).toBe(`${before}${gone}${after}`);
      }
      // Twice in one text, and without the site in front of it.
      const other = newToken();
      expect(redactInbound(`${link} and /sign-in-link/${other}`)).toBe(
        `${gone} and /sign-in-link/[link removed]`,
      );
    }
  });

  it("removes a pasted payment link or checkout id wherever it stands, and never makes a text longer", () => {
    const random = seededRandom(20261127);
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const word = (length: number) =>
      Array.from({ length }, () => letters[Math.floor(random() * letters.length)]).join("");
    const contexts = [
      ["", ""],
      ["", " is this the right one?"],
      ["pay here ", " thanks"],
      ["(", ")"],
      ["", "."],
      ["", ","],
      ["", "!"],
      ['"', '"'],
      ["<", ">"],
      ["first line\n", "\nnext line"],
      ["card 4111 1111 1111 1111 and ", ""],
    ] as const;
    for (let i = 0; i < 40; i += 1) {
      const session = `cs_${random() < 0.5 ? "live" : "test"}_${word(20 + Math.floor(random() * 60))}`;
      const links = [
        `https://checkout.stripe.com/c/pay/${session}#fid${word(30)}%2B${word(8)}`,
        `https://checkout.stripe.com/c/pay/${session}`,
        `checkout.stripe.com/c/pay/${session}`,
        `HTTPS://CHECKOUT.STRIPE.COM/c/pay/${session}`,
        `https://billing.stripe.com/p/session/${random() < 0.5 ? "live" : "test"}_${word(40)}`,
        `http://billing.stripe.com/p/session/test_${word(24)}?x=1`,
      ];
      for (const link of links) {
        for (const [before, after] of contexts) {
          const text = `${before}${link}${after}`;
          const cleaned = redactInbound(text);
          const expected = `${before.replace("4111 1111 1111 1111", "[card number removed]")}[link removed]${after}`;
          expect(cleaned, text).toBe(expected);
          expect(cleaned.length, text).toBeLessThanOrEqual(text.length);
        }
      }
      // The id by itself, as a buyer might copy it out of the address.
      expect(redactInbound(`my session is ${session}, ok?`)).toBe(
        "my session is [link removed], ok?",
      );
    }
  });

  it("leaves Stripe's other pages and words that only look like an id alone", () => {
    for (const text of [
      "https://stripe.com/pricing",
      "https://docs.stripe.com/payments/checkout",
      "https://checkout.stripe.dev/c/pay/cs_test_abc",
      "I paid by checkout. Stripe said ok",
      "cs_test_short",
      "docs_test_abcdefghijklmnop",
      "the cs_prod_abcdefghijklmnop job",
    ]) {
      expect(redactInbound(text), text).toBe(text);
    }
  });

  it("removes a pasted dealer invite or confirmation link wherever it stands", () => {
    for (const path of ["/dealer-invite/", "/dealer-confirm/"]) {
      for (let i = 0; i < 50; i += 1) {
        const token = newToken();
        const link = `https://ambaron.test${path}${token}`;
        const gone = `https://ambaron.test${path}[link removed]`;
        for (const [before, after] of [
          ["", ""],
          ["", " is this safe?"],
          ["forwarded: ", ""],
          ["(", ")"],
          ["", "."],
          ["", ","],
          ['"', '"'],
          ["<", ">"],
          ["", "?x=1"],
          ["", "/"],
          ["first line\n", "\nnext line"],
          ["> ", "\r\n> quoted"],
        ] as const) {
          const text = `${before}${link}${after}`;
          expect(redactInbound(text), text).toBe(`${before}${gone}${after}`);
        }
        const other = newToken();
        expect(redactInbound(`${link} and ${path}${other}`)).toBe(
          `${gone} and ${path}[link removed]`,
        );
      }
    }
  });

  it("takes nothing but a whole token after either dealer link's path", () => {
    for (const path of ["/dealer-invite/", "/dealer-confirm/"]) {
      for (const text of [
        `https://ambaron.test${path}${"a".repeat(42)}`,
        `https://ambaron.test${path}${"a".repeat(44)}`,
        `https://ambaron.test${path}${newToken()}A`,
        `https://ambaron.test${path}`,
        `https://ambaron.test${path.replace(/\/$/, "s/")}${"a".repeat(43)}`,
        `https://dealer.example/dealer-invites/${"a".repeat(43)}`,
      ]) {
        expect(redactInbound(text), text).toBe(text);
      }
    }
  });

  it("removes a dealer's stop link, quoted back in a reply, and nothing that is not one", () => {
    const token = `0f8e6c2a-1b3d-4e5f-8a9b-0c1d2e3f4a5b.${"9c".repeat(16)}`;
    const gone = "https://ambaron.test/dealer-stop/[link removed]";
    for (const [before, after] of [
      ["", ""],
      ["> or open this link: ", "\n> Thanks"],
      ["<", ">"],
      ["(", ")."],
    ]) {
      expect(redactInbound(`${before}https://ambaron.test/dealer-stop/${token}${after}`)).toBe(
        `${before}${gone}${after}`,
      );
    }
    // Upper case, as a mail program may write it back.
    expect(redactInbound(`https://ambaron.test/dealer-stop/${token.toUpperCase()}`)).toBe(gone);
    for (const text of [
      `https://ambaron.test/dealer-stop/${token}a`,
      `https://ambaron.test/dealer-stop/${token.slice(0, -1)}`,
      "https://ambaron.test/dealer-stop/",
      `https://ambaron.test/dealer-stop/x${token}`,
      // A uuid alone, or one with a shorter mac, is not a token.
      "0f8e6c2a-1b3d-4e5f-8a9b-0c1d2e3f4a5b",
      `0f8e6c2a-1b3d-4e5f-8a9b-0c1d2e3f4a5b.${"9c".repeat(15)}`,
    ]) {
      expect(redactInbound(text), text).toBe(text);
    }
  });

  it("removes a stop link's token by its shape alone, under another path or percent-encoded", () => {
    const token = `0f8e6c2a-1b3d-4e5f-8a9b-0c1d2e3f4a5b.${"9c".repeat(16)}`;
    const encodedOnce = encodeURIComponent(`https://ambaron.test/dealer-stop/${token}`);
    const fullyEncoded = [...token]
      .map((c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
      .join("");
    for (const text of [
      // A mail gateway's rewritten address, the link once and twice encoded in its query.
      `https://safe.example/?url=${encodedOnce}&data=1`,
      `https://safe.example/?url=${encodeURIComponent(encodedOnce)}`,
      // The dash and the dot encoded, in either case, and every character encoded.
      `https://safe.example/?u=https%3a%2f%2fambaron.test%2fdealer-stop%2f${token.replaceAll("-", "%2d").replace(".", "%2e")}`,
      `https://safe.example/?u=https%3A%2F%2Fambaron.test%2Fdealer-stop%2F${fullyEncoded}`,
      // Under any path, or none.
      `https://ambaron.test/dealer-stops/${token}`,
      `token=${token}`,
      `the token ${token.toUpperCase()}.`,
    ]) {
      const kept = redactInbound(text);
      expect(kept, text).toContain("[link removed]");
      for (const piece of ["0f8e6c2a", "0c1d2e3f4a5b", "9c9c9c9c", "%2E9c", "%2e9c"]) {
        expect(kept.toLowerCase(), text).not.toContain(piece.toLowerCase());
      }
    }
  });

  it("takes nothing but a whole token after /sign-in-link/ for a sign-in link", () => {
    for (const text of [
      `https://ambaron.test/sign-in-link/${"a".repeat(42)}`,
      `https://ambaron.test/sign-in-link/${"a".repeat(44)}`,
      `https://ambaron.test/sign-in-link/${newToken()}A`,
      "https://ambaron.test/sign-in-link/",
      `https://ambaron.test/sign-in-links/${"a".repeat(43)}`,
    ]) {
      expect(redactInbound(text), text).toBe(text);
    }
  });

  it("leaves a shop's address with /s/ in it whole, whatever its length", () => {
    for (const address of [
      // The slug a review found: an ordinary one that is exactly as long as a token.
      "https://shop.example/s/blue-linen-midi-dress-with-pockets-and-belt",
      "https://www.amazon.com/s/ref=nb_sb_noss_2?url=search-alias%3Daps&field-keywords=black+dress",
      "https://shop.example/s/black-linen-midi-dress-with-pockets-and-belt-size-small-1234567",
      "https://shop.example/s/black-linen-midi-dress",
      "https://shop.example/s/womens_clothing_dresses_midi_black_linen_2026/item/99",
      `https://shop.example/s/${"a".repeat(42)}`,
      `https://shop.example/s/${"a".repeat(43)}`,
      `https://shop.example/s/${"a".repeat(44)}`,
      `https://shop.example/s/${newToken()}`,
      `https://shop.example/s/${newToken()} `,
    ]) {
      expect(redactInbound(`look at ${address} please`), address).toBe(`look at ${address} please`);
    }
    expect("blue-linen-midi-dress-with-pockets-and-belt").toHaveLength(43);
  });

  it("still removes an approval link of any length from 20 characters", () => {
    expect(redactInbound(`https://ambaron.test/a/${"x".repeat(20)}`)).toBe(
      "https://ambaron.test/a/[link removed]",
    );
    expect(redactInbound(`https://ambaron.test/a/${"x".repeat(60)} ok`)).toBe(
      "https://ambaron.test/a/[link removed] ok",
    );
    expect(redactInbound(`https://ambaron.test/a/${"x".repeat(19)}`)).toBe(
      `https://ambaron.test/a/${"x".repeat(19)}`,
    );
  });

  it("leaves phone numbers, prices and other digit runs alone", () => {
    const text = "call +1 555 010 0199 at 5:30, order 1234 5678 9012 3456, total $45";
    expect(redactInbound(text)).toBe(text);
  });

  it("removes approval links", () => {
    expect(redactInbound(`see https://ambaron.test/a/${"x".repeat(43)} now`)).toBe(
      "see https://ambaron.test/a/[link removed] now",
    );
  });

  it("scrubs known secret values, and ignores ones too short to be safe to match", () => {
    expect(scrubValues("token Xy12-ab34, id AB", ["Xy12-ab34", "AB"])).toBe(
      "token [removed], id AB",
    );
  });

  it("removes a card number split across lines or written with dots", () => {
    expect(redactInbound("4111\n1111\n1111\n1111")).toBe("[card number removed]");
    expect(redactInbound("4111\r\n1111\r\n1111\r\n1111")).toBe("[card number removed]");
    expect(redactInbound("4111 - 1111 - 1111 - 1111")).toBe("[card number removed]");
  });

  it("removes a card pasted with double spaces or tabs, and keeps a year written after a card", () => {
    expect(redactInbound("4111  1111  1111  1111")).toBe("[card number removed]");
    expect(redactInbound("4111\t1111\t1111\t1111")).toBe("[card number removed]");
    expect(redactInbound("4111 1111 1111 1111 2026")).toBe("[card number removed] 2026");
    // A security code goes with its card, even when a year follows it.
    expect(redactInbound("My card is 4111 1111 1111 1111 123 2026")).toBe(
      "My card is [card number removed] 2026",
    );
    expect(redactInbound("My card is 3782 822463 10005 1234 2026")).toBe(
      "My card is [card number removed] 2026",
    );
    // A phone number after a card is not taken for a security code.
    expect(redactInbound("4111 1111 1111 1111 415 555 2671")).toBe(
      "[card number removed] 415 555 2671",
    );
    expect(redactInbound("3782 822463 10005 1234")).toBe("[card number removed]");
  });

  it("removes a card number that has its expiry or security code next to it", () => {
    expect(redactInbound("4111 1111 1111 1111\r\n12/29")).toBe("[card number removed]\r\n12/29");
    expect(redactInbound("4111 1111 1111 1111 123")).toBe("[card number removed]");
    expect(redactInbound("4111111111111111 123 ok")).toBe("[card number removed] ok");
    expect(redactInbound("exp 12 4111-1111-1111-1111")).toBe("exp 12 [card number removed]");
    expect(redactInbound("card: 4111.1111.1111.1111")).toBe("card: [card number removed]");
  });

  it("finds a card that has another number in front of it", () => {
    expect(redactInbound("exp 2029 4111 1111 1111 1111")).toBe("exp 2029 [card number removed]");
    expect(redactInbound("order 77 4111 1111 1111 1111 for Friday")).toBe(
      "order 77 [card number removed] for Friday",
    );
  });

  it("does not take a phone number, a date or a price for part of a card", () => {
    for (const text of [
      "Halo Nails +1 555 010 0199. 01/29 appointment",
      "call 555 010 0199 or 555 010 0200 before 5:30",
      "their number is (555) 010-0199, booked 2026-11-13 for $45.00",
      "+44 20 7946 0958 then 1 555 010 0199 2026 11 13",
    ]) {
      expect(redactInbound(text), text).toBe(text);
    }
  });

  it("finds every card and leaves a phone number beside it alone, across 600 generated texts", () => {
    const random = seededRandom(20261113);
    const pick = (n: number) => Math.floor(random() * n);
    const from = <T>(items: readonly T[]): T => items[pick(items.length)] as T;
    const makeCard = (prefix: string, length: number) => {
      let body = prefix;
      while (body.length < length - 1) {
        body += String(pick(10));
      }
      for (let check = 0; check < 10; check += 1) {
        if (passesCheckDigit(body + check)) {
          return body + check;
        }
      }
      throw new Error("no check digit found");
    };
    const brands: { name: string; prefixes: string[]; length: number; layouts: number[][] }[] = [
      { name: "visa", prefixes: ["4"], length: 16, layouts: [[16], [4, 4, 4, 4], [8, 8]] },
      {
        name: "mastercard",
        prefixes: ["51", "55", "2221", "2720"],
        length: 16,
        layouts: [[16], [4, 4, 4, 4], [8, 8]],
      },
      {
        name: "amex",
        prefixes: ["34", "37"],
        length: 15,
        layouts: [[15], [4, 6, 5], [4, 4, 4, 3]],
      },
      { name: "discover", prefixes: ["6011", "65"], length: 16, layouts: [[16], [4, 4, 4, 4]] },
      { name: "jcb", prefixes: ["3530", "3589"], length: 16, layouts: [[16], [4, 4, 4, 4]] },
      { name: "diners", prefixes: ["36", "300"], length: 14, layouts: [[14], [4, 6, 4]] },
    ];
    const PHONE = "+1 555 010 0199";
    const before = ["", "my card is ", "exp 2029 ", `call ${PHONE}, card `, "1 of 2: ", "ref 12 "];
    const after = [
      "",
      " thanks",
      " 123",
      "\r\n12/29",
      " exp 01/29",
      `. Call ${PHONE}`,
      " 555 010 0199",
      ", $45.00 at 5:30",
      " on 2026-11-13",
    ];
    const gaps = [" ", "-", ".", "\r\n", "\n", " - "];
    const seen = { grouped: 0, gaps: new Map<string, number>(), brands: new Map<string, number>() };
    const distinct = new Set<string>();

    for (let n = 0; n < 600; n += 1) {
      const brand = from(brands);
      const card = makeCard(from(brand.prefixes), brand.length);
      const layout = from(brand.layouts);
      const gap = from(gaps);
      let at = 0;
      const written = layout
        .map((size) => {
          at += size;
          return card.slice(at - size, at);
        })
        .join(gap);
      const text = from(before) + written + from(after);
      const cleaned = redactInbound(text);

      seen.brands.set(brand.name, (seen.brands.get(brand.name) ?? 0) + 1);
      distinct.add(shapeOf(text));
      if (layout.length > 1) {
        seen.grouped += 1;
        seen.gaps.set(gap, (seen.gaps.get(gap) ?? 0) + 1);
      }
      expect(cleaned, text).toContain("[card number removed]");
      expect(cleaned.replace(/\D/g, ""), text).not.toContain(card);
      if (text.includes(PHONE)) {
        expect(cleaned, text).toContain(PHONE);
      }
      if (text.endsWith(" 555 010 0199")) {
        expect(cleaned, text).toContain("555 010 0199");
      }
      if (text.endsWith(" on 2026-11-13")) {
        expect(cleaned, text).toContain("2026-11-13");
      }
    }
    // The generator really did cover the layouts, so the checks above mean something.
    expect(seen.grouped).toBeGreaterThan(250);
    for (const gap of gaps) {
      expect(seen.gaps.get(gap) ?? 0, JSON.stringify(gap)).toBeGreaterThan(25);
    }
    for (const brand of brands) {
      expect(seen.brands.get(brand.name) ?? 0, brand.name).toBeGreaterThan(50);
    }
    // How many different layouts of text the 600 really were.
    console.log(`card texts, first generated test: ${distinct.size} distinct layouts`);
    expect(distinct.size).toBeGreaterThan(CARD_ONE_MIN);
  });

  it("finds every card written with other dashes, and keeps what follows it, across 600 generated texts", () => {
    const random = seededRandom(20261114);
    const pick = (n: number) => Math.floor(random() * n);
    const from = <T>(items: readonly T[]): T => items[pick(items.length)] as T;
    const makeCard = (prefix: string, length: number) => {
      let body = prefix;
      while (body.length < length - 1) {
        body += String(pick(10));
      }
      for (let check = 0; check < 10; check += 1) {
        if (passesCheckDigit(body + check)) {
          return body + check;
        }
      }
      throw new Error("no check digit found");
    };
    const brands: { name: string; prefixes: string[]; length: number; layouts: number[][] }[] = [
      { name: "visa", prefixes: ["4"], length: 16, layouts: [[4, 4, 4, 4], [8, 8], [16]] },
      { name: "mastercard", prefixes: ["51", "55", "2221"], length: 16, layouts: [[4, 4, 4, 4]] },
      {
        name: "amex",
        prefixes: ["34", "37"],
        length: 15,
        layouts: [[4, 6, 5], [4, 4, 4, 3], [15]],
      },
      { name: "discover", prefixes: ["6011", "65"], length: 16, layouts: [[4, 4, 4, 4]] },
    ];
    const write = (card: string, layout: number[], gap: string) => {
      let at = 0;
      return layout
        .map((size) => {
          at += size;
          return card.slice(at - size, at);
        })
        .join(gap);
    };
    const gaps = [
      "\u2010",
      "\u2011",
      "\u2012",
      "\u2013",
      "\u2014",
      "\u2015",
      " \u2013 ",
      " \u2014 ",
      "-",
      " ",
      "\u00a0-\u00a0",
      "\u00a0\u2013\u00a0",
    ];
    const before = ["", "Card ", "my cards: "];
    // What follows the card and must come through whole.
    const after: (() => string)[] = [
      () => "",
      () => ` ${200 + pick(800)} ${1000000 + pick(9000000)}`,
      () => ` ${200 + pick(800)} ${100 + pick(900)} ${1000 + pick(9000)}`,
      () => ` ${2024 + pick(8)}-${10 + pick(3)}-${10 + pick(19)}`,
      () => ` ${2024 + pick(8)}\u2013${10 + pick(3)}\u2013${10 + pick(19)}`,
      () => ` ${100 + pick(900)}.${10 + pick(90)}$`,
      () => ` $${100 + pick(900)}.${10 + pick(90)}`,
      () => ` ${2024 + pick(8)}.${10 + pick(3)}.${10 + pick(19)}`,
    ];
    // What may join a security code to the expiry after it. The code goes, the expiry stays.
    const codeJoints = [" ", "-"];
    const distinct = new Set<string>();
    const used = {
      gaps: new Map<string, number>(),
      after: new Map<number, number>(),
      second: 0,
      codes: 0,
      lines: 0,
      redrawn: 0,
      nudged: 0,
      nineteen: 0,
      paired: 0,
      oddPaired: 0,
    };

    for (let n = 0; n < 600; n += 1) {
      const brand = from(brands);
      const card = makeCard(from(brand.prefixes), brand.length);
      const layout = from(brand.layouts);
      const gap = from(gaps);
      const lead = from(before);
      const written = write(card, layout, gap);
      let text = lead + written;
      let expected = `${lead}[card number removed]`;
      let second = "";
      let secondWritten = "";
      let lastLength = brand.length;
      let last = { name: brand.name, layout, card };
      // One text in five has a second card straight after the first.
      if (pick(5) === 0) {
        const other = from(brands);
        second = makeCard(from(other.prefixes), other.length);
        secondWritten = write(second, other.layouts[0] as number[], from(gaps));
        text += ` ${secondWritten}`;
        expected += " [card number removed]";
        used.second += 1;
        lastLength = other.length;
        last = { name: other.name, layout: other.layouts[0] as number[], card: second };
      }
      const which = pick(after.length + codeJoints.length);
      let tailText = "";
      if (which >= after.length) {
        // A security code and an expiry: "123 12/29" or "123-12/29", four digits for Amex.
        const size = lastLength === 15 ? 4 : 3;
        const code = String(pick(10 ** size)).padStart(size, "0");
        const expiry = `${codeJoints[which - after.length]}${10 + pick(3)}/${27 + pick(5)}`;
        text += ` ${code}${expiry}`;
        expected += expiry;
        used.codes += 1;
      } else {
        let tail = (after[which] as () => string)();
        // Half the texts that would end at the card go on with ordinary text on the next
        // line: a range of house numbers, or a measurement.
        if (tail === "" && pick(2) === 0) {
          const [x, y] = [100 + pick(900), 100 + pick(900)];
          tail = pick(2) === 0 ? `\n${x}-${y} Main St` : `\n${x}.${y} MHz`;
          used.lines += 1;
        }
        // A tail whose first digits would make the card a longer card is not ordinary text
        // after a card: those digits go with it. Such tails are tried on their own further
        // down. A phone number written 3-3-4 needs no such care, it is always left whole.
        while (
          !/^ \d{3} \d{3} \d{4}$/.test(tail) &&
          makesLongerCard(last.name, last.layout, last.card, firstDigits(tail))
        ) {
          tail = tail.replace(/\d/, (digit) => String((Number(digit) + 1) % 10));
          used.nudged += 1;
        }
        tailText = tail;
        text += tail;
        expected += tail;
      }

      // A text in which a card starts inside one of the cards and runs on is another case
      // (the removal runs on too), so another text is drawn in its place. One kind of text
      // never needs it and is never drawn again: a single card with a phone number written
      // 3-3-4 after it, which is left whole whatever the card's tail and its first digits
      // read as.
      const couldRunOn = secondWritten !== "" || !/^ \d{3} \d{3} \d{4}$/.test(tailText);
      if (
        couldRunOn &&
        (runsOn(text, written, layout[0] ?? 0) ||
          (secondWritten !== "" && runsOn(text, secondWritten, last.layout[0] ?? 0)))
      ) {
        used.redrawn += 1;
        n -= 1;
        continue;
      }
      if (layout.length > 1) {
        used.gaps.set(gap, (used.gaps.get(gap) ?? 0) + 1);
      }
      used.after.set(which, (used.after.get(which) ?? 0) + 1);
      distinct.add(shapeOf(text));
      expect(redactInbound(text), JSON.stringify(text)).toBe(expected);
    }
    expect(used.redrawn).toBeLessThan(120);
    expect(used.nudged).toBeLessThan(40);
    console.log(
      `card texts, second generated test: ${used.redrawn} texts drawn again, ${used.nudged} tails nudged`,
    );

    // A sixteen-digit Visa number with three more digits that make it a valid nineteen-digit
    // one, and then a dot or the rest of a phone number. All nineteen digits go.
    const fours = [4, 4, 4, 4];
    for (let n = 0; n < 150; n += 1) {
      const card = makeCard("4", 16);
      let more = 100 + pick(900);
      while (!passesCheckDigit(card + more)) {
        more = more === 999 ? 100 : more + 1;
      }
      const written = write(card, fours, from(gaps));
      const tail = n % 2 === 0 ? `.${100 + pick(900)} MHz` : ` ${1000000 + pick(9000000)}`;
      const text = `Card ${written} ${more}${tail}`;
      if (runsOn(text, written, 4)) {
        continue;
      }
      used.nineteen += 1;
      distinct.add(shapeOf(text));
      expect(redactInbound(text), JSON.stringify(text)).toBe(`Card [card number removed]${tail}`);
    }
    expect(used.nineteen).toBeGreaterThan(100);

    // A four-digit reference in front of the card, joined by each separator a card may have.
    // Where the reference and the card's first twelve digits read as a card, both go, and
    // none of the real card is left. Half the references are chosen so that they do.
    const joints = [
      " ",
      "  ",
      "\t",
      "\u00a0",
      "-",
      "\u2010",
      "\u2011",
      "\u2012",
      "\u2013",
      "\u2014",
      "\u2015",
      ".",
      " - ",
      "\u00a0\u2013\u00a0",
      "\n",
      "\r\n",
    ];
    for (let n = 0; n < 320; n += 1) {
      const joint = joints[n % joints.length] as string;
      const card = makeCard(from(["4", "51", "6011"]), 16);
      const written = write(card, fours, " ");
      let ref = 4000 + pick(1000);
      if (n % 2 === 0) {
        while (!passesCheckDigit(`${ref}${card.slice(0, 12)}`)) {
          ref = ref === 4999 ? 4000 : ref + 1;
        }
      }
      const text = `Ref ${ref}${joint}${written}`;
      // Only a separator a card could always have lets the reference pair with the card.
      const pairs =
        /^(?:[ \t\u00a0]{1,2}|-|\.| - |\r?\n)$/.test(joint) &&
        passesCheckDigit(`${ref}${card.slice(0, 12)}`);
      const expected = pairs
        ? "Ref [card number removed]"
        : `Ref ${ref}${joint}[card number removed]`;
      const cleaned = redactInbound(text);
      if (pairs) {
        used.paired += 1;
      }
      distinct.add(shapeOf(text));
      expect(cleaned, JSON.stringify(text)).toBe(expected);
      // No run of four or more of the card's own digits is left.
      expect(cleaned.replace(`Ref ${ref}`, ""), JSON.stringify(text)).not.toMatch(/\d{4}/);
    }
    expect(used.paired).toBeGreaterThan(80);

    // Cards of the less usual lengths: as the second of two cards side by side, and with a
    // four-digit reference in front, joined by each separator. Whatever is kept, no run of
    // four or more of a card's own digits may be left.
    const lessUsual: { prefixes: string[]; length: number; layouts: number[][] }[] = [
      {
        prefixes: ["4"],
        length: 13,
        layouts: [
          [4, 4, 4, 1],
          [4, 3, 3, 3],
        ],
      },
      { prefixes: ["36", "300"], length: 14, layouts: [[4, 6, 4]] },
      {
        prefixes: ["34", "37"],
        length: 15,
        layouts: [
          [4, 6, 5],
          [4, 4, 4, 3],
        ],
      },
      { prefixes: ["6011"], length: 18, layouts: [[4, 4, 4, 4, 2]] },
      { prefixes: ["4", "6011"], length: 19, layouts: [[4, 4, 4, 4, 3]] },
    ];
    for (let n = 0; n < 800; n += 1) {
      const kind = lessUsual[n % lessUsual.length] as (typeof lessUsual)[0];
      const layout = from(kind.layouts);
      const odd = makeCard(from(kind.prefixes), kind.length);
      const first = makeCard(from(["4", "51", "6011"]), 16);
      const pair = `Cards ${write(first, fours, from(gaps))} ${write(odd, layout, from(gaps))}`;
      const cleanedPair = redactInbound(pair);
      distinct.add(shapeOf(pair));
      expect(cleanedPair, JSON.stringify(pair)).toContain("[card number removed]");
      expect(cleanedPair, JSON.stringify(pair)).not.toMatch(/\d{4}/);

      const joint = joints[n % joints.length] as string;
      let ref = 4000 + pick(1000);
      // Half the references before a card that starts with three fours are chosen to pair.
      if (n % 2 === 0 && layout[1] === 4 && layout[2] === 4) {
        for (
          let tries = 0;
          tries < 1000 && !passesCheckDigit(`${ref}${odd.slice(0, 12)}`);
          tries += 1
        ) {
          ref = ref === 4999 ? 4000 : ref + 1;
        }
        used.oddPaired += 1;
      }
      const withRef = `Ref ${ref}${joint}${write(odd, layout, " ")}`;
      const cleanedRef = redactInbound(withRef);
      distinct.add(shapeOf(withRef));
      expect(cleanedRef, JSON.stringify(withRef)).toContain("[card number removed]");
      expect(cleanedRef.replace(`Ref ${ref}`, ""), JSON.stringify(withRef)).not.toMatch(/\d{4}/);
    }
    expect(used.oddPaired).toBeGreaterThan(150);

    // A phone number, written 3-3-4 or as seven digits, after a second card of fifteen or
    // nineteen digits and after a card behind a reference. The phone number may lose
    // digits. No run of four or more of a card's own digits may be left.
    const phones = [" 555 010 0199", " 5550199"];
    const withoutPhone = (cleaned: string, phone: string) => {
      // What is left of the phone number stands at the end: take the longest such end off.
      for (let cut = 0; cut < phone.length; cut += 1) {
        if (cleaned.endsWith(phone.slice(cut))) {
          return cleaned.slice(0, cleaned.length - (phone.length - cut));
        }
      }
      return cleaned;
    };
    for (let n = 0; n < 600; n += 1) {
      const kind = (n % 2 === 0 ? lessUsual[2] : lessUsual[4]) as (typeof lessUsual)[0];
      const layout = from(kind.layouts);
      const odd = makeCard(from(kind.prefixes), kind.length);
      const first = makeCard(from(["4", "51", "6011"]), 16);
      const phone = phones[n % 3 === 0 ? 1 : 0] as string;
      const pair = `Cards ${write(first, fours, from(gaps))} ${write(odd, layout, from(gaps))}${phone}`;
      const cleanedPair = redactInbound(pair);
      distinct.add(shapeOf(pair));
      expect(cleanedPair, JSON.stringify(pair)).toContain("[card number removed]");
      expect(withoutPhone(cleanedPair, phone), JSON.stringify(pair)).not.toMatch(/\d{4}/);

      const joint = joints[n % joints.length] as string;
      const behind = n % 4 < 2 ? first : odd;
      const behindLayout = n % 4 < 2 ? fours : layout;
      let ref = 4000 + pick(1000);
      if (n % 2 === 0 && behindLayout[1] === 4 && behindLayout[2] === 4) {
        for (
          let tries = 0;
          tries < 1000 && !passesCheckDigit(`${ref}${behind.slice(0, 12)}`);
          tries += 1
        ) {
          ref = ref === 4999 ? 4000 : ref + 1;
        }
      }
      const withRef = `Ref ${ref}${joint}${write(behind, behindLayout, " ")}${phone}`;
      const cleanedRef = redactInbound(withRef);
      distinct.add(shapeOf(withRef));
      expect(cleanedRef, JSON.stringify(withRef)).toContain("[card number removed]");
      expect(
        withoutPhone(cleanedRef, phone).replace(`Ref ${ref}`, ""),
        JSON.stringify(withRef),
      ).not.toMatch(/\d{4}/);
    }
    // A reference joined by one of the newer separators in front of a card of fifteen,
    // sixteen or nineteen digits: the reference stays and the whole card goes. And a second
    // card of fifteen digits with a seven-digit number after it: no card digit stays.
    const newer = [
      "\u2010",
      "\u2011",
      "\u2012",
      "\u2013",
      "\u2014",
      "\u2015",
      "\u00a0-\u00a0",
      " \u2013 ",
    ];
    const behindNewer: { prefixes: string[]; length: number; layout: number[] }[] = [
      { prefixes: ["34", "37"], length: 15, layout: [4, 4, 4, 3] },
      { prefixes: ["34", "37"], length: 15, layout: [4, 6, 5] },
      { prefixes: ["4", "51", "6011"], length: 16, layout: fours },
      { prefixes: ["4", "6011"], length: 19, layout: [4, 4, 4, 4, 3] },
    ];
    for (let n = 0; n < 480; n += 1) {
      const kind = behindNewer[n % behindNewer.length] as (typeof behindNewer)[0];
      const card = makeCard(from(kind.prefixes), kind.length);
      const joint = newer[n % newer.length] as string;
      let ref = 4000 + pick(1000);
      // Half the references would pair with the card's first twelve digits if they could.
      if (n % 2 === 0 && kind.layout[1] === 4) {
        for (
          let tries = 0;
          tries < 1000 && !passesCheckDigit(`${ref}${card.slice(0, 12)}`);
          tries += 1
        ) {
          ref = ref === 4999 ? 4000 : ref + 1;
        }
      }
      const withRef = `Ref ${ref}${joint}${write(card, kind.layout, " ")}`;
      distinct.add(shapeOf(withRef));
      expect(redactInbound(withRef), JSON.stringify(withRef)).toBe(
        `Ref ${ref}${joint}[card number removed]`,
      );

      const first = makeCard(from(["4", "51", "6011"]), 16);
      const amex = makeCard(from(["34", "37"]), 15);
      const amexLayout = n % 2 === 0 ? [4, 4, 4, 3] : [4, 6, 5];
      const pair = `Cards ${write(first, fours, " ")} ${write(amex, amexLayout, " ")} 555 2671`;
      const cleanedPair = redactInbound(pair);
      distinct.add(shapeOf(pair));
      expect(cleanedPair, JSON.stringify(pair)).toContain("[card number removed]");
      expect(withoutPhone(cleanedPair, " 555 2671"), JSON.stringify(pair)).not.toMatch(/\d/);
    }
    for (const gap of gaps) {
      expect(used.gaps.get(gap) ?? 0, JSON.stringify(gap)).toBeGreaterThan(20);
    }
    for (let which = 0; which < after.length; which += 1) {
      expect(used.after.get(which) ?? 0, `after ${which}`).toBeGreaterThan(40);
    }
    expect(used.second).toBeGreaterThan(80);
    expect(used.codes).toBeGreaterThan(80);
    expect(used.lines).toBeGreaterThan(15);
    console.log(`card texts, second generated test: ${distinct.size} distinct layouts`);
    expect(distinct.size).toBeGreaterThan(CARD_TWO_MIN);
  });

  it("leaves dates, phone numbers, prices and times alone, across 600 generated texts", () => {
    const random = seededRandom(13112026);
    const pick = (n: number) => Math.floor(random() * n);
    const two = (n: number) => String(n).padStart(2, "0");
    const date = () => ({
      y: String(2024 + pick(8)),
      m: two(1 + pick(12)),
      d: two(1 + pick(28)),
    });
    const phone = () => [
      String(200 + pick(800)),
      String(pick(1000)).padStart(3, "0"),
      String(pick(10000)).padStart(4, "0"),
    ];
    const makers = [
      () => {
        const [a, b] = [date(), date()];
        return `Available ${a.y}-${a.m}-${a.d} - ${b.y}-${b.m}-${b.d}`;
      },
      () => {
        const [a, b] = [date(), date()];
        return `free ${a.y}-${a.m}-${a.d} ${b.y}-${b.m}-${b.d} or later`;
      },
      () => {
        const [a, b] = [date(), date()];
        return `from ${a.m}/${a.d}/${a.y} to ${b.m}/${b.d}/${b.y}`;
      },
      () => {
        const [a, b] = [date(), date()];
        return `${a.m}-${a.d}-${a.y} - ${b.m}-${b.d}-${b.y} works`;
      },
      () => {
        const [a, b] = [date(), date()];
        return `${a.y}.${a.m}.${a.d} - ${b.y}.${b.m}.${b.d}`;
      },
      () => `call +1 ${phone().join(" ")} or ${phone().join(" ")} ${phone().join(" ")}`,
      () => {
        const [p, q] = [phone(), phone()];
        return `(${p[0]}) ${p[1]}-${p[2]} or ${q.join(".")} before ${1 + pick(12)}:${two(pick(60))}`;
      },
      () =>
        `$${10 + pick(990)}.${two(pick(100))} at ${1 + pick(12)}:${two(pick(60))} on ${two(1 + pick(12))}/${two(1 + pick(28))}`,
      () => `order ${100000 + pick(900000)} ${100000 + pick(900000)}, table ${1 + pick(40)}`,
      () =>
        `${1 + pick(12)}-${1 + pick(28)}-${2024 + pick(8)} ${phone().join("-")} ${2024 + pick(8)}`,
      // The same things written with the other hyphens and dashes.
      () => {
        const [a, b] = [date(), date()];
        return `Available ${a.y}-${a.m}-${a.d} \u2013 ${b.y}-${b.m}-${b.d}`;
      },
      () => {
        const [a, b] = [date(), date()];
        return `${a.y}\u2010${a.m}\u2010${a.d} \u2014 ${b.y}\u2010${b.m}\u2010${b.d}`;
      },
      () => `call ${phone().join("\u2011")} or ${phone().join("\u2013")} ${2024 + pick(8)}`,
      () => `order ${100000 + pick(900000)}\u2012${100000 + pick(900000)}\u2015${1 + pick(40)}`,
    ];
    const distinct = new Set<string>();
    for (let n = 0; n < 600; n += 1) {
      const text = (makers[n % makers.length] as () => string)();
      distinct.add(shapeOf(text));
      expect(redactInbound(text), text).toBe(text);
    }
    console.log(`texts with no card: ${distinct.size} distinct layouts`);
    expect(distinct.size).toBeGreaterThan(NO_CARD_MIN);
  });

  it("removes a card typed in two halves, and leaves a date range alone", () => {
    expect(redactInbound("41111111 11111111")).toBe("[card number removed]");
    expect(redactInbound("Available 23112026 - 25112026")).toBe("Available 23112026 - 25112026");
    expect(redactInbound("11232026 11252026 or 20261123 20261125")).toBe(
      "11232026 11252026 or 20261123 20261125",
    );
    expect(redactInbound("Available 2026-11-13 - 2026-11-19")).toBe(
      "Available 2026-11-13 - 2026-11-19",
    );
  });

  it("C1: removes a card written with any of the other hyphens and dashes", () => {
    for (let code = 0x2010; code <= 0x2015; code += 1) {
      const dash = String.fromCodePoint(code);
      const label = `U+${code.toString(16)}`;
      expect(redactInbound(["4111", "1111", "1111", "1111"].join(dash)), label).toBe(
        "[card number removed]",
      );
      expect(redactInbound(["4111", "1111", "1111", "1111"].join(` ${dash} `)), label).toBe(
        "[card number removed]",
      );
    }
    expect(redactInbound("4111\u20111111\u20111111\u20111111")).toBe("[card number removed]");
    // A date range written with an en dash is still not a card.
    expect(redactInbound("Available 2026-11-13 \u2013 2026-11-19")).toBe(
      "Available 2026-11-13 \u2013 2026-11-19",
    );
  });

  it("C2a: does not take the first group of a second card for the first card's security code", () => {
    expect(redactInbound("Cards 3782 822463 10005 4111 1111 1111 1111")).toBe(
      "Cards [card number removed] [card number removed]",
    );
  });

  it("C2b: leaves a phone number written as three digits and seven after a card", () => {
    expect(redactInbound("Card 4111 1111 1111 1111 415 5552671")).toBe(
      "Card [card number removed] 415 5552671",
    );
  });

  it("C2c: leaves a date or a decimal amount that follows a card", () => {
    expect(redactInbound("Card 3782 822463 10005 2026-11-14")).toBe(
      "Card [card number removed] 2026-11-14",
    );
    expect(redactInbound("Card 4111 1111 1111 1111 123.45$")).toBe(
      "Card [card number removed] 123.45$",
    );
    expect(redactInbound("Card 3782 822463 10005 2026\u201311\u201314")).toBe(
      "Card [card number removed] 2026\u201311\u201314",
    );
    // With a space after the dot the three digits are a security code again.
    expect(redactInbound("Card 4111 1111 1111 1111 123. 45 left")).toBe(
      "Card [card number removed]. 45 left",
    );
  });

  it("R3: removes a security code that has an expiry joined to it by a dash", () => {
    expect(redactInbound("Card 4111 1111 1111 1111 123-12/29")).toBe(
      "Card [card number removed]-12/29",
    );
    expect(redactInbound("Card 3782 822463 10005 1234-12/29")).toBe(
      "Card [card number removed]-12/29",
    );
    // A real date and a real amount are still left alone.
    expect(redactInbound("Card 3782 822463 10005 2026-11-14")).toBe(
      "Card [card number removed] 2026-11-14",
    );
    expect(redactInbound("Card 4111 1111 1111 1111 123.45$")).toBe(
      "Card [card number removed] 123.45$",
    );
  });

  it("O1: removes a card written with non-breaking spaces round its dashes", () => {
    const nbsp = String.fromCodePoint(0xa0);
    for (const dash of ["-", String.fromCodePoint(0x2013)]) {
      const gap = nbsp + dash + nbsp;
      expect(redactInbound(`Card ${["4111", "1111", "1111", "1111"].join(gap)}`), dash).toBe(
        "Card [card number removed]",
      );
      const mixed = ` ${dash}${nbsp}`;
      expect(redactInbound(`Card ${["4111", "1111", "1111", "1111"].join(mixed)}`), dash).toBe(
        "Card [card number removed]",
      );
    }
  });

  it("S2: leaves ordinary text that starts with digits on the line after a card", () => {
    expect(redactInbound("Card 4111 1111 1111 1111\n123-125 Main St")).toBe(
      "Card [card number removed]\n123-125 Main St",
    );
    expect(redactInbound("Card 4111 1111 1111 1111\n123.456 MHz")).toBe(
      "Card [card number removed]\n123.456 MHz",
    );
    // A code with its expiry joined on still goes, with two or four digits for the year.
    expect(redactInbound("Card 4111 1111 1111 1111 123-12/29")).toBe(
      "Card [card number removed]-12/29",
    );
    expect(redactInbound("Card 3782 822463 10005 1234-12/29")).toBe(
      "Card [card number removed]-12/29",
    );
    expect(redactInbound("Card 4111 1111 1111 1111 123-1/2029")).toBe(
      "Card [card number removed]-1/2029",
    );
    expect(redactInbound("Card 3782 822463 10005 2026-11-14")).toBe(
      "Card [card number removed] 2026-11-14",
    );
    expect(redactInbound("Card 4111 1111 1111 1111 123.45$")).toBe(
      "Card [card number removed] 123.45$",
    );
  });

  it("T5: removes the digits after a card that make it a longer card of the same brand", () => {
    expect(redactInbound("19-digit card 4111 1111 1111 1111 128.456 MHz")).toBe(
      "19-digit card [card number removed].456 MHz",
    );
    expect(redactInbound("19-digit card 4111 1111 1111 1111 128 5552671")).toBe(
      "19-digit card [card number removed] 5552671",
    );
    expect(redactInbound("Card 6011 0009 9013 9424 9")).toBe("Card [card number removed]");
    expect(redactInbound("Card 6011 0009 9013 9424 26")).toBe("Card [card number removed]");
    expect(redactInbound("Cards 4111 1111 1111 1111 4111 1111 1111 1111 128.456 MHz")).toBe(
      "Cards [card number removed] [card number removed].456 MHz",
    );
  });

  it("T6: removes the whole card when a number in front pairs with its first groups", () => {
    for (const joint of [" ", "-"]) {
      expect(redactInbound(`Ref 4008${joint}4111 1111 1111 1111`), JSON.stringify(joint)).toBe(
        "Ref [card number removed]",
      );
    }
    // Joined by one of the newer separators, the number in front is no part of a card.
    for (const joint of ["\u2013", "\u00a0-\u00a0"]) {
      expect(redactInbound(`Ref 4008${joint}4111 1111 1111 1111`), JSON.stringify(joint)).toBe(
        `Ref 4008${joint}[card number removed]`,
      );
    }
    // Two separate cards side by side are still two.
    expect(redactInbound("Cards 4111 1111 1111 1111 5500 0000 0000 0004")).toBe(
      "Cards [card number removed] [card number removed]",
    );
    expect(redactInbound("Cards 4111 1111 1111 1111 4111 1111 1111 1111")).toBe(
      "Cards [card number removed] [card number removed]",
    );
  });

  it("T7: takes two eight-digit groups for dates only when both are real calendar dates", () => {
    expect(redactInbound("24022000 31021906")).toBe("[card number removed]");
    expect(redactInbound("Available 23112026 - 25112026")).toBe("Available 23112026 - 25112026");
    // 29 February exists in 2024 and not in 2023.
    expect(redactInbound("29022024 28022024")).toBe("29022024 28022024");
  });

  it("N1: keeps a phone number written 3-3-4 after a card, even where its first digits would complete a longer card", () => {
    expect(redactInbound("exp 2029 4384-2602-7692-5201 555 010 0199")).toBe(
      "exp 2029 [card number removed] 555 010 0199",
    );
    // The same three digits go when anything else follows them: they are card digits.
    expect(redactInbound("exp 2029 4384-2602-7692-5201 555 0100199")).toBe(
      "exp 2029 [card number removed] 0100199",
    );
    expect(redactInbound("exp 2029 4384-2602-7692-5201 555.10")).toBe(
      "exp 2029 [card number removed].10",
    );
  });

  it("V4: runs the removal on through every card that starts inside the first, except into a 3-3-4 phone number", () => {
    for (const text of [
      "Cards 2221-6961-2307-2567-3427-058321-21876",
      "Cards 4876 5090 7052 3876 4769 4525 4105 0541 830",
      "Cards 3601 6126 1633 2945 6281 9896 3634 6123 44",
      "Ref 4002\u20136011 5713 8442 4302 311",
      "Ref 4002 6011 5713 8442 4302 311",
      "Ref 4008\u20134913 2457 3430 6",
      "Ref 4006\u20133661 3669 9890 79",
    ]) {
      const cleaned = redactInbound(text);
      expect(cleaned, JSON.stringify(text)).toContain("[card number removed]");
      // The reference stays where a newer separator joins it. No card digit does.
      expect(cleaned.replace(/^Ref \d{4}\u2013/, ""), JSON.stringify(text)).not.toMatch(/\d{4}/);
    }
    // 6149 7196 5096 555 passes for a fifteen-digit card, but its last group begins a
    // phone number written 3-3-4, and that is left whole.
    expect(redactInbound("ref 12 5571.6149.7196.5096 555 010 0199")).toBe(
      "ref 12 [card number removed] 555 010 0199",
    );
    expect(redactInbound("Ref 4008 4111 1111 1111 1111")).toBe("Ref [card number removed]");
  });

  it("W2: leaves a phone number whole only where one group of it would end a card's own tail", () => {
    // The second card's last group begins a phone number. The card still goes, all but the
    // three digits that read as the start of the phone number, as on main.
    for (const text of [
      "Cards 5104 4620 1289 3455 6011 0268 1693 1814 289 555 2671",
      "Ref 4002\u20136011 5713 8442 4302 311 555 2671",
    ]) {
      const cleaned = redactInbound(text);
      expect(cleaned, JSON.stringify(text)).toContain("[card number removed]");
      expect(
        cleaned.replace(/ 2671$/, "").replace(/^Ref \d{4}\u2013/, ""),
        JSON.stringify(text),
      ).not.toMatch(/\d{4}/);
    }
    // A sixteen-digit card's own tail and the first group of a phone number: left whole.
    expect(redactInbound("ref 12 5571.6149.7196.5096 555 010 0199")).toBe(
      "ref 12 [card number removed] 555 010 0199",
    );
  });

  it("Y1: removes the whole of a next card whose last group begins a phone number", () => {
    const cleaned = redactInbound("Cards 2720 4252 9500 5031 6011 2275 7427 591 555 2671");
    expect(cleaned).toBe("Cards [card number removed] 555 2671");
    // A card's own tail and the first group of a phone number are still left whole.
    expect(redactInbound("ref 12 5571.6149.7196.5096 555 010 0199")).toBe(
      "ref 12 [card number removed] 555 010 0199",
    );
  });

  it("Y2: counts a newer separator only in a card that uses it throughout", () => {
    expect(redactInbound("Ref 4093\u20113433 5087 8900 773 555 2671")).toBe(
      "Ref 4093\u2011[card number removed] 555 2671",
    );
    expect(redactInbound("Ref 4008\u20134111 1111 1111 1111")).toBe(
      "Ref 4008\u2013[card number removed]",
    );
    expect(redactInbound("Ref 4002\u20136011 5713 8442 4302 311")).toBe(
      "Ref 4002\u2013[card number removed]",
    );
    // Four clock times in two ranges are no card when the dashes are not plain ones.
    expect(redactInbound("Hours 2240\u20132350 0900\u20131700")).toBe(
      "Hours 2240\u20132350 0900\u20131700",
    );
    // A card written with one newer separator throughout is still a card.
    expect(redactInbound("4111\u20111111\u20111111\u20111111")).toBe("[card number removed]");
    expect(redactInbound("4111\u00a0-\u00a01111\u00a0-\u00a01111\u00a0-\u00a01111")).toBe(
      "[card number removed]",
    );
    expect(redactInbound("4111 \u2013 1111 \u2013 1111 \u2013 1111")).toBe("[card number removed]");
  });

  it("Y3: takes three groups for a phone number only with the long accepted separators between them", () => {
    expect(redactInbound("Card 4111 1111 1111 1111 128\u2013555 2671")).toBe(
      "Card [card number removed]\u2013555 2671",
    );
    // As it always has, the plain layout keeps the 128.
    expect(redactInbound("4111 1111 1111 1111 128 555 2671")).toBe(
      "[card number removed] 128 555 2671",
    );
    expect(redactInbound("exp 2029 4384-2602-7692-5201 555 010 0199")).toBe(
      "exp 2029 [card number removed] 555 010 0199",
    );
  });

  it("scrubs a known value however its letters and digits are grouped", () => {
    // A value is matched by its letters and digits, however they are grouped.
    expect(scrubValues("member ABCD 1234, also abcd-12-34.", ["ABCD1234"])).toBe(
      "member [removed], also [removed].",
    );
    expect(scrubValues("id ABCD:1234 / A.B.C.D_1234", ["ABCD1234"])).toBe(
      "id [removed] / [removed]",
    );
    // Other text is left alone.
    expect(scrubValues("member ABCE 1234 stays", ["ABCD1234"])).toBe("member ABCE 1234 stays");
  });

  it("removes a link's token from an error even when the token is full of dashes", () => {
    const token = "ab--_-cd__--EF-_-_gh0123456789ijklmnopqrstu";
    const text = safeErrorText(new Error(`URL token rejected: ${token}`), [
      `https://ambaron.test/a/${token}`,
      token,
    ]);
    expect(text).toBe("URL token rejected: [removed]");
  });

  it("makes an error safe to store", () => {
    const error = new Error(
      "rejected: Approve here: https://ambaron.test/a/abcdefghijklmnopqrstuvwxyz0123456789 for Zq9-Wx81",
    );
    const text = safeErrorText(error, ["Zq9-Wx81"]);
    expect(text).toContain("rejected");
    expect(text).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(text).not.toContain("Zq9-Wx81");
    expect(safeErrorText(new Error("x".repeat(2000))).length).toBe(500);
  });

  it("keeps a payments error's status and code after its own words", () => {
    expect(
      safeErrorText(new PaymentsError("Stripe refused the request", { status: 404, code: 2 })),
    ).toBe("Stripe refused the request (HTTP 404, code 2)");
    expect(safeErrorText(new PaymentsError("Stripe's answer was not JSON", { status: 502 }))).toBe(
      "Stripe's answer was not JSON (HTTP 502)",
    );
    expect(
      safeErrorText(new PaymentsError("Stripe could not be reached or did not answer in time")),
    ).toBe("Stripe could not be reached or did not answer in time");
  });

  it("keeps a listings error's status and code after its own words", () => {
    expect(
      safeErrorText(new ListingSearchError("the listings search failed", { status: 500, code: 7 })),
    ).toBe("the listings search failed (HTTP 500, code 7)");
    expect(
      safeErrorText(
        new ListingSearchError("the listings provider refused the key", { status: 401 }),
      ),
    ).toBe("the listings provider refused the key (HTTP 401)");
    expect(
      safeErrorText(new ListingSearchError("the listings provider could not be reached")),
    ).toBe("the listings provider could not be reached");
  });

  it("writes a status or code only when it is a small whole number, and never cuts it off", () => {
    const odd = new PaymentsError("Stripe refused the request", {
      status: 1.5,
      code: 1e12,
    });
    expect(safeErrorText(odd)).toBe("Stripe refused the request");
    expect(
      safeErrorText(new PaymentsError("Stripe refused the request", { status: -1, code: 3 })),
    ).toBe("Stripe refused the request (code 3)");
    const long = safeErrorText(new ListingSearchError("y".repeat(2000), { status: 429 }));
    expect(long.length).toBe(500);
    expect(long.endsWith("y (HTTP 429)")).toBe(true);
  });

  it("writes only the numeric status when an adapter's code is not a number", () => {
    const payments = new PaymentsError("Stripe refused the request", {
      status: 400,
      code: "invalid_request_error" as unknown as number,
    });
    expect(safeErrorText(payments)).toBe("Stripe refused the request (HTTP 400)");
    const listings = new ListingSearchError("the listings search failed", {
      status: 400,
      code: "bad_query (sk_test_x)" as unknown as number,
    });
    expect(safeErrorText(listings)).toBe("the listings search failed (HTTP 400)");
  });

  it("never throws on an adapter's error whose details are missing, null or throw when read", () => {
    const nulled = Object.assign(new PaymentsError("Stripe refused the request"), {
      details: null,
    });
    expect(safeErrorText(nulled)).toBe("Stripe refused the request");
    const deleted = new ListingSearchError("the listings search failed", { status: 500 });
    Reflect.deleteProperty(deleted, "details");
    expect(safeErrorText(deleted)).toBe("the listings search failed");
    const throwing = new PaymentsError("Stripe refused the request", { status: 404 });
    Object.defineProperty(throwing, "details", {
      get() {
        throw new Error("details could not be read");
      },
    });
    expect(safeErrorText(throwing)).toBe("Stripe refused the request");
    const throwingStatus = new ListingSearchError("the listings search failed");
    Object.defineProperty(throwingStatus, "details", {
      value: {
        get status() {
          throw new Error("status could not be read");
        },
      },
    });
    expect(safeErrorText(throwingStatus)).toBe("the listings search failed");
  });

  it("never ends the cut message on half of a surrogate pair", () => {
    const text = safeErrorText(new PaymentsError("\u{1F600}".repeat(250), { status: 429 }));
    expect(text.endsWith("\u{1F600} (HTTP 429)")).toBe(true);
    expect(text).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
    expect(text.length).toBeLessThanOrEqual(500);
  });

  it("adds nothing to any other kind of error, and still takes a secret out of it", () => {
    const error = new Error("refused (HTTP 404, code 2) for sk_test_Mq7Rv2Lp9Zx4Wc8N");
    Object.assign(error, { details: { status: 404, code: 2 }, status: 404, code: 2 });
    expect(safeErrorText(error, ["sk_test_Mq7Rv2Lp9Zx4Wc8N"])).toBe(
      "refused (HTTP 404, code 2) for [removed]",
    );
    expect(safeErrorText(new Error("plain"))).toBe("plain");
  });
});

describe("tools offered by kind of run", () => {
  it("offers acting tools only to a run started by the buyer's own message", () => {
    const names = (trust: "customer" | "third_party" | "system") =>
      toolsFor(trust)
        .map((tool) => tool.name)
        .sort();
    expect(names("customer")).toEqual([
      "accept_quote",
      "add_car",
      "answer_dealer",
      "ask_dealer",
      // Step 4: shops.
      "ask_to_call_shops",
      "call_dealer",
      "car_details",
      // Step 4: owner agent.
      "car_recalls",
      "change_search",
      // Step 4: owner agent.
      "check_estimate",
      "compare_cars",
      "create_task",
      "deal_fell_through",
      "end_buying_pass",
      "end_search",
      "explain_pass_refund",
      // Step 4: shops.
      "find_shops",
      "list_cars",
      // Step 4: owner agent.
      "loan_math",
      "manage_plan",
      // Step 4: owner agent.
      "note_estimate",
      "out_the_door",
      "pause_search",
      "redeem_free_quarter",
      "remember_observation",
      "remove_car",
      // Step 4: owner agent.
      "renewal_dates",
      "reply_to_customer",
      "resume_search",
      "save_search",
      // Step 4: owner agent.
      "savings_tally",
      "send_dealer_plan",
      "set_renewal",
      "show_matches",
      "show_quotes",
      // Step 4: owner agent.
      "show_shop_quotes",
      "start_buying_pass",
      "text_dealer",
      "turn_off_texts",
      "update_card",
    ]);
    // The payment tool is offered only while PAY_ON_BEHALF is "stand-in", and then only to a
    // run the buyer's own message started.
    const withPayments = (trust: "customer" | "third_party" | "system") =>
      toolsFor(trust, { payOnBehalf: true })
        .map((tool) => tool.name)
        .sort();
    expect(withPayments("customer")).toEqual([
      "accept_quote",
      "add_car",
      "answer_dealer",
      "ask_dealer",
      // Step 4: shops.
      "ask_to_call_shops",
      "call_dealer",
      "car_details",
      // Step 4: owner agent.
      "car_recalls",
      "change_search",
      // Step 4: owner agent.
      "check_estimate",
      "compare_cars",
      "create_task",
      "deal_fell_through",
      "end_buying_pass",
      "end_search",
      "explain_pass_refund",
      // Step 4: shops.
      "find_shops",
      "list_cars",
      // Step 4: owner agent.
      "loan_math",
      "manage_plan",
      // Step 4: owner agent.
      "note_estimate",
      "out_the_door",
      "pause_search",
      "propose_payment",
      "redeem_free_quarter",
      "remember_observation",
      "remove_car",
      // Step 4: owner agent.
      "renewal_dates",
      "reply_to_customer",
      "resume_search",
      "save_search",
      // Step 4: owner agent.
      "savings_tally",
      "send_dealer_plan",
      "set_renewal",
      "show_matches",
      "show_quotes",
      // Step 4: owner agent.
      "show_shop_quotes",
      "start_buying_pass",
      "text_dealer",
      "turn_off_texts",
      "update_card",
    ]);
    expect(withPayments("third_party")).toEqual(names("third_party"));
    expect(withPayments("system")).toEqual(names("system"));
    // Telling the buyer and taking notes are allowed to a run started from outside.
    expect(names("third_party")).toEqual([
      "create_task",
      "remember_observation",
      "reply_to_customer",
    ]);
    expect(names("system")).toEqual(names("third_party"));
    // An alert run is offered its two tools and nothing else, with or without payments.
    for (const on of [{}, { payOnBehalf: true }]) {
      expect(
        toolsFor("alert", on)
          .map((tool) => tool.name)
          .sort(),
      ).toEqual(["send_alert", "send_nothing"]);
    }
    // A run a dealer's email started is offered record_quote and nothing else.
    for (const on of [{}, { payOnBehalf: true }]) {
      expect(
        toolsFor("dealer", on)
          .map((tool) => tool.name)
          .sort(),
      ).toEqual([
        "draft_reply",
        "finish",
        "note_for_buyer",
        "record_dealer_reply",
        "record_future_answer",
        "record_quote",
        "reply_to_dealer",
      ]);
    }
  });
});

describe("ids and config", () => {
  it("makes the same key from the same parts, and different keys otherwise", () => {
    expect(idempotencyKey("event", "abc", "reply", 1)).toBe(
      idempotencyKey("event", "abc", "reply", 1),
    );
    expect(idempotencyKey("event", "abc", "reply", 1)).not.toBe(
      idempotencyKey("event", "abc", "reply", 2),
    );
    expect(idempotencyKey("ab", "c")).not.toBe(idempotencyKey("a", "bc"));
  });

  it("fingerprints an action the same way whatever order its fields are in", () => {
    expect(stableJson({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe('{"a":[2,{"c":4,"d":3}],"b":1}');
    expect(actionDigest("payment.make", { amountCents: 4500, what: "x" })).toBe(
      actionDigest("payment.make", { what: "x", amountCents: 4500 }),
    );
    expect(actionDigest("payment.make", { amountCents: 4500 })).not.toBe(
      actionDigest("payment.make", { amountCents: 9000 }),
    );
  });

  it("makes long random tokens", () => {
    expect(newToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newToken()).not.toBe(newToken());
  });

  it("refuses to start in production without its secrets", () => {
    expect(() => loadConfig({ AMBARON_ENV: "production" } as NodeJS.ProcessEnv)).toThrow(
      /DATABASE_URL, AMBARON_VAULT_KEY, OPENAI_API_KEY/,
    );
    expect(loadConfig({} as NodeJS.ProcessEnv).MODEL_ACT).toBe("gpt-6.2-sol");
  });
});
