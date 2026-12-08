// The owner's latest shop cards, as the note of a run of their own shows them (docs/shops.md, "The
// tools"). A tool's answer is not kept from one run to the next, so without this a run started by
// the owner's next text ("call the first two") had no shop_id to pass to ask_to_call_shops, and a
// real model told the owner to search again.
//
// Read in the owner's own scope, from the columns the run role may read. It mirrors what
// ask_to_call_shops calls from (ShopStore.lastSearch: the newest search that is done) and shows only
// what the model needs to name a shop back: its id, its place on the cards and its name. No number,
// address, link or price: those are code's to text.

import { and, desc, eq, inArray } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { shopSearches, shops } from "../db/schema/shops.js";

export interface ShopSearchForModel {
  job: string;
  shops: { shop_id: string; place: number; name: string }[];
}

/** The owner's newest finished shop search with the shops its cards showed, or none. */
export async function lastShopSearchForModel(
  tx: Tx,
  customerId: string,
): Promise<ShopSearchForModel | undefined> {
  const [search] = await tx
    .select({ job: shopSearches.job, shown: shopSearches.shown })
    .from(shopSearches)
    .where(and(eq(shopSearches.customerId, customerId), eq(shopSearches.state, "done")))
    .orderBy(desc(shopSearches.createdAt))
    .limit(1);
  if (!search || search.shown.length === 0) {
    return undefined;
  }
  const rows = await tx
    .select({ id: shops.id, name: shops.name })
    .from(shops)
    .where(
      inArray(
        shops.id,
        search.shown.map((shown) => shown.shopId),
      ),
    );
  const names = new Map(rows.map((row) => [row.id, row.name]));
  return {
    job: search.job,
    shops: [...search.shown]
      .sort((a, b) => a.place - b.place)
      .flatMap((shown) => {
        const name = names.get(shown.shopId);
        return name === undefined ? [] : [{ shop_id: shown.shopId, place: shown.place, name }];
      }),
  };
}
