// The frame every page of the account stands in (site/css/account.css): a quiet side panel at the
// left with the list of the account's views at its head and who is signed in at its foot, and the
// open view in one column beside it. Each item of the list is a link to a page of its own, and the
// open one is marked. The list stays where it is on every page and while the column scrolls.
// Under 960px the panel is a slim band with who is signed in, and the list is a bar of four tabs
// that floats at the foot of the window.
//
// The frame is after the two-panel page of Stripe's customer portal, read from its public demo on
// 2026-12-03: a grey panel with a list of three views (Overview, Wallet, History), each a link to
// a page of its own with a mark and a word, the open one on a grey rounded ground; a page under a
// view (its "Add payment method") keeps the frame, marks no item and has a small Back over its
// heading; on a phone the list is a floating bar of three tabs at the foot of the window, the
// open one on a darker ground. The identity at the foot of the panel, a round initial with two
// lines beside it, is Stripe's too.
//
// Markup only, with no script and no style attribute, so a private page and the card page can both
// use it. Every value written into it is escaped by the caller, but the identity's two values,
// which identityOf escapes itself.

import { escapeHtml } from "../site/html.js";

/** The account's views, in the list's order. */
export type AccountViewId = "plan" | "cars" | "details" | "privacy";

/** One view of the account: a page of its own under /account. */
export interface AccountViewLink {
  id: AccountViewId;
  href: string;
  words: string;
  /** The view's mark in the list, markup only. */
  mark: string;
}

const MARK = (inside: string): string =>
  `<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inside}</svg>`;

/**
 * The views. /account is the first, because texts and emails link to it and the plan's routes send
 * the buyer back to it. Vehicles (id "cars") lists the cars the household keeps (docs/vehicles.md);
 * a person reads "vehicles" for the collection and its count (Cameron, 2026-12-07). No view lists
 * the buyer's searches or the cars shown for them: those belong to the page where the agent is used
 * on the web.
 */
export const ACCOUNT_VIEWS: readonly AccountViewLink[] = [
  {
    id: "plan",
    href: "/account",
    words: "Plan",
    mark: MARK(
      '<rect x="2.6" y="4.4" width="14.8" height="11.2" rx="2.4"/><path d="M2.6 8.2h14.8"/>',
    ),
  },
  {
    id: "cars",
    href: "/account/vehicles",
    words: "Vehicles",
    mark: MARK(
      '<path d="M4 10.4 5.5 6.2c.3-.8 1-1.3 1.8-1.3h5.4c.8 0 1.5.5 1.8 1.3l1.5 4.2"/><rect x="2.8" y="10.2" width="14.4" height="4.6" rx="1.6"/><path d="M5.2 14.8v1.4M14.8 14.8v1.4M6 12.5h.01M14 12.5h.01"/>',
    ),
  },
  {
    id: "details",
    href: "/account/details",
    words: "Account",
    mark: MARK(
      '<circle cx="10" cy="10" r="7.4"/><circle cx="10" cy="8.2" r="2.5"/><path d="M5.3 15.6c1-2 2.7-3 4.7-3s3.7 1 4.7 3"/>',
    ),
  },
  {
    id: "privacy",
    href: "/account/privacy",
    words: "Privacy",
    mark: MARK(
      '<path d="M10 2.6 16 5v4.6c0 3.6-2.4 6.5-6 7.8-3.6-1.3-6-4.2-6-7.8V5l6-2.4z"/><path d="m7.4 10 1.9 1.9 3.4-3.6"/>',
    ),
  },
];

/** Where a view lives. */
export function viewPath(id: AccountViewId): string {
  const view = ACCOUNT_VIEWS.find((one) => one.id === id);
  if (view === undefined) {
    throw new Error(`the account has no view ${String(id)}`);
  }
  return view.href;
}

/** The mark drawn for a buyer with no email on file: a plain figure, markup only. */
const PERSON_MARK =
  '<svg width="22" height="22" viewBox="0 0 22 22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="7.6" r="3.6"/><path d="M4 18.6c1.2-3.2 3.8-4.8 7-4.8s5.8 1.6 7 4.8"/></svg>';

/**
 * Who is signed in, at the foot of the panel: a round initial, then one or two lines. Both lines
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

/**
 * An address, escaped, with a place to break before its last "@": in the panel's narrow column a
 * long address then breaks there and not in the middle of a word.
 */
function breakableEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) {
    return escapeHtml(email);
  }
  return `${escapeHtml(email.slice(0, at))}<wbr>${escapeHtml(email.slice(at))}`;
}

/**
 * Who is signed in, for the foot of the panel: the sign-up address with the masked number under
 * it, or the number alone. The initial is the address's first letter or digit.
 */
export function identityOf(who: {
  email: string | undefined;
  maskedPhone: string | undefined;
}): string {
  const phone = escapeHtml(who.maskedPhone ?? "(no number on file)");
  if (who.email === undefined) {
    return railIdentity({ initial: undefined, first: phone });
  }
  const initial = /[a-z0-9]/i.exec(who.email)?.[0]?.toUpperCase();
  return railIdentity({
    initial: initial === undefined ? undefined : escapeHtml(initial),
    first: `<span class="kt-account__email">${breakableEmail(who.email)}</span>`,
    // An account opened on the website alone has no phone: its address is the whole identity.
    ...(who.maskedPhone === undefined
      ? {}
      : { second: `<span class="kt-account__mono">${phone}</span>` }),
  });
}

/** The arrow of a way back, markup only. */
const BACK_ARROW =
  '<svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 9H3.5"/><path d="M8 4.2 3.2 9 8 13.8"/></svg>';

/**
 * The one way back from a page under a view (the card page under Plan, the page before the button
 * under Account): over the page's heading, to the view it was opened from. One word, as Stripe's.
 */
export function backTo(view: AccountViewId): string {
  return `<a class="kt-account__back" href="${viewPath(view)}">${BACK_ARROW}Back</a>`;
}

/**
 * The frame. `head` is who is signed in, at the panel's foot (the identity, or nothing on a page
 * that shows nothing of the buyer's: the list is first, so it stands where it does on every other
 * page), `current` the view that is open (left out on a page under a
 * view, which marks none, as Stripe's does), and `main` the column's content, which begins with
 * the page's own h1 carrying `titleId`.
 */
export function accountFrame(input: {
  titleId: string;
  head: string;
  current?: AccountViewId | undefined;
  main: string;
}): string {
  const links = ACCOUNT_VIEWS.map(
    (view) =>
      `<a href="${view.href}"${view.id === input.current ? ' aria-current="page"' : ""}>${view.mark}<span>${view.words}</span></a>`,
  ).join("\n");
  return `<section class="kt-account" aria-labelledby="${input.titleId}">
<div class="kt-account__frame">
<aside class="kt-account__rail${input.head === "" ? " kt-account__rail--bare" : ""}">
<div class="kt-account__railin">
<nav class="kt-account__nav" aria-label="Your account">
${links}
</nav>
${input.head}
</div>
</aside>
<div class="kt-account__main">
${input.main}
</div>
</div>
</section>`;
}
