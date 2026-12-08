// Draws a shop's card as a PNG on the server (docs/shops.md, "The cards"), the way the free check
// draws its card (src/check/card-render.ts): satori lays it out as SVG with the site's own fonts,
// read from the @fontsource packages on disk, and resvg turns it into a PNG. Nothing is fetched and
// nothing is written; the bytes go to the texting provider's upload with the text and are dropped.
//
// A PLAIN STAND-IN, not a design: the shop's place and name, its kind, its distance, whether its
// number was checked on its own site, and its hours, in dark type on a plain light ground. The
// designed card is the lead's to make, with mocks first, and replaces this one.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Resvg } from "@resvg/resvg-js";
import satori from "satori";
import type { ShopHoursSource, ShopKind } from "../db/schema/shops.js";
import { SHOP_WORDS } from "./wording.js";

export const SHOP_CARD_WIDTH = 1200;
export const SHOP_CARD_HEIGHT = 630;

/** What one card shows, every fact code's own. */
export interface ShopCardData {
  place: number;
  name: string;
  /** As a person reads it: (305) 555-0142. */
  phone: string;
  kind: ShopKind;
  miles: number | null;
  confirmed: boolean;
  hoursLine: string;
  hoursSource: ShopHoursSource;
}

type Weight = 400 | 600;
let fonts: { name: string; data: Buffer; weight: Weight; style: "normal" }[] | undefined;

function cardFonts() {
  if (!fonts) {
    const require = createRequire(import.meta.url);
    const file = (weight: Weight) =>
      readFileSync(require.resolve(`@fontsource/inter/files/inter-latin-${weight}-normal.woff`));
    fonts = [
      { name: "Inter", data: file(400), weight: 400, style: "normal" },
      { name: "Inter", data: file(600), weight: 600, style: "normal" },
    ];
  }
  return fonts;
}

interface Node {
  type: string;
  props: { style?: Record<string, string | number>; children?: Node | Node[] | string };
}
const el = (
  type: string,
  style: Record<string, string | number>,
  children?: Node | Node[] | string,
): Node => ({ type, props: { style, children } });

const INK = "#1f2430";
const SOFT = "#5b6272";
const GROUND = "#f6f3ee";

function layout(card: ShopCardData): Node {
  const line = (text: string, style: Record<string, string | number> = {}) =>
    el("div", { display: "flex", fontSize: 40, color: SOFT, marginTop: 18, ...style }, text);
  return el(
    "div",
    {
      display: "flex",
      flexDirection: "column",
      width: SHOP_CARD_WIDTH,
      height: SHOP_CARD_HEIGHT,
      padding: 64,
      backgroundColor: GROUND,
      fontFamily: "Inter",
      color: INK,
    },
    [
      el("div", { display: "flex", fontSize: 40, color: SOFT }, `${card.place}`),
      el(
        "div",
        { display: "flex", fontSize: 64, fontWeight: 600, marginTop: 12, lineHeight: 1.1 },
        card.name,
      ),
      line(`${SHOP_WORDS.cardKind[card.kind]} · ${SHOP_WORDS.cardMiles(card.miles)}`),
      line(card.phone, { color: INK, fontWeight: 600 }),
      line(card.confirmed ? SHOP_WORDS.cardConfirmed : SHOP_WORDS.cardUnconfirmed),
      line(
        card.hoursSource === "page" ? card.hoursLine : SHOP_WORDS.cardDefaultHours(card.hoursLine),
      ),
    ],
  );
}

/** The card as PNG bytes. */
export async function renderShopCard(card: ShopCardData): Promise<Uint8Array> {
  const svg = await satori(layout(card) as unknown as Parameters<typeof satori>[0], {
    width: SHOP_CARD_WIDTH,
    height: SHOP_CARD_HEIGHT,
    fonts: cardFonts(),
  });
  const png = new Resvg(svg, { fitTo: { mode: "width", value: SHOP_CARD_WIDTH } }).render().asPng();
  return new Uint8Array(png);
}
