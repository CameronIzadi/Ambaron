// The pricing page: the plans, the Buying Pass, the table and the questions, with the closing's
// email field at the end. It holds nothing of anyone's and is built once, when the server starts.

import { sitePage } from "./layout.js";
import { fillPart } from "./parts.js";

/** The whole page. Throws for a part, a picture or a stylesheet the site does not have. */
export function pricingPage(): string {
  return sitePage({
    title: "Pricing | Ambaron",
    kind: "public",
    current: "pricing",
    closing: true,
    body: fillPart("pricing/10-pricing.html", { page: "pricing", closing: true, signedIn: false }),
    styles: ["css/pricing.css"],
  });
}
