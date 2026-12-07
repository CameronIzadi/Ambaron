// The search page's routes (docs/searches.md, "The search on the website"), registered by
// registerAccount under its sessions: every route reads the customer's session first, and every
// form carries the session's form token back. The customer is the session's and nobody else's;
// nothing in a request names one. What a search is and what is written are the service's
// (src/searches/web.ts): these routes only read the form, call it, and answer with its outcome.

import type { Context, Hono } from "hono";
import { refusedPage } from "../account/pages.js";
import {
  SEARCH_DESCRIBE_PATH,
  SEARCH_PATH,
  SEARCH_PAUSE_PATH,
  SEARCH_RESUME_PATH,
  SEARCH_SAVE_PATH,
  SEARCH_STOP_PATH,
  type SearchPageInput,
  searchPage,
} from "../account/search-pages.js";
import type { Account, Session } from "../account/service.js";
import {
  EMPTY_FORM,
  type SaveOutcome,
  type SearchForm,
  type StatusOutcome,
  type UnderstandOutcome,
  type WebSearchList,
} from "../searches/web.js";

/** What the page needs of the customer's searches: src/searches/web.ts's WebSearches. */
export interface AccountSearches {
  list(customerId: string): Promise<WebSearchList>;
  understand(customerId: string, sentence: string, typedZip: string): Promise<UnderstandOutcome>;
  save(customerId: string, form: SearchForm, replaces?: string): Promise<SaveOutcome>;
  pause(customerId: string, id: string): Promise<StatusOutcome>;
  resume(customerId: string, id: string): Promise<StatusOutcome>;
  stop(customerId: string, id: string): Promise<StatusOutcome>;
}

interface SearchesWeb {
  account: Account;
  searches: AccountSearches;
  buyerOr: (c: Context) => Promise<Session | Response>;
}

/** The posted form, read to its end. A body that cannot be read is an empty form. */
function postedForm(c: Context): Promise<Record<string, unknown>> {
  return c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
}

/** A field of the posted form, cut to a length no field of the page needs more than. */
function fieldOf(form: Record<string, unknown>, name: string, max = 200): string {
  const value = form[name];
  return typeof value === "string" ? value.slice(0, max) : "";
}

/** The search form as posted. */
function searchFormOf(posted: Record<string, unknown>): SearchForm {
  return {
    make: fieldOf(posted, "make", 60),
    model: fieldOf(posted, "model", 60),
    yearFrom: fieldOf(posted, "yearFrom", 8),
    yearTo: fieldOf(posted, "yearTo", 8),
    priceMax: fieldOf(posted, "priceMax", 16),
    milesMax: fieldOf(posted, "milesMax", 16),
    condition: ["new", "used"].includes(fieldOf(posted, "condition", 8))
      ? fieldOf(posted, "condition", 8)
      : "either",
    zip: fieldOf(posted, "zip", 10),
    miles: fieldOf(posted, "miles", 8),
  };
}

/** The search id a form names, when it names one. */
function searchIdOf(value: string): string | undefined {
  return /^[0-9a-f-]{36}$/i.test(value) ? value : undefined;
}

