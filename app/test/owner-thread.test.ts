// The buyer's own thread as owner-role code finds it (ensureCustomerConversation in
// src/db/queries.ts): each buyer's own, whoever texted last, so a text an owner's transaction
// records goes to the buyer it is for. Row security narrows a buyer's scope to their own rows; an
// owner's transaction is not narrowed, so the query must name the buyer itself.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { freshDatabase, harness, newPhone, replyOnce } from "./helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

describe("the buyer's own thread, as the owner finds it", () => {
  it("is each buyer's own, whoever texted last, and the same as in the buyer's scope", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const scopes: Scope[] = [];
    for (const _ of [1, 2]) {
      const phone = newPhone();
      await h.text(phone, "hello");
      scopes.push(await h.scopeFor(phone));
    }
    const [first, second] = scopes as [Scope, Scope];
    const asOwner = (scope: Scope) =>
      systemRun(h.ambaron.db, (tx) => ensureCustomerConversation(tx, scope.customerId));
    const inScope = (scope: Scope) =>
      scope.run((tx) => ensureCustomerConversation(tx, scope.customerId));
    // The second buyer texted last; the first buyer's thread is still the first buyer's.
    expect(await asOwner(first)).toBe(await inScope(first));
    expect(await asOwner(second)).toBe(await inScope(second));
    expect(await asOwner(first)).not.toBe(await asOwner(second));
    // A buyer with no message yet gets a thread of their own, not anyone else's.
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        ensureCustomerConversation(tx, first.customerId, "sms"),
      ),
    ).not.toBe(await asOwner(second));
  });
});
