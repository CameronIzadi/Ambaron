// What a dealer's run is given (src/agent/dealer-context.ts, through buildContext): its own rules,
// the thread's emails with code's line in front of each of the dealer's, and one note last; and
// never the buyer's name, phone, email address, street address or budget, their texts, or another
// dealer's name. Every buyer, dealer and car is invented.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildContext, STATE_NOTE_HEAD, TRUST_NOTE } from "../src/agent/context.js";
import { APPROVED_TO_SHARE_NOTHING } from "../src/agent/dealer-context.js";
import { DEALER_RUN_RULES } from "../src/agent/rules/dealer-run.js";
import type { Database } from "../src/db/client.js";
import { dealers, dealerThreads } from "../src/db/schema/pass.js";
import { customerCards } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { dealerBuyer } from "./dealer-run-fixtures.js";
import { freshDatabase, harness, replyOnce, setCard } from "./helpers.js";
import { addListing, NOW, unique } from "./quote-fixtures.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const SECRETS = {
  name: "Priya Ramaswamy",
  phone: "+1 305 555 0199",
  email: "priya.ramaswamy@example.com",
  address: "1200 Brickell Bay Drive, Apt 4",
  budget: "$31,750",
};

describe("a dealer's run's context", () => {
  it("holds its own rules, the thread's emails and one note last, in that order", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await dealerBuyer(h, database, {
      text: "Thanks for asking. Can you come in Saturday for a test drive?",
    });
    const built = await buildContext(buyer.scope, {
      trust: "dealer",
      clock: { now: () => NOW },
      conversationId: "00000000-0000-4000-8000-000000000001",
      dealer: { threadId: buyer.threadId, emailId: buyer.emailId, emailsPerDay: 3 },
    });
    expect(built.system).toBe(`${DEALER_RUN_RULES}\n\nThis run: ${TRUST_NOTE.dealer}`);
    expect(built.messages.map((message) => message.role)).toEqual(["user", "state"]);
    const [email, note] = built.messages as { role: string; content: string }[];
    expect(email?.content.split("\n").slice(0, 4)).toEqual([
      expect.stringMatching(
        new RegExp(
          `^\\[From the dealer, \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} UTC, email ${buyer.emailId}; attachments: 1\\. quote\\.pdf \\(application/pdf, 4 KB\\); 2\\. order\\.jpg \\(image/jpeg, 9 KB\\)\\]$`,
        ),
      ),
      "Subject: Re: 2023 Honda CR-V EX-L",
      "",
      "Thanks for asking. Can you come in Saturday for a test drive?",
    ]);
    expect(note?.content.startsWith(STATE_NOTE_HEAD)).toBe(true);
    const known = JSON.parse(note?.content.split("What you know, as JSON:\n")[1] ?? "{}");
    expect(known).toMatchObject({
      car: {
        year: 2023,
        make: "Honda",
        model: "CR-V",
        trim: "EX-L",
        vin: "1HGCV1F30PA000123",
        listed_price: "$28,500",
      },
      dealer: "Coral Springs Honda",
      buyer: { ready_to_buy: true },
      approved_to_share: APPROVED_TO_SHARE_NOTHING,
      this_email_id: buyer.emailId,
      quotes_so_far: [],
      emails_this_thread_may_still_send_today: 3,
    });
  });

  it("holds none of the buyer's details, their texts, or another dealer's name", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await dealerBuyer(h, database);
    await setCard(buyer.scope, {
      name: SECRETS.name,
      phone: SECRETS.phone,
      email: SECRETS.email,
      address: SECRETS.address,
      budget: SECRETS.budget,
    });
    await h.text(
      buyer.phone,
      `I'm ${SECRETS.name}, my budget is ${SECRETS.budget}, call ${SECRETS.phone}`,
    );
    // Another thread of the same buyer's pass, with another dealer.
    const [other] = await systemRun(database.db, (tx) =>
      tx
        .insert(dealers)
        .values({ provider: "stand-in", providerRef: unique("d"), name: "Kendall Toyota Rival" })
        .returning(),
    );
    const { listingId } = await addListing(database, buyer.customerId, {
      dealerName: "Kendall Toyota Rival",
      vin: "2T3P1RFV0NW000999",
    });
    expect(other?.id).toBeDefined();
    expect(listingId).toBeDefined();
    const cards = await buyer.scope.run((tx) => tx.select().from(customerCards));
    expect(JSON.stringify(cards)).toContain(SECRETS.budget);
    const built = await buildContext(buyer.scope, {
      trust: "dealer",
      clock: { now: () => NOW },
      conversationId: "00000000-0000-4000-8000-000000000001",
      dealer: { threadId: buyer.threadId, emailId: buyer.emailId, emailsPerDay: 3 },
    });
    const everything = JSON.stringify(built);
    for (const [what, value] of Object.entries(SECRETS)) {
      expect(everything, what).not.toContain(value);
    }
    expect(everything).not.toContain("Priya");
    expect(everything).not.toContain("Kendall Toyota Rival");
    expect(everything).not.toContain("budget is");
  });

  it("names the car as gone once its stored row has run out", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await dealerBuyer(h, database);
    await systemRun(database.db, (tx) =>
      tx.update(dealerThreads).set({ listingId: null }).where(eq(dealerThreads.id, buyer.threadId)),
    );
    const built = await buildContext(buyer.scope, {
      trust: "dealer",
      clock: { now: () => NOW },
      conversationId: "00000000-0000-4000-8000-000000000001",
      dealer: { threadId: buyer.threadId, emailId: buyer.emailId, emailsPerDay: 3 },
    });
    expect(JSON.stringify(built.messages.at(-1))).toContain("stored listing has run out");
  });
});
