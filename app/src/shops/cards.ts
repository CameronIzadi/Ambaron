// The parts of the text that carries a search's shops (docs/shops.md, "The cards"), put together at
// send time from stored rows: the words before the cards, then for each shop its drawn picture and
// under it its place, name and link, then the one question that invites the calls. Read by the
// outbox in the customer's own scope, with only the columns of the shop list the run role may read.
// The stored payload names the search alone, so nothing a model wrote reaches a card.

import { and, eq, inArray } from "drizzle-orm";
import type { OutboundPart } from "../channels/types.js";
import type { Tx } from "../db/client.js";
import { shopSearches, shops } from "../db/schema/shops.js";
import type { ShopCardData } from "./card-render.js";
import { hoursLine } from "./hours.js";
import { readableNumber } from "./phone.js";
import { SHOP_WORDS } from "./wording.js";

/** One shop of the text: what its picture draws and the words under it. */
export interface ShopCardPart {
  data: ShopCardData;
  text: string;
}

/**
 * A search's shops as shown, in their places, from the stored rows: undefined when the search is
 * not the customer's, is not answered, or names a shop that cannot be read. Call inside the
 * customer's scope.
 */
export async function shopCardsOf(tx: Tx, searchId: string): Promise<ShopCardPart[] | undefined> {
  const [search] = await tx
    .select({ state: shopSearches.state, shown: shopSearches.shown })
    .from(shopSearches)
    .where(and(eq(shopSearches.id, searchId)))
    .limit(1);
  if (search?.state !== "done" || search.shown.length === 0) {
    return undefined;
  }
  const rows = await tx
    .select({
      id: shops.id,
      name: shops.name,
      phone: shops.phone,
      phoneConfirmedAt: shops.phoneConfirmedAt,
      kind: shops.kind,
      hours: shops.hours,
      hoursSource: shops.hoursSource,
    })
    .from(shops)
    .where(
      inArray(
        shops.id,
        search.shown.map((shown) => shown.shopId),
      ),
    );
  const byId = new Map(rows.map((row) => [row.id, row]));
  const parts: ShopCardPart[] = [];
  for (const shown of [...search.shown].sort((a, b) => a.place - b.place)) {
    const row = byId.get(shown.shopId);
    if (!row) {
      return undefined;
    }
    parts.push({
      data: {
        place: shown.place,
        name: row.name,
        phone: readableNumber(row.phone),
        kind: row.kind,
        miles: shown.miles,
        confirmed: row.phoneConfirmedAt !== null,
        hoursLine: hoursLine(row.hours),
        hoursSource: row.hoursSource,
      },
      text: SHOP_WORDS.cardText(shown.place, row.name, shown.link),
    });
  }
  return parts;
}

/**
 * The text's parts: the words first, then each shop's picture (when it was drawn) and its words,
 * then the closing question. The texting provider refuses two text parts in a row, so words that
 * would follow a text part go into it after a blank line, as a car's card does (carParts).
 */
export function shopParts(
  words: string,
  cards: readonly { picture: Uint8Array | null; text: string; place: number }[],
): OutboundPart[] {
  const parts: OutboundPart[] = [];
  const addText = (value: string) => {
    const last = parts.at(-1);
    if (last?.type === "text") {
      last.value = `${last.value}\n\n${value}`;
    } else {
      parts.push({ type: "text", value });
    }
  };
  addText(words);
  for (const card of cards) {
    if (card.picture) {
      parts.push({
        type: "picture",
        bytes: card.picture,
        contentType: "image/png",
        filename: `shop-${card.place}.png`,
      });
    }
    addText(card.text);
  }
  addText(SHOP_WORDS.resultsClosing);
  return parts;
}

/** The text's words in the order its parts have, for the body sent and the body stored. */
export function inShopOrder(words: string, cards: readonly { text: string }[]): string {
  return [words, ...cards.map((card) => card.text), SHOP_WORDS.resultsClosing].join("\n\n");
}
