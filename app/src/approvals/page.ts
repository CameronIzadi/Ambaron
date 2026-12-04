import { noticePage } from "../account/pages.js";
import type { ActionKind } from "../db/schema.js";
import { OUTREACH_APPROVAL_RESULT, OUTREACH_APPROVE_BUTTON } from "../dealers/outreach-wording.js";
import { escapeHtml } from "../site/html.js";
import { sitePage } from "../site/layout.js";
import type { ApprovalView } from "./service.js";

// The pages behind an approval link (rule 2). Each is a private page of the site: no script, the
// site's own stylesheets and nothing from anywhere else, and one form that posts to the address the
// page was opened at. A page with something to read and a button is the document below
// (site/css/approve.css); a page of one sentence (a link used, expired or unknown, and the answer
// to the tap) is the site's notice card.

function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/** The document: a heading, what is to be approved, and the one button. `inner` is written as given. */
function documentPage(title: string, inner: string): string {
  return sitePage({
    title: `${escapeHtml(title)} | Ambaron`,
    kind: "private",
    styles: ["css/approve.css"],
    body: `<section class="kt-approve">
<div class="kt-approve__in">
${inner}
</div>
</section>`,
  });
}

/** One sentence in the notice card, under its heading. */
function notice(heading: string, words: string): string {
  return noticePage(
    `${escapeHtml(heading)} | Ambaron`,
    escapeHtml(heading),
    `<p class="kt-signin__lead">${escapeHtml(words)}</p>`,
  );
}

/**
 * The summary's lines as the page sets them: a line that ends with a colon is set as the head of
 * the lines that follow it, and the others as rows of one list. Only how a line is drawn rests on
 * this, never what it says: every word is still the stored approval's, in its order.
 */
function linesAsGroups(lines: readonly string[]): string {
  const parts: string[] = [];
  let rows: string[] = [];
  const closeRows = () => {
    if (rows.length > 0) {
      parts.push(`<ul class="kt-approve__rows">${rows.join("")}</ul>`);
      rows = [];
    }
  };
  for (const line of lines) {
    if (line.endsWith(":")) {
      closeRows();
      parts.push(`<p class="kt-approve__head">${escapeHtml(line)}</p>`);
    } else {
      rows.push(`<li>${escapeHtml(line)}</li>`);
    }
  }
  closeRows();
  return parts.join("\n");
}

const SUBJECT = "Subject: ";

/**
 * The email as a letter on the page: its subject in the bar and its text under it, with its line
 * breaks. The stored text opens with "Subject: ", the subject, and an empty line
 * (approvalSummary); a text that does not is shown whole, as it is.
 */
function emailCard(preformatted: string): string {
  const cut = preformatted.indexOf("\n\n");
  if (!preformatted.startsWith(SUBJECT) || cut < 0) {
    return `<div class="kt-approve__mail"><pre class="kt-approve__text">${escapeHtml(preformatted)}</pre></div>`;
  }
  const subject = preformatted.slice(SUBJECT.length, cut);
  const text = preformatted.slice(cut + 2);
  return `<div class="kt-approve__mail">
<p class="kt-approve__bar"><span class="kt-approve__label">Subject</span> <span class="kt-approve__subject">${escapeHtml(subject)}</span></p>
<pre class="kt-approve__text">${escapeHtml(text)}</pre>
</div>`;
}

/**
 * The page of a plan of first emails to dealers (docs/pass.md, "The plan and the one approval"):
 * its title, every dealer by name with its car by group, the first email word for word with its
 * line breaks, what happens after the tap, and the one button. Every word is the stored
 * approval's, which code wrote from the stored action (approvalSummary in
 * src/dealers/outreach-wording.ts).
 */
