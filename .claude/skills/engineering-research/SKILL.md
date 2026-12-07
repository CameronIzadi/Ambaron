---
name: engineering-research
description: Exhaustive online research into how successful AI companies and other great engineering companies solve a problem, done before an engineering decision is fixed or implemented in Ambaron, written to a file with every source, then used to decide. Use it before choosing or building anything technical - architecture, data model or migration, library, provider or API, sign-in and sessions, billing and refunds, queues, retries, idempotency, webhooks, email or texting conduct, deletion, security, hosting, monitoring, evals, an agent's tools or rules. Also before writing a brief that fixes a design, before a worker implements a piece, and before any engineering question reaches Cameron. Use it even when the answer seems obvious, when an earlier decision was made without research, or when the task is just "implement X" - an implementation's own choices are decisions too.
---

# Engineering research before deciding

Cameron's rule: every engineering decision in Ambaron rests on research into how successful AI companies and other great companies do that thing. The research is done online and exhaustively, before the design is fixed or the code is written.

- **Why he wants it** (1 December 2026): "why reinvent the wheel, there are proven AI companies that are successful that we can use to find out how they did things. Those are proven engineering decisions. If you research them and think you have a better way than what they have, that is also fine."
- **His words that made it this skill** (7 December 2026): "when doing engineering decisions or implementing, make sure to do exhaustive research online for best practices".

## What skipping it has cost

- **A refund path** was reported to him as settled with no research behind it. He made research a rule for every decision that day.
- **The first "Continue with Google" build** was thrown away: "This is not at all even close how other ai companies or other successful companies do google connect."
- **The comparison of Amazon SES and Resend** of 4 December missed Resend's own mail server, launched six weeks earlier, because nobody looked for what had changed recently.
- **Questions reached him** that a quarter of an hour of reading would have answered.

## What counts as an engineering decision

It is any choice that someone has already had to get right in production. Some examples:

- how state is stored and migrated;
- which library or provider is used, and how its API is called;
- how a failure, a timeout or an unknown outcome is handled, and what is never retried;
- idempotency and ordering;
- how webhooks are verified;
- sign-in, sessions and tokens;
- limits and abuse;
- what is logged, and what never is;
- deletion and retention;
- security headers;
- how a deploy starts and stops;
- what an agent's tools may do, and how its output is checked;
- how mail and texts are sent and paced.

"Just implement X" still holds decisions: which library, what happens on partial failure, what the limits are. Each of those is researched.

**Exempt from fresh research:** a mechanical change inside a decision that is already researched and still current. That means a rename, a test that follows the established pattern, a typo, or wording (wording has its own process). When in doubt, treat it as a decision.

## The method

### 1. Write the question down

Write the question in plain words: what is being decided, the options in view, and what would change the answer. That might be scale, money, a buyer's data leaving, or a provider's rules. One task can hold several questions; list each.

### 2. Check what is already on file

- **Where to look:**
  - `output/research/` (search it for the topic): `engineering/` holds the sweep of 1 December by area, and `engineering/SUMMARY.md` holds its findings.
  - The "Decisions of ..." sections of `CLAUDE.md`.
  - The contracts in `app/docs/`.
- **A file on file is a starting point, not the answer.** Read its date, then look for what changed since: the provider's changelog, launch posts, deprecations, new pages. The Resend miss came from a file that was right on its day and silent on a launch six weeks old.

### 3. Search wide

- Run several searches in one turn, phrased differently:
  - the problem as engineers name it;
  - the provider's name with the feature;
  - "how <company> does <thing>";
  - "postmortem", "best practices", "RFC", "changelog".
- Use `standard` search by default. Use `extended` for niche or hard-to-find facts, and for anything from the last few months.
- Keep every query generic: never Cameron's name, his email or anything private about the project. "AI car-buying agent" is fine as a description.

### 4. Read the primary sources in full

Weigh sources in this order:

1. **The provider's own documentation:** the API reference, limits, policies and changelog. Anything a provider does is settled by its own pages, not by someone's blog about it.
2. **Engineering write-ups by companies known for the thing.** These are examples, not a list to stop at:
   - Stripe on payments and idempotency;
   - AWS on retries and backoff;
   - GitHub and Shopify on queues and webhooks;
   - Cloudflare on the edge;
   - OpenAI and Anthropic on agents and their tools;
   - Twilio and the carriers on texting;
   - Linear, Figma and Vercel on product engineering.
