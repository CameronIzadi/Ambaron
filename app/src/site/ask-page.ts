// A form beside what it is for (site/css/ask.css): the statement at the left, and at the right a
// panel on a painted dawn that holds one white card with the form in it. On a narrow screen the
// statement comes first and the panel follows it. A private page: it answers a link or a form, so
// it has no script and is never kept.

import { sitePage } from "./layout.js";

/** Which cut of the painted dawn the panel stands on (site/img/dawn-*). */
export type AskGround = "asked" | "step";

export interface AskPageOptions {
  /** The document's title. Written as given: the caller escapes any value in it. */
  title: string;
  /** What the form is for: a heading (`kt-ask__h1`) and what follows it. Written as given. */
  statement: string;
  /** What the card holds: the form, and at most one small line under it. Written as given. */
  card: string;
  ground: AskGround;
  /** False for a page whose reader is not a buyer (a dealer's invite): the nav is the brand alone. */
  navLinks?: boolean;
  /** For a page answered behind a session: its nav shows Account. */
  signedIn?: boolean;
}

export function askPage(options: AskPageOptions): string {
  return sitePage({
    title: options.title,
    kind: "private",
    ...(options.navLinks === false ? { navLinks: false } : {}),
    ...(options.signedIn ? { current: "account" as const, signedIn: true } : {}),
    styles: ["css/ask.css"],
    body: `<section class="kt-ask">
<div class="kt-ask__in">
<div class="kt-ask__say">
${options.statement}
</div>
<div class="kt-ask__panel kt-ask__panel--${options.ground}">
<span class="kt-ask__sky" aria-hidden="true"></span>
<div class="kt-ask__card">
${options.card}
</div>
</div>
</div>
</section>`,
  });
}
