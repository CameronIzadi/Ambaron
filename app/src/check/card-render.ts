// Draws the free check's card as a PNG on the server (docs/check.md, "The card"): satori lays the
// card out as SVG with the site's own fonts, read from the static @fontsource packages on disk
// (no font is fetched), and resvg turns the SVG into a PNG. Nothing is fetched and nothing is
// written: the bytes are handed to the page's answer or to the texting provider's upload
// (`src/channels/pictures.ts`) and dropped.
//
// The look is built against Hugging Face's server-drawn social cards (the step's examination,
// part D): few elements, all large (nothing under 40 px at 1200 wide; Hugging Face's smallest is
// about 38), white on a saturated ground of soft colour fields with no edge, a lit band behind the
// one large thing, and the mark large at a fixed place at the foot. The kinds differ by their
// ground's colour, as a Space's card takes its own colour pair, and keep one grid. The ground's
// colours are the site's Dawn; `site/css/check-share.css` carries the same fields into the share
// page, so the page and its link preview are one picture.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Resvg } from "@resvg/resvg-js";
import satori from "satori";
import type { CardData } from "./card.js";
import type { CheckKind } from "./types.js";

/** The share card's size: the size link previews draw. */
export const CARD_WIDTH = 1200;
export const CARD_HEIGHT = 630;

type Weight = 400 | 500 | 600;
interface FontFile {
  name: string;
  data: Buffer;
  weight: Weight;
  style: "normal";
}

let fonts: FontFile[] | undefined;

/** The fonts, read once from the packages' static WOFF files (satori takes no WOFF2). */
function cardFonts(): FontFile[] {
  if (!fonts) {
    const require = createRequire(import.meta.url);
    const file = (family: string, weight: Weight) =>
      readFileSync(
        require.resolve(`@fontsource/${family}/files/${family}-latin-${weight}-normal.woff`),
      );
    fonts = [
      { name: "Inter", data: file("inter", 400), weight: 400, style: "normal" },
      { name: "Inter", data: file("inter", 500), weight: 500, style: "normal" },
      { name: "Inter", data: file("inter", 600), weight: 600, style: "normal" },
      { name: "Newsreader", data: file("newsreader", 500), weight: 500, style: "normal" },
    ];
  }
  return fonts;
}

/** A satori element: the shape of a React element, built by hand. */
interface Node {
  type: string;
  props: { style?: Record<string, string | number>; children?: Node | Node[] | string };
}
const el = (
  type: string,
  style: Record<string, string | number>,
  children?: Node | Node[] | string,
): Node => ({ type, props: { style, children } });

/** The left margin of every word and the mark: Hugging Face's mark stands 64 in on a 1200 card. */
const MARGIN = 64;
const WHITE = "#ffffff";
const WHITE_2 = "rgba(255, 255, 255, 0.84)";
/** The count of checks when it is not zero: a light chip with the site's problem colour in it. */
const CHECK_CHIP = "#fff3ec";
const CHECK_INK = "#9a3412";

/**
 * Each kind's ground: a deep base and soft fields of colour with no edge, as Hugging Face's model
 * cards are (a dark field along the top, a lit middle, a warm field at the lower left, near black
 * at the lower right). A dealer quote stands in a sunrise; a repair estimate in the blue hour
 * before it, as saturated as the sunrise. `check-share.css` draws the same fields.
 */
export const CARD_GROUNDS: Record<CheckKind, { base: string; fields: string[] }> = {
  car_quote: {
    base: "linear-gradient(160deg, #22306b 0%, #4a3f8f 46%, #2a2048 100%)",
    fields: [
      "radial-gradient(80% 100% at 4% 106%, #ff9256 0%, rgba(255, 146, 86, 0.7) 40%, rgba(255, 146, 86, 0) 76%)",
      "radial-gradient(55% 70% at 46% 72%, rgba(236, 120, 150, 0.85) 0%, rgba(236, 120, 150, 0) 70%)",
      "radial-gradient(60% 80% at 104% 108%, #0b0b1c 0%, rgba(11, 11, 28, 0) 70%)",
      "radial-gradient(70% 60% at 30% -10%, rgba(17, 32, 74, 0.9) 0%, rgba(17, 32, 74, 0) 70%)",
    ],
  },
  repair: {
    base: "linear-gradient(160deg, #102a80 0%, #1f56d8 46%, #0e1f5e 100%)",
    fields: [
      "radial-gradient(80% 100% at 4% 106%, #34c4ff 0%, rgba(52, 196, 255, 0.7) 40%, rgba(52, 196, 255, 0) 76%)",
      "radial-gradient(55% 70% at 46% 72%, rgba(132, 108, 255, 0.85) 0%, rgba(132, 108, 255, 0) 70%)",
      "radial-gradient(60% 80% at 104% 108%, #060a26 0%, rgba(6, 10, 38, 0) 70%)",
      "radial-gradient(70% 60% at 30% -10%, rgba(9, 24, 84, 0.9) 0%, rgba(9, 24, 84, 0) 70%)",
    ],
  },
};

