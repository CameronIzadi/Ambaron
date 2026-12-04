// The two pages for a request that reached no page (site/css/lost.css): an address that is not a
// page of the site, and a failure of ours while answering one. Both are fixed words, hold nothing
// of the request (never its address, a value from it or the error's own words), and are private
// pages: no script, never kept, not indexed.

import { sitePage } from "./layout.js";

function lostPage(title: string, heading: string, lead: string): string {
  return sitePage({
    title: `${title} | Ambaron`,
    kind: "private",
    styles: ["css/lost.css"],
    body: `<section class="kt-lost">
<div class="kt-lost__stage">
<span class="kt-lost__sky" aria-hidden="true"></span>
<h1 class="kt-lost__h1">${heading}</h1>
<p class="kt-lost__lead">${lead}</p>
<p class="kt-lost__act"><a class="btn" href="/">Go to the home page</a></p>
</div>
</section>`,
  });
}

/** For an address that is not a page: answered with 404. */
export function notFoundPage(): string {
  return lostPage(
    "Page not found",
    "This page does not exist.",
    "Check the address, or start again from the home page.",
  );
}

/** For a failure of ours while answering a page: answered with 500. */
export function failedPage(): string {
  return lostPage(
    "Something went wrong",
    "Something went wrong.",
    "That was on Ambaron's side, and nothing you did caused it. Please try again in a moment.",
  );
}