export function registerSearches(app: Hono, web: SearchesWeb): void {
  const searches = web.searches;

  /** The page, for the session's customer. */
  const view = async (
    c: Context,
    session: Session,
    over: Partial<Omit<SearchPageInput, "who" | "formToken" | "searches" | "max">> = {},
    status: 200 | 400 | 409 | 503 = 200,
  ): Promise<Response> => {
    const who = await web.account.settings(session.customerId);
    if (!who) {
      return c.redirect("/signin", 303);
    }
    const list = await searches.list(session.customerId);
    return c.html(
      searchPage({
        who: { email: who.email, maskedPhone: who.maskedPhone },
        formToken: session.formToken,
        searches: list.searches,
        max: list.max,
        allMailOff: list.allMailOff,
        timezone: list.timezone,
        form: EMPTY_FORM,
        ...over,
      }),
      status,
    );
  };

  /** A posted form with its session and token checked, or the answer that refuses it. */
  const posted = async (
    c: Context,
  ): Promise<{ session: Session; form: Record<string, unknown> } | Response> => {
    const form = await postedForm(c);
    const session = await web.buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    if (!web.account.formTokenMatches(session, fieldOf(form, "form", 200))) {
      return c.html(refusedPage(SEARCH_PATH), 403);
    }
    return { session, form };
  };

  app.get(SEARCH_PATH, async (c) => {
    const session = await web.buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    // Change: the form filled with one of the customer's searches. Another id is no search.
    const change = searchIdOf(c.req.query("change") ?? "");
    if (change !== undefined) {
      const list = await searches.list(session.customerId);
      const search = list.searches.find((one) => one.id === change);
      if (search) {
        return view(c, session, { form: search.form, changing: search.id });
      }
    }
    return view(c, session);
  });

  // "Or describe it": the sentence read into the form. Nothing is stored.
  app.post(SEARCH_DESCRIBE_PATH, async (c) => {
    const got = await posted(c);
    if (got instanceof Response) {
      return got;
    }
    const sentence = fieldOf(got.form, "sentence", 200);
    const changing = searchIdOf(fieldOf(got.form, "replaces", 40));
    const read = await searches.understand(
      got.session.customerId,
      sentence,
      fieldOf(got.form, "zip", 10),
    );
    if ("form" in read) {
      return view(c, got.session, { form: read.form, changing, sentence, filled: true });
    }
    return view(
      c,
      got.session,
      {
        changing,
        sentence,
        problem: {
          problem: read.refused === "not_connected" ? "provider" : read.refused,
          of: "sentence",
        },
      },
      read.refused === "not_connected" ? 503 : 400,
    );
  });

  app.post(SEARCH_SAVE_PATH, async (c) => {
    const got = await posted(c);
    if (got instanceof Response) {
      return got;
    }
    const form = searchFormOf(got.form);
    const changing = searchIdOf(fieldOf(got.form, "replaces", 40));
    const saved = await searches.save(got.session.customerId, form, changing);
    if ("saved" in saved) {
      return c.redirect(SEARCH_PATH, 303);
    }
    if ("problem" in saved) {
      return view(
        c,
        got.session,
        { form, changing, problem: { problem: saved.problem, of: "form" } },
        400,
      );
    }
    switch (saved.refused) {
      case "closing":
        return c.redirect("/signin", 303);
      case "gone":
        return view(c, got.session, { form, problem: { problem: "gone", of: "form" } }, 409);
      default:
        return view(
          c,
          got.session,
          {
            form,
            changing,
            problem: {
              problem: saved.refused === "not_connected" ? "provider" : saved.refused,
              of: "form",
            },
          },
          saved.refused === "at_limit" ? 409 : saved.refused === "not_found" ? 400 : 503,
        );
    }
  });

  /** Pause, Resume and Stop: one change of state, and back to the page. */
  const move =
    (act: (customerId: string, id: string) => Promise<StatusOutcome>) => async (c: Context) => {
      const got = await posted(c);
      if (got instanceof Response) {
        return got;
      }
      const id = searchIdOf(fieldOf(got.form, "search", 40));
      const outcome = id === undefined ? "not_found" : await act(got.session.customerId, id);
      if (outcome === "closing") {
        return c.redirect("/signin", 303);
      }
      if (outcome === "at_limit") {
        return view(c, got.session, { problem: { problem: "at_limit", of: "form" } }, 409);
      }
      // A search already in the state asked for, or no longer the customer's, leaves the page as it is.
      return c.redirect(SEARCH_PATH, 303);
    };

  app.post(
    SEARCH_PAUSE_PATH,
    move((customerId, id) => searches.pause(customerId, id)),
  );
  app.post(
    SEARCH_RESUME_PATH,
    move((customerId, id) => searches.resume(customerId, id)),
  );
  app.post(
    SEARCH_STOP_PATH,
    move((customerId, id) => searches.stop(customerId, id)),
  );
}
