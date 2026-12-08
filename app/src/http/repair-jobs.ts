// The repair job's routes (docs/repair-job.md, "The pages"): the offer for one stored check, the
// job's page and its three forms. Every page is private. The customer is the session's and nobody
// else's: nothing in a request names one, and a job that is not the session's customer's reads as
// not theirs. Every form carries the session's form token back. These routes only read the form,
// call the service (src/repair-jobs/service.ts) and answer with its outcome.

import type { Context, Hono } from "hono";
import { refusedPage } from "../account/pages.js";
import type { Account, Session } from "../account/service.js";
import { checkById, type StoredCheck } from "../check/store.js";
import type { Db } from "../db/client.js";
import {
  JOB_PATH,
  jobPage,
  jobPath,
  noTotalPage,
  notYoursPage,
  OFFER_PATH,
  offerPage,
  offerPath,
  payPage,
} from "../repair-jobs/pages.js";
import type { RepairJobs } from "../repair-jobs/service.js";
import { JOB_WORDS, OFFER_WORDS } from "../repair-jobs/wording.js";
import { notFoundPage } from "../site/lost-page.js";
import { registerPagePath } from "../site/policy.js";
import { sessionReader } from "./account.js";

export interface RepairJobHttpDeps {
  db: Db;
  now: () => Date;
  baseUrl: string;
  account: Pick<Account, "session" | "formTokenMatches">;
  jobs: Pick<
    RepairJobs,
    "factsOf" | "startCheckout" | "follow" | "job" | "outcomes" | "payAgain" | "approve" | "cancel"
  >;
  priceCents: number;
}

/** A job's id as a route names it: a uuid, or nothing. */
function idOf(value: string | undefined): string | undefined {
  return value !== undefined &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase()
    : undefined;
}

function fieldOf(form: Record<string, unknown>, name: string, max = 200): string {
  const value = form[name];
  return typeof value === "string" ? value.slice(0, max) : "";
}

/** The mileage as typed: empty is none, a whole number up to 9,999,999 is kept, else undefined. */
export function readMileage(typed: string): number | null | undefined {
  const trimmed = typed.replace(/[,\s]/g, "");
  if (trimmed === "") {
    return null;
  }
  return /^\d{1,7}$/.test(trimmed) ? Number(trimmed) : undefined;
}