function renderOutreachPage(view: ApprovalView): string {
  const { summary } = view;
  if (view.state !== "pending") {
    const words =
      view.state === "used"
        ? OUTREACH_APPROVAL_RESULT.used
        : view.state === "expired"
          ? OUTREACH_APPROVAL_RESULT.expired
          : OUTREACH_APPROVAL_RESULT.noLongerValid;
    return notice(summary.title, words);
  }
  const after = (summary.linesAfter ?? []).map((line) => `<p>${escapeHtml(line)}</p>`).join("");
  return documentPage(
    summary.title,
    `<h1 class="kt-approve__h1">${escapeHtml(summary.title)}</h1>
${linesAsGroups(summary.lines)}
${summary.preformatted ? emailCard(summary.preformatted) : ""}
<div class="kt-approve__after">${after}</div>
<form class="kt-approve__act" method="post"><button class="btn btn--lg btn--block" type="submit">${escapeHtml(OUTREACH_APPROVE_BUTTON)}</button></form>`,
  );
}

/** The approval page. Every word on it comes from the stored approval, placed here by code. */
export function renderApprovalPage(view: ApprovalView): string {
  if (view.kind === "outreach.start") {
    return renderOutreachPage(view);
  }
  const lines = view.summary.lines.map((line) => `<li>${escapeHtml(line)}</li>`).join("");
  const amount =
    view.summary.amountCents === undefined
      ? ""
      : `<p class="kt-approve__amount">${dollars(view.summary.amountCents)}</p>`;
  const details = `<h1 class="kt-approve__h1">${escapeHtml(view.summary.title)}</h1>
${amount}
<ul class="kt-approve__rows">${lines}</ul>`;
  if (view.state === "used") {
    return documentPage(
      "Already approved",
      `${details}
<p class="kt-approve__state">This was already approved. Nothing more to do.</p>`,
    );
  }
  if (view.state === "expired" || view.state === "no_longer_valid") {
    return documentPage(
      "Link expired",
      `${details}
<p class="kt-approve__state">This link has expired. Text Ambaron and it will send a new one.</p>`,
    );
  }
  return documentPage(
    "Approve",
    `${details}
<form class="kt-approve__act" method="post"><button class="btn btn--lg btn--block" type="submit">Approve</button></form>
<p class="kt-approve__small">The link works once. Anyone who has it can approve, so do not forward it.</p>`,
  );
}

export type ResultOutcome =
  | "approved"
  | "not_found"
  | "used"
  | "expired"
  | "no_longer_waiting"
  | "changed";

/**
 * The page after a tap, in the words of the kind of action the link was for: a plan of first
 * emails has its own (OUTREACH_APPROVAL_RESULT), and a payment the ones it always had. A link that
 * matched nothing has no kind.
 */
export function renderResultPage(outcome: ResultOutcome, kind?: ActionKind | undefined): string {
  if (kind === "outreach.start" && outcome !== "not_found") {
    const words =
      outcome === "approved"
        ? OUTREACH_APPROVAL_RESULT.approved
        : outcome === "used"
          ? OUTREACH_APPROVAL_RESULT.used
          : outcome === "expired"
            ? OUTREACH_APPROVAL_RESULT.expired
            : OUTREACH_APPROVAL_RESULT.noLongerValid;
    return notice(
      outcome === "approved" ? "Approved" : "Approve the first emails to dealers",
      words,
    );
  }
  const text: Record<ResultOutcome, [string, string]> = {
    approved: ["Approved", "Done. Ambaron will take it from here and text you what happens."],
    not_found: ["Link not found", "This link is not valid. Text Ambaron for a new one."],
    used: ["Already approved", "This was already approved. Nothing more to do."],
    expired: ["Link expired", "This link has expired. Text Ambaron and it will send a new one."],
    no_longer_waiting: ["No longer needed", "This request is no longer waiting for approval."],
    changed: [
      "Something changed",
      "The details changed since this link was sent, so nothing was approved. Text Ambaron to ask again.",
    ],
  };
  const [title, message] = text[outcome];
  return notice(title, message);
}
