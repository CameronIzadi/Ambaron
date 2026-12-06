// Draws the free check's card as a PNG on the server (docs/check.md, "The card"): satori lays the
// card out as SVG with the site's own fonts, read from the static @fontsource packages on disk
// (no font is fetched), and resvg turns the SVG into a PNG. Nothing is fetched and nothing is
// written: the bytes are handed to the page's answer or to the texting provider's upload
// (`src/channels/pictures.ts`) and dropped. The look is the build's first, and waits for the
// examination and the mocks shown to Cameron before it is designed (the step's stop 2).

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Resvg } from "@resvg/resvg-js";
import satori from "satori";
import type { CardData } from "./card.js";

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

const PAD_X = 72;
const PAD_Y = 64;
const INK = "#1d1b2a";
const MUTED = "#5d5a6e";
const CHECK = "#b4411f";
const NOTE = "#3b5b8c";

function layout(card: CardData): Node {
  const row = (severity: "check" | "note", text: string): Node =>
    el("div", { display: "flex", alignItems: "flex-start", gap: 18, marginTop: 18 }, [
      el("div", {
        width: 14,
        height: 14,
        borderRadius: 7,
        marginTop: 11,
        flexShrink: 0,
        backgroundColor: severity === "check" ? CHECK : NOTE,
      }),
      el("div", { display: "flex", fontSize: 30, lineHeight: 1.3, color: INK }, text),
    ]);
  return el(
    "div",
    {
      // satori draws a box at its size plus its padding, so the size given is what is inside.
      width: CARD_WIDTH - 2 * PAD_X,
      height: CARD_HEIGHT - 2 * PAD_Y,
      display: "flex",
      flexDirection: "column",
      justifyContent: "space-between",
      padding: `${PAD_Y}px ${PAD_X}px`,
      fontFamily: "Inter",
      backgroundImage: "linear-gradient(160deg, #fdf4ea 0%, #f7e3d3 55%, #eed6dc 100%)",
    },
    [
      el("div", { display: "flex", justifyContent: "space-between", alignItems: "flex-end" }, [
        el("div", { display: "flex", flexDirection: "column" }, [
          el("div", { display: "flex", fontSize: 28, fontWeight: 500, color: MUTED }, card.title),
          el(
            "div",
            {
              display: "flex",
              fontFamily: "Newsreader",
              fontSize: 76,
              fontWeight: 500,
              color: INK,
              marginTop: 8,
            },
            card.total ?? card.totalLabel,
          ),
          el(
            "div",
            { display: "flex", fontSize: 24, color: MUTED, marginTop: 4 },
            card.total ? card.totalLabel : "",
          ),
        ]),
        el("div", { display: "flex", flexDirection: "column", alignItems: "flex-end" }, [
          el("div", { display: "flex", fontSize: 32, fontWeight: 600, color: CHECK }, card.checks),
          el(
            "div",
            { display: "flex", fontSize: 26, fontWeight: 500, color: NOTE, marginTop: 6 },
            card.notes ?? "",
          ),
        ]),
      ]),
      el(
        "div",
        { display: "flex", flexDirection: "column" },
        card.lines.map((line) => row(line.severity, line.text)),
      ),
      el("div", { display: "flex", fontSize: 24, fontWeight: 600, color: MUTED }, card.footer),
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