export function registerRepairJobs(app: Hono, deps: RepairJobHttpDeps): void {
  const policy = { baseUrl: deps.baseUrl };
  registerPagePath(app, `${OFFER_PATH}/*`, "private", {
    ...policy,
    refused: () => refusedPage("/check"),
  });
  registerPagePath(app, `${JOB_PATH}/*`, "private", {
    ...policy,
    refused: () => refusedPage("/account"),
  });

  const sessionOf = sessionReader(deps.account, deps.baseUrl);
  const lost = (c: Context) => c.html(notFoundPage(), 404);

  /** A repair estimate's stored check, by the private result's id. */
  const checkOf = async (c: Context): Promise<StoredCheck | undefined> => {
    const check = await checkById(deps.db, c.req.param("checkId") ?? "", deps.now());
    return check?.result.kind === "repair" ? check : undefined;
  };

  /** The posted form with its session and token checked, or the answer that refuses it. */
  const posted = async (
    c: Context,
    back: string,
  ): Promise<{ session: Session; form: Record<string, unknown> } | Response> => {
    const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    const session = await sessionOf(c);
    if (!session) {
      return c.redirect("/signin", 303);
    }
    if (!deps.account.formTokenMatches(session, fieldOf(form, "form"))) {
      return c.html(refusedPage(back), 403);
    }
    return { session, form };
  };

  /** The job's page for the session's customer, or the page that says it is not theirs. */
  const jobView = async (
    c: Context,
    session: Session,
    jobId: string,
    over: { notice?: string; problem?: string; follow?: boolean } = {},
  ): Promise<Response> => {
    const job = over.follow
      ? await deps.jobs.follow(session.customerId, jobId)
      : await deps.jobs.job(session.customerId, jobId);
    if (!job) {
      return c.html(notYoursPage(), 404);
    }
    const outcomes = await deps.jobs.outcomes(job.id);
    return c.html(
      jobPage({
        job,
        outcomes,
        formToken: session.formToken,
        notice: over.notice,
        problem: over.problem,
      }),
    );
  };

  app.get(`${OFFER_PATH}/:checkId`, async (c) => {
    const check = await checkOf(c);
    if (!check) {
      return lost(c);
    }
    const session = await sessionOf(c);
    const facts = deps.jobs.factsOf(check);
    if (!facts) {
      return c.html(noTotalPage(session !== undefined));
    }
    return c.html(
      offerPage({
        checkId: check.id,
        facts,
        priceCents: deps.priceCents,
        formToken: session?.formToken,
      }),
    );
  });

  app.post(`${OFFER_PATH}/:checkId`, async (c) => {
    const check = await checkOf(c);
    if (!check) {
      return lost(c);
    }
    const answer = await posted(c, offerPath(check.id));
    if (answer instanceof Response) {
      return answer;
    }
    const { session, form } = answer;
    const facts = deps.jobs.factsOf(check);
    if (!facts) {
      return c.html(noTotalPage(true), 400);
    }
    const zip = fieldOf(form, "zip", 10).trim();
    const typedMileage = fieldOf(form, "mileage", 20);
    const again = (problem: string, status: 400 | 409 | 503) =>
      c.html(
        offerPage({
          checkId: check.id,
          facts,
          priceCents: deps.priceCents,
          formToken: session.formToken,
          zip,
          mileage: typedMileage,
          problem,
        }),
        status,
      );
    if (!/^\d{5}$/.test(zip)) {
      return again(OFFER_WORDS.zipRefused, 400);
    }
    const mileage = readMileage(typedMileage);
    if (mileage === undefined) {
      return again(OFFER_WORDS.mileageRefused, 400);
    }
    const start = await deps.jobs.startCheckout({
      customerId: session.customerId,
      check,
      zip,
      mileage,
    });
    switch (start.kind) {
      case "checkout":
        return c.html(payPage(start.url, start.jobId, deps.priceCents));
      case "job":
        return c.redirect(jobPath(start.jobId), 303);
      case "refused":
        return start.why === "no_total"
          ? c.html(noTotalPage(true), 400)
          : again(OFFER_WORDS.checkoutFailed, start.why === "processing" ? 409 : 503);
    }
  });

  // The job's page: an offered job is asked about on every load, which is how the return from
  // Stripe's page finds its payment (Stripe's own advice: fulfil from the landing page as well as
  // from the delivery, idempotently).
  app.get(`${JOB_PATH}/:id`, async (c) => {
    const jobId = idOf(c.req.param("id"));
    const session = await sessionOf(c);
    if (!session) {
      return c.redirect("/signin", 303);
    }
    if (!jobId) {
      return c.html(notYoursPage(), 404);
    }
    const job = await deps.jobs.job(session.customerId, jobId);
    return jobView(c, session, jobId, { follow: job?.status === "offered" });
  });

  app.post(`${JOB_PATH}/:id/pay`, async (c) => {
    const jobId = idOf(c.req.param("id"));
    const answer = await posted(c, jobId ? jobPath(jobId) : "/account");
    if (answer instanceof Response) {
      return answer;
    }
    if (!jobId) {
      return c.html(notYoursPage(), 404);
    }
    const url = await deps.jobs.payAgain(answer.session.customerId, jobId);
    if (url === undefined) {
      return jobView(c, answer.session, jobId, {
        follow: true,
        problem: OFFER_WORDS.checkoutFailed,
      });
    }
    return c.html(payPage(url, jobId, deps.priceCents));
  });

  app.post(`${JOB_PATH}/:id/approve`, async (c) => {
    const jobId = idOf(c.req.param("id"));
    const answer = await posted(c, jobId ? jobPath(jobId) : "/account");
    if (answer instanceof Response) {
      return answer;
    }
    if (!jobId) {
      return c.html(notYoursPage(), 404);
    }
    const approved = await deps.jobs.approve(answer.session.customerId, jobId);
    return approved === "approved"
      ? jobView(c, answer.session, jobId, { notice: JOB_WORDS.approvedAnswer })
      : jobView(c, answer.session, jobId, {
          problem: approved === "failed" ? JOB_WORDS.approveFailed : JOB_WORDS.notReady,
        });
  });

  app.post(`${JOB_PATH}/:id/cancel`, async (c) => {
    const jobId = idOf(c.req.param("id"));
    const answer = await posted(c, jobId ? jobPath(jobId) : "/account");
    if (answer instanceof Response) {
      return answer;
    }
    if (!jobId) {
      return c.html(notYoursPage(), 404);
    }
    const cancelled = await deps.jobs.cancel(answer.session.customerId, jobId);
    return jobView(
      c,
      answer.session,
      jobId,
      cancelled ? { notice: JOB_WORDS.cancelledAnswer } : { problem: JOB_WORDS.cancelRefused },
    );
  });
}