/** One full-size layer behind the card's words. */
const layer = (backgroundImage: string): Node =>
  el("div", {
    position: "absolute",
    top: 0,
    left: 0,
    width: CARD_WIDTH,
    height: CARD_HEIGHT,
    backgroundImage,
  });

/** A count as a chip, after the chips on Hugging Face's Space cards: 40 px words, 68 tall. */
function chip(text: string, problem: boolean): Node {
  return el(
    "div",
    {
      display: "flex",
      alignItems: "center",
      height: 68,
      padding: "0 26px",
      borderRadius: 14,
      fontSize: 40,
      fontWeight: problem ? 600 : 500,
      color: problem ? CHECK_INK : WHITE,
      backgroundColor: problem ? CHECK_CHIP : "rgba(255, 255, 255, 0.14)",
      border: problem ? `2px solid ${CHECK_CHIP}` : "2px solid rgba(255, 255, 255, 0.3)",
    },
    text,
  );
}

function layout(card: CardData): Node {
  const ground = CARD_GROUNDS[card.kind];
  const biggest = card.lines[0]?.severity === "check" ? card.lines[0].text : null;
  const chips = [chip(card.checks, card.checkCount > 0)];
  if (card.notes) {
    chips.push(chip(card.notes, false));
  }
  return el(
    "div",
    {
      position: "relative",
      width: CARD_WIDTH,
      height: CARD_HEIGHT,
      display: "flex",
      flexDirection: "column",
      fontFamily: "Inter",
      color: WHITE,
      backgroundImage: ground.base,
    },
    [
      ...ground.fields.map(layer),
      // The lit band behind the kind and the total: white laid over the ground, as Hugging Face's
      // band behind the owner and the name lifts its ground about 7%.
      el(
        "div",
        {
          position: "absolute",
          top: 40,
          left: 0,
          width: CARD_WIDTH,
          height: 240,
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          padding: `0 ${MARGIN}px`,
          backgroundColor: "rgba(255, 255, 255, 0.08)",
        },
        [
          el("div", { display: "flex", fontSize: 42, fontWeight: 500, color: WHITE_2 }, card.title),
          el(
            "div",
            {
              display: "flex",
              fontFamily: "Newsreader",
              fontSize: card.total ? 132 : 84,
              fontWeight: 500,
              lineHeight: 1,
              letterSpacing: card.total ? -2 : -1,
              marginTop: card.total ? 14 : 20,
            },
            card.total ?? card.totalLabel,
          ),
        ],
      ),
      el(
        "div",
        {
          position: "absolute",
          top: 312,
          left: MARGIN,
          width: CARD_WIDTH - 2 * MARGIN,
          display: "flex",
          flexDirection: "column",
        },
        [
          el("div", { display: "flex", gap: 16 }, chips),
          ...(biggest
            ? [
                el(
                  "div",
                  {
                    display: "flex",
                    marginTop: 22,
                    fontSize: 40,
                    fontWeight: 400,
                    lineHeight: 1.2,
                    color: WHITE_2,
                  },
                  biggest,
                ),
              ]
            : []),
        ],
      ),
      // The mark, large, at the foot on the left, where Hugging Face's stands (64, 524).
      el(
        "div",
        {
          position: "absolute",
          left: MARGIN,
          bottom: 48,
          display: "flex",
          fontFamily: "Newsreader",
          fontSize: 60,
          fontWeight: 500,
          lineHeight: 1,
          letterSpacing: -1,
        },
        card.mark,
      ),
    ],
  );
}

/** The card as PNG bytes. */
export async function renderCard(card: CardData): Promise<Uint8Array> {
  // satori's types name React's element; the hand-built element has the same shape.
  const svg = await satori(layout(card) as unknown as Parameters<typeof satori>[0], {
    width: CARD_WIDTH,
    height: CARD_HEIGHT,
    fonts: cardFonts(),
  });
  const png = new Resvg(svg, { fitTo: { mode: "width", value: CARD_WIDTH } }).render().asPng();
  return new Uint8Array(png);
}
