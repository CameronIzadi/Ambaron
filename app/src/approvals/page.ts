import type { ActionKind } from "../db/schema.js";
import { OUTREACH_APPROVAL_RESULT, OUTREACH_APPROVE_BUTTON } from "../dealers/outreach-wording.js";
import type { ApprovalView } from "./service.js";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

// No script on any of these pages: a form that posts is the only thing that acts.
function shell(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
  body { margin: 0; background: #faf9f5; color: #141413; font: 17px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 26rem; margin: 0 auto; padding: 2.5rem 1.25rem; }
  h1 { font-size: 1.4rem; line-height: 1.2; margin: 0 0 1rem; }
  p, li { color: #4c4b45; }
  ul { padding-left: 1.1rem; }
  ul.plain { list-style: none; padding-left: 0; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; font: 15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; background: #fff; border: 1px solid #e6e4dc; border-radius: 10px; padding: 0.9rem 1rem; color: #141413; }
  .amount { font-size: 1.6rem; font-weight: 600; color: #141413; margin: 0 0 1rem; }
  button { width: 100%; padding: 0.9rem 1rem; border: 0; border-radius: 10px; background: #c15f3c; color: #fff; font: inherit; font-weight: 600; }
  .small { font-size: 0.85rem; color: #6b6a64; }
</style>
</head>
<body><main>${body}</main></body>
</html>`;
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
  const title = escapeHtml(summary.title);
  if (view.state !== "pending") {
    const words =
      view.state === "used"
        ? OUTREACH_APPROVAL_RESULT.used
        : view.state === "expired"
          ? OUTREACH_APPROVAL_RESULT.expired
          : OUTREACH_APPROVAL_RESULT.noLongerValid;
    return shell(summary.title, `<h1>${title}</h1><p>${escapeHtml(words)}</p>`);
  }
  const lines = summary.lines.map((line) => `<li>${escapeHtml(line)}</li>`).join("");
  const email = summary.preformatted ? `<pre>${escapeHtml(summary.preformatted)}</pre>` : "";
  const after = (summary.linesAfter ?? []).map((line) => `<p>${escapeHtml(line)}</p>`).join("");
  return shell(
    summary.title,
    `<h1>${title}</h1><ul class="plain">${lines}</ul>${email}${after}<form method="post"><button type="submit">${escapeHtml(OUTREACH_APPROVE_BUTTON)}</button></form>`,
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
      : `<p class="amount">${dollars(view.summary.amountCents)}</p>`;
  const details = `<h1>${escapeHtml(view.summary.title)}</h1>${amount}<ul>${lines}</ul>`;
  if (view.state === "used") {
    return shell(
      "Already approved",
      `${details}<p>This was already approved. Nothing more to do.</p>`,
    );
  }
  if (view.state === "expired" || view.state === "no_longer_valid") {
    return shell(
      "Link expired",
      `${details}<p>This link has expired. Text Ambaron and it will send a new one.</p>`,
    );
  }
  return shell(
    "Approve",
    `${details}<form method="post"><button type="submit">Approve</button></form>
<p class="small">The link works once. Anyone who has it can approve, so do not forward it.</p>`,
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
    const heading = outcome === "approved" ? "Approved" : "Approve the first emails to dealers";
    return shell(heading, `<h1>${escapeHtml(heading)}</h1><p>${escapeHtml(words)}</p>`);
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
  return shell(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`);
}
