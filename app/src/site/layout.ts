// The whole document of a page of the website: the head, the nav, the page's own body inside
// <main>, the closing with the email field when the page has one, and the footer. Every page of
// the site is built through here, public or private, so each loads the same stylesheets and
// fonts and the same nav, only a public page loads the one script, and only the card page loads
// the two scripts it names (Stripe's and card.js).

import { assetPath } from "./assets.js";
import { fillPart, type PartContext, type SitePageName } from "./parts.js";
import { type PageKind, STRIPE_JS } from "./policy.js";

/** The stylesheets every page loads, first, in this order. The fonts come first of all. */
const SHARED_STYLES = ["css/fonts.css", "css/base.css", "css/nav.css", "css/foot.css"] as const;

/** The page the nav marks as the one being read. */
export type CurrentPage = Extract<
  SitePageName,
  "home" | "pricing" | "signin" | "account" | "calculator" | "terms" | "privacy"
>;

export interface SitePageOptions {
  /** The document's title. Written as given: the caller escapes any value in it with escapeHtml. */
  title: string;
  /**
   * Public pages may load the site's script and are indexed; private ones are neither. A card page
   * is private but for the scripts it names itself.
   */
  kind: PageKind;
  /**
   * A card page's scripts, in order, each written as one deferred `<script src>` at the end of the
   * body: an address the card class's header allows (Stripe.js) or a path inside site/
   * ("js/card.js"). Any other kind of page that names one throws when it is built.
   */
  scripts?: readonly string[] | undefined;
  /** Which page this is, for the nav's mark and the page's own anchors. */
  current?: CurrentPage | undefined;
  /** Whether a buyer is signed in: the nav then shows Account in place of Log in and Get started. */
  signedIn?: boolean | undefined;
  /** What goes inside <main>. Written as given: the caller escapes every value in it. */
  body: string;
  /** Whether the page ends with the closing: the repeated headline with the email field. */
  closing?: boolean | undefined;
  /** The page's own stylesheets, as paths inside site/ ("css/pricing.css"), after the shared ones. */
  styles?: readonly string[] | undefined;
  /** False for a page that is not for buyers (a dealer's invite): the nav shows the brand alone. */
  navLinks?: boolean | undefined;
  /**
   * True for a page that shows made-up listings, quotes or deal sheets (the home page's thread, the
   * drawn phone on the sign-in pages): only then does the footer say they are examples.
   */
  examples?: boolean | undefined;
}

/** The nav with the brand alone, for a page whose reader is not a buyer. */
const BRAND_NAV = `<header class="kt-nav" id="nav" data-look="dawn">
  <div class="wrap">
    <div class="kt-nav__in">
      <a class="kt-nav__brand" href="/" aria-label="Ambaron home">Ambaron</a>
    </div>
  </div>
</header>`;

function stylesheet(file: string): string {
  return `<link rel="stylesheet" href="${assetPath(file)}">`;
}

/** The whole document. Throws for a stylesheet or a part the site does not have. */
export function sitePage(options: SitePageOptions): string {
  const own = options.scripts ?? [];
  if (own.length > 0 && options.kind !== "card") {
    throw new Error("site: only a card page names scripts of its own");
  }
  const context: PartContext = {
    page: options.current,
    closing: options.closing === true,
    signedIn: options.signedIn === true,
    examples: options.examples === true,
  };
  const styles = [
    ...SHARED_STYLES,
    ...(context.closing ? ["css/close.css"] : []),
    ...(options.styles ?? []),
  ];
  const head = [
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    ...(options.kind !== "public" ? ['<meta name="robots" content="noindex">'] : []),
    `<title>${options.title}</title>`,
    ...styles.map(stylesheet),
    // The one script, only on a public page. Deferred: it runs once the page is read, and every
    // part of the page works without it.
    ...(options.kind === "public"
      ? [`<script src="${assetPath("js/site.js")}" defer></script>`]
      : []),
  ];
  // A card page's own scripts, at the end of the page and deferred, so they run in this order once
  // the page is read. Stripe's is named by its whole address; ours by its file, which gets the
  // site's hashed address.
  const scripts = own.map(
    (file) => `<script src="${file === STRIPE_JS ? STRIPE_JS : assetPath(file)}" defer></script>\n`,
  );
  return `<!doctype html>
<html lang="en">
<head>
${head.join("\n")}
</head>
<body>
${options.navLinks === false ? BRAND_NAV : fillPart("shared/nav.html", context)}
<main>
${options.body}
${context.closing ? fillPart("shared/close.html", context) : ""}
</main>
${fillPart("shared/foot.html", context)}
${scripts.join("")}</body>
</html>
`;
}