3. **The code of well-run open-source projects and official libraries.** Code shows what a page glosses over. Read it with `gh api repos/<owner>/<repo>/contents/<path>` or `gh search code`.
4. **Standards and security guidance:** RFCs, OWASP, NIST, and regulators' own pages.
5. **Tutorials, Q&A and forums:** use these only to find primary sources, never as the evidence.

Open each page and read it, with WebFetch or the `web-fetch` agent. A search snippet is not reading, and neither is memory.

If a page refuses an automated reader, leave it:
- no disguised browser, no hidden automation mark and no proxy;
- say that you could not open it;
- find another source;
- note that Cameron can open it in his own browser.

### 5. Keep going until new sources stop changing the picture

"Exhaustive" means you stop only when another source adds nothing new. The floor for any decision:

- **For a design pattern:** at least five companies or projects, of more than one kind (AI companies and other great companies). One company is an example, not the field. The same rule holds for the website's design.
- **For anything a provider does:** the provider's own pages.
- **Always:**
  - what changed in the last few months;
  - the counter-case: who does it differently, and why;
  - how it fails: postmortems, known incidents and the provider's error pages.

A large question can be split into sub-questions:
- Give each sub-question to a helper running in parallel: the `web-fetch` agent for a known page, a worker for a search.
- Each helper returns its sources, with short quotes.
- Check yourself every claim a decision rests on. A helper handed a hypothesis tends to bring it back confirmed.

### 6. Write it down

Put it in one file: `output/research/<topic>.md` for a lead, or the session's notes folder for a nested session. A worker that cannot write outside its worktree writes in its own `output/` and says so in its report.

```markdown
# <the question>

Researched <date>, for <which piece>.

## The answer
<one paragraph: what the field does, and what Ambaron will do>

## Sources
- <company or project>: <address>. Read in full on <date> (or: not opened, and why). <what it says, quoted short>

## What the field agrees on
## Where it splits, and why
## What changed recently
## What Ambaron does, and why
<where Ambaron differs from the field, with the reason beside it>
## Rests on nothing found
## For Cameron
<only what is split, or is about his money, his name or his time>
```

Quote a source in one short line at most. Summarise the rest in your own words.

### 7. Decide

- **The field agrees:** do it, and tell Cameron in one line what was found and where. A settled point never goes on his list as a decision.
- **The field splits, or the choice is about his money, his name or his time:** ask him. Put your recommendation first, and set what each company does beside each option.
- **A better way of our own** is allowed. Write its reason beside the research.
- **A new cost or a new vendor** still needs its case made before it reaches him: is it needed, what happens without it, does something already paid for do the job, who really does it, what it does to the margin. `CLAUDE.md` has the rule.

### 8. Carry it into the work

- **A brief** names the research file, and the source each of its decisions rests on.
- **A report** says which choice rests on which source, and which rests on nothing found.
- **A figure or rule taken from outside** lives in the code with its source and the day it was read, as the estimate's tables do.
- **The commit body or the pull request** names the research file.

## How this fits the sizing of work

The research is exhaustive for each decision. A small piece has few decisions, so its research is short, but it is never skipped. A decision already covered by a current file needs a pointer to that file and a check for what has changed.

The research comes before the design is fixed. If a piece was built first, the research is done before it merges, and whatever it finds is fixed in the same piece.

## In a cloud session

A session on Claude Code's cloud has only what is committed, so `output/research/` is not there to check or to write to. Whatever earlier research the work rests on comes pasted into its brief.

- **Write the file anyway,** in the same shape, into the pull request's description, or into `CLOUD-REPORT.md` at the top of the branch when no pull request can be opened. The lead moves it into `output/research/`.
- **The web needs the environment's Full network.** If a search or a page read is refused, say so in the report and decide nothing on memory instead. A decision left without its research is listed as open, not made.

## Out of scope

- **How the website looks.** That has its own method in `output/briefs/website-lessons.md`: the same part studied on several well-designed companies' sites, read from their code. This skill covers the engineering beneath the pages.
- **Wording a buyer or a dealer reads.** It follows the wording study, and Cameron reads it before it reaches anyone.
