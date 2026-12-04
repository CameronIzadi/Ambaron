// The frame every page of the account stands in (site/css/account.css): a quiet side panel at the
// left with who is signed in and the page's own sections, and the page's content in one column
// beside it. Under 960px the panel is a band over the column.
//
// The frame is after the two-panel page of Stripe's customer portal, read from its public demo on
// 2026-12-03 (a grey panel of about 28% of a 1440 window with the identity in it, a white column
// with the heading at its top and titled sections under it). The identity at the head of the
// panel, a round initial with two lines beside it, is after the head of Notion's settings list,
// seen only in the picture on Notion's help page.
//
// Markup only, with no script and no style attribute, so a private page and the card page can both
// use it. Every value written into it is escaped by the caller.

/** One link of the panel's list: a section of the account page. */
export interface RailLink {
  /** Where it goes: a fragment on the account page itself, a path and fragment elsewhere. */
  href: string;
  words: string;
}

/** The account page's sections, as the panel lists them, for a page at `base`. */
export function railLinks(base: "" | "/account", withData: boolean): RailLink[] {
  const links: RailLink[] = [
    { href: `${base}#plan`, words: "Plan" },
    { href: `${base}#searches`, words: "Searches" },
    { href: `${base}#privacy`, words: "Privacy" },
    { href: `${base}#account`, words: "Account" },
  ];
  return withData ? [...links, { href: `${base}#delete`, words: "Your data" }] : links;
}

/** The mark drawn for a buyer with no email on file: a plain figure, markup only. */
const PERSON_MARK =
  '<svg width="22" height="22" viewBox="0 0 22 22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="7.6" r="3.6"/><path d="M4 18.6c1.2-3.2 3.8-4.8 7-4.8s5.8 1.6 7 4.8"/></svg>';

/**
 * Who is signed in, at the head of the panel: a round initial, then one or two lines. Both lines
 * are data and must come escaped. `initial` is one character, escaped, or undefined for the mark.
 */
export function railIdentity(input: {
  initial: string | undefined;
  first: string;
  second?: string | undefined;
}): string {
  return `<div class="kt-account__me">
<span class="kt-account__avatar" aria-hidden="true">${input.initial ?? PERSON_MARK}</span>
<div class="kt-account__meid">
<p class="kt-account__mename">${input.first}</p>
${input.second === undefined ? "" : `<p class="kt-account__mesub">${input.second}</p>`}
</div>
</div>`;
}

/** The arrow of a way back, markup only. */
const BACK_ARROW =
  '<svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 9H3.5"/><path d="M8 4.2 3.2 9 8 13.8"/></svg>';

/** The one way back to the account page from a page under it: over the page's heading. */
export const BACK_TO_ACCOUNT = `<a class="kt-account__back" href="/account">${BACK_ARROW}Back to your account</a>`;

/**
 * The frame. `head` is what stands at the head of the panel (the identity, or nothing on a page
 * that shows nothing of the buyer's), `links` its list, and `main` the column's content, which
 * begins with the page's own h1 carrying `titleId`.
 */
export function accountFrame(input: {
  titleId: string;
  head: string;
  links: readonly RailLink[];
  main: string;
}): string {
  return `<section class="kt-account" aria-labelledby="${input.titleId}">
<div class="kt-account__frame">
<aside class="kt-account__rail">
<div class="kt-account__railin">
${input.head}
<nav class="kt-account__nav" aria-label="Your account">
${input.links.map((link) => `<a href="${link.href}">${link.words}</a>`).join("\n")}
</nav>
</div>
</aside>
<div class="kt-account__main">
${input.main}
</div>
</div>
</section>`;
}
