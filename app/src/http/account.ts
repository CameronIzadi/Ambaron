// The website's private pages: signing up, signing in and the buyer's settings. docs/account.md
// is the contract. The pages are strings from src/account/pages.ts, and everything that touches
// the database is in src/account/service.ts. The public pages (home, pricing) and the site's
// files are in src/http/site.ts, and the headers of every class in src/site/policy.ts.
//
// The plan's routes (cancel, resume, a plan's checkout, the card) reach the payment provider only through
// PlanManagement (src/billing/plan-management.ts), always for the session's customer, and answer
// with the account's Plan view (a redirect to PLAN_DONE) or a panel of src/account/plan-pages.ts.
//
// The account is three views, each a page of its own (src/account/account-page.ts): Plan at
// /account, Account at /account/details and Privacy at /account/privacy. A form's answer, and the
// refusal of a form, go back to the view the form is on.

import { BlockList, isIP } from "node:net";
import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { viewPath } from "../account/account-frame.js";
import {
  type AccountView,
  accountDetailsPage,
  accountPage,
  accountPrivacyPage,
  BILLING_OFF,
  EMAIL_VERIFY_PATH,
  planDate,
} from "../account/account-page.js";
import { CARS_PATH } from "../account/cars-pages.js";
import {
  DELETE_FRESH_MINUTES,
  DELETE_PATH,
  DELETE_SIGN_IN_PATH,
  deletedPage,
  deleteFailedPage,
  deletePage,
  deleteRefusedPage,
  freshSignInPage,
  linkFailedPage,
  linkLimitPage,
  linkNotSentPage,
  linkOnItsWayPage,
} from "../account/delete-pages.js";
import type { EmailDoor } from "../account/email-types.js";
import type { GoogleAccountView, GoogleDoor } from "../account/google-types.js";
import {
  deadLinkPage,
  googleCodeLimitPage,
  googlePhoneStepPage,
  linkPage,
  refusedPage,
  type SignUpDone,
  signInAskedPage,
  signInForm,
  signInStylesheet,
  signUpDonePage,
  signUpForm,
  signUpLimitPage,
} from "../account/pages.js";
import { normaliseUsPhone } from "../account/phone.js";
import {
  type CardPageInput,
  cardChangedPage,
  cardNotChangedPage,
  cardNotConfirmedPage,
  cardPage,
  cardSetupFailedPage,
  checkoutFailedPage,
  checkoutPage,
  notConfirmedPage,
  notReachedPage,
  refusedChangePage,
} from "../account/plan-pages.js";
import { signUpQrContent } from "../account/qr.js";
import { SEARCH_PATH } from "../account/search-pages.js";
import {
  type Account,
  SESSION_LIFE_MS,
  type Session,
  SIGNIN_LINK_PATH,
  type SignUpResult,
} from "../account/service.js";
import { signUpText } from "../account/signups.js";
import { waitlistDocument, waitlistFullPage } from "../account/waitlist-pages.js";
import type { PlanSettings } from "../billing/entitlements.js";
import type { PlanChangeOutcome, PlanManagement } from "../billing/plan-management.js";
import { planName } from "../billing/plan-names.js";
import { planDollars, readOwnerPlan, readPlanTerm } from "../billing/prices.js";
import type { Plan } from "../db/schema.js";
import { CARD_CSP, fromThisSite, PRIVATE_CSP, registerPagePath } from "../site/policy.js";
import { type AccountCars, registerCars } from "./cars.js";
import { type EmailRoutes, registerEmail } from "./email.js";
import {
  clearGoogleCookie,
  GOOGLE_DISCONNECT_PATH,
  GOOGLE_OFF,
  googleRouteFailedLine,
  isPrefetch,
  registerGoogle,
} from "./google.js";
import { type AccountSearches, registerSearches } from "./searches.js";

export interface AccountHttpDeps {
  account: Account;
  /**
   * The buyer's plan, through billing (src/billing/plan-management.ts): what is stored of it for
   * the page, and every change, each of which asks the payment provider.
   */
  plans: PlanManagement;
  /** Whether the owner plan is on sale: the Plan view's "Get" buttons and their route. */
  ownerSales?: boolean | undefined;
  /** The plans' dollars, for the checkout's panel (the settings kept the same as the prices). */
  planSettings?: PlanSettings | undefined;
  /** Where the pages are served. The cookie is Secure exactly when this is https. */
  baseUrl: string;
  /** The number of the line the buyer texts. Absent when texting is a stand-in. */
  lineNumber?: string | undefined;
  /** The header a proxy in front of the server writes the visitor's address into, if any. */
  clientAddressHeader?: string | undefined;
  /**
   * What builds the card page: src/account/plan-pages.ts's `cardPage` unless a test hands one of
   * its own, to show that a page that fails to build never goes out under the card class's header.
   */
  cardPage?: ((input: CardPageInput) => string) | undefined;
  /**
   * "Continue with Google" (src/http/google.ts): the flow and the account's side of it. Absent or
   * not enabled, no button or Connect Google is drawn and the Google routes answer 404.
   */
  google?: GoogleDoor | undefined;
  /**
   * Signing in by email (src/http/email.ts; docs/account.md, "Signing in by email"): the door to
   * mailed codes. Absent or not enabled, the sign-up and sign-in forms are what they were before it
   * existed, byte for byte, and its paths are not registered, so each answers the app's 404.
   */
  email?: EmailDoor | undefined;
  /**
   * "Delete my data": the buyer's deletion (docs/deletion.md), handed in by src/app.ts, which is
   * the one file that reaches src/deletion/. The app always gives it; a test of other pages may
   * leave it out, and then the delete page's paths are not served and the Account view draws no
   * "Your data".
   */
  deletions?: AccountDeletions | undefined;
  /**
   * The Cars view (docs/vehicles.md, "The page"): the household's cars. The app always gives it; a
   * test of other pages may leave it out, and then its paths are not served.
   */
  cars?: AccountCars | undefined;
  /**
   * Whether the customer may text Ambaron (docs/account.md, "Every account has a customer"): a live
   * Buying Pass, an owner or fleet plan, or a live owner grant. Only such a buyer with no phone yet
   * is offered "One step left" (PHONE_STEP_PATH). src/app.ts hands it; left out, nobody is offered it.
   */
  mayTextFor?: ((customerId: string) => Promise<boolean>) | undefined;
  /**
   * The search page (docs/searches.md, "The search on the website"): the customer's searches, kept
   * from their own form. The app always gives it; a test of other pages may leave it out, and then
   * its paths are not served.
   */
  searches?: AccountSearches | undefined;
  /**
   * Told of every signed-in request under the account, as a sign that the customer reads what
   * Ambaron sends (docs/alerts.md, "Alerts by email": an email customer's search is paused after
   * MAIL_IDLE_PAUSE_DAYS with none). A failure to record it never stops the page.
   */
  visited?: ((customerId: string) => Promise<void>) | undefined;
}

/**
 * "One step left" for a signed-in buyer who may text and has no phone yet: a code made for this
 * load of the page, which their phone texts and confirms with YES (src/account/google-connect.ts).
 */
export const PHONE_STEP_PATH = "/account/phone";

/**
 * What the delete page needs of the buyer's deletion: `ambaron.deletions`' own two calls, with their
 * answers as docs/deletion.md gives them, and the function's sentence for a buyer it refuses
 * (PASS_REFUSAL_TEXT). Always called with the session's customer id and nothing else.
 */
export interface AccountDeletions {
  /** Read only: whether the button may be offered, and the buyer's plan for the page's words. */
  check(
    customerId: string,
  ): Promise<
    | { allowed: true; plan: Plan }
    | { allowed: false; reason: "has_pass_rows" | "has_repair_job" | "not_found" }
  >;
  /** Deletes the buyer. Throws only when it failed at its first step, with nothing changed. */
  deleteBuyer(
    customerId: string,
  ): Promise<
    | { status: "deleted" }
    | { status: "started" }
    | { status: "refused"; reason: "has_pass_rows" | "has_repair_job" }
    | { status: "not_found" }
  >;
  /** The function's sentence for a refused buyer, shown as it is. */
  refusedText: string;
  /** Step 4: the sentence for a buyer refused for a repair job's unsettled money. */
  repairJobRefusedText?: string | undefined;
}

/** Step 4: the sentence for a refusal, by its reason. */
function refusalText(
  deletions: AccountDeletions,
  reason: "has_pass_rows" | "has_repair_job",
): string {
  return reason === "has_repair_job" && deletions.repairJobRefusedText !== undefined
    ? deletions.repairJobRefusedText
    : deletions.refusedText;
}

/**
 * How recently a session must have been made for the buyer to delete with it: a sign-in from the
 * last fifteen minutes, asked at the page and again at the button. A constant, not a setting.
 */
export const DELETE_FRESH_MS = DELETE_FRESH_MINUTES * 60_000;

/** The one word the delete form takes, compared trimmed and without regard to case. */
export const DELETE_WORD = "delete";

/**
 * The private pages' header, under the name it had before src/site/policy.ts held both classes.
 * Kept while code beside this file still imports it by that name; new code imports PRIVATE_CSP.
 */
export const PAGE_CSP = PRIVATE_CSP;
export { fromThisSite };

/** The Account view: the phone and email, how the buyer signs in, and signing out. */
export const DETAILS_PATH = viewPath("details");

/** The Privacy view: the switch for the use of the buyer's conversations. */
export const PRIVACY_PATH = viewPath("privacy");

/**
 * Where a plan route's redirect sends the buyer back: the Plan view, which shows the plan as
 * stored. A panel's button goes to the same page; the redirect to sign in goes to /signin.
 */
export const PLAN_DONE = viewPath("plan");

/** Where POST /account/improve sends the buyer back: the Privacy view, which is the switch. */
export const IMPROVE_DONE = PRIVACY_PATH;

/** The form that signs a browser out: on the Account view, and on "One step left". */
const SIGNOUT_PATH = "/signout";

/**
 * Every path of these pages, each a private page (src/site/policy.ts), with the page a refused form
 * on it goes back to: the view the form is on. The order matters. A path's refusal is its
 * registration's, and a request is refused by the first registration its path matches, so the
 * forms that stand on a view other than Plan come before "/account/*", whose refusal goes back to
 * Plan. The card page is registered after them as the card class (CARD_PATH).
 */
const PATHS: readonly (readonly [path: string, back: string])[] = [
  ["/signup", "/signup"],
  ["/signin", "/signin"],
  [`${SIGNIN_LINK_PATH}/*`, "/signin"],
  [PLAN_DONE, PLAN_DONE],
  ["/account/improve", PRIVACY_PATH],
  [GOOGLE_DISCONNECT_PATH, DETAILS_PATH],
  [DELETE_PATH, DETAILS_PATH],
  [DELETE_SIGN_IN_PATH, DETAILS_PATH],
  [CARS_PATH, CARS_PATH],
  [`${CARS_PATH}/*`, CARS_PATH],
  [SEARCH_PATH, SEARCH_PATH],
  [`${SEARCH_PATH}/*`, SEARCH_PATH],
  ["/account/*", PLAN_DONE],
  [SIGNOUT_PATH, DETAILS_PATH],
];

/**
 * PATHS, with the Account view's Verify (src/http/email.ts) before "/account/*" while signing in by
 * email is on, so that its refusal goes back to the view it is on. Off, PATHS exactly.
 */
function pathsOf(mail: boolean): readonly (readonly [path: string, back: string])[] {
  if (!mail) {
    return PATHS;
  }
  const at = PATHS.findIndex(([path]) => path === "/account/*");
  return [...PATHS.slice(0, at), [EMAIL_VERIFY_PATH, DETAILS_PATH], ...PATHS.slice(at)];
}

/**
 * The card page: the one path of the card class (src/site/policy.ts). The page is answered only
 * for this spelling of the path as the request wrote it: Hono decodes an escaped character before
 * it routes, so "/account/%63ard" reaches the same route, and is sent here by a redirect.
 */
export const CARD_PATH = "/account/card";

/**
 * The one shape a card set-up's id may have when the card page's form carries it back: Stripe's
 * prefix and its letters, digits and underscores. Anything else is refused before billing is asked.
 */
export const SETUP_ID_SHAPE = /^seti_[A-Za-z0-9_]{1,200}$/;

/**
 * The one line logged when a plan route's call to billing throws. It names the route as written
 * here and the error's class, never the error's words: a provider's or the database's words can
 * hold the buyer's details, and an id of the provider's is never logged.
 */
export function planRouteFailedLine(route: string, error: unknown): string {
  const kind = error instanceof Error ? error.constructor.name : typeof error;
  return `account: ${route} failed (${/^\w{1,60}$/.test(kind) ? kind : "Error"})`;
}

/** While the named header gives no usable address, that is logged at most this often. */
export const UNREAD_ADDRESS_LOG_EVERY_MS = 60 * 60_000;

/** The one line logged then. It names the setting and never the header's value or an address. */
export const UNREAD_ADDRESS_LINE =
  "account: the header named by CLIENT_ADDRESS_HEADER gave no public address, so a sign-up was held only to the limit on all sign-ups. The setting may name the wrong header for this host";

/**
 * The networks no visitor's own address is in: unspecified, loopback, private, shared
 * (100.64/10), link-local, unique-local, multicast and reserved, and the two ways of writing
 * an IPv4 address inside IPv6 that no public source uses (the old "compatible" form and the
 * translation prefix 64:ff9b::/96). Such an address at the end of the header was written by
 * a proxy inside the host's network, not by the one that met the visitor, and every visitor
 * would share it.
 */
const NOT_A_VISITOR = (() => {
  const list = new BlockList();
  list.addAddress("0.0.0.0", "ipv4");
  list.addSubnet("10.0.0.0", 8, "ipv4");
  list.addSubnet("100.64.0.0", 10, "ipv4");
  list.addSubnet("127.0.0.0", 8, "ipv4");
  list.addSubnet("169.254.0.0", 16, "ipv4");
  list.addSubnet("172.16.0.0", 12, "ipv4");
  list.addSubnet("192.168.0.0", 16, "ipv4");
  list.addSubnet("224.0.0.0", 4, "ipv4");
  list.addSubnet("240.0.0.0", 4, "ipv4");
  list.addAddress("::", "ipv6");
  list.addAddress("::1", "ipv6");
  list.addSubnet("fc00::", 7, "ipv6");
  list.addSubnet("fe80::", 10, "ipv6");
  list.addSubnet("ff00::", 8, "ipv6");
  list.addSubnet("::", 96, "ipv6");
  list.addSubnet("64:ff9b::", 96, "ipv6");
  return list;
})();

/**
 * An IPv4 address inside IPv6 (::ffff:192.0.2.1), as the URL parser writes it: the last 32
 * bits as two groups of hexadecimal, ::ffff:c000:201.
 */
const MAPPED_V4 = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/;

/**
 * An address written one way only, so that one visitor is not counted as two: an IPv6
 * address in its short form and lower case, and an IPv4 address inside IPv6 as the IPv4
 * address. Undefined when the text is not an IP address.
 */
function oneWayOfWriting(raw: string): { address: string; family: "ipv4" | "ipv6" } | undefined {
  const text = raw.trim();
  const version = isIP(text);
  if (version === 4) {
    return { address: text, family: "ipv4" };
  }
  if (version !== 6) {
    return undefined;
  }
  let short: string;
  try {
    // The URL parser writes an IPv6 host one way: shortest form, lower case, in brackets.
    short = new URL(`http://[${text}]/`).hostname.slice(1, -1);
  } catch {
    // An address with a zone (fe80::1%eth0) is not a host the parser takes.
    return undefined;
  }
  const mapped = MAPPED_V4.exec(short);
  if (mapped?.[1] !== undefined && mapped[2] !== undefined) {
    const high = Number.parseInt(mapped[1], 16);
    const low = Number.parseInt(mapped[2], 16);
    return { address: [high >> 8, high & 255, low >> 8, low & 255].join("."), family: "ipv4" };
  }
  return { address: short, family: "ipv6" };
}

/**
 * The visitor's network address, for the sign-up limit only. When the settings name a
 * header, its last entry: right for a header the host's proxy writes whole (Render's
 * true-client-ip) and for a proxy that appends exactly once. No count of hops back from the
 * end is taken, because nothing reliable says what it would be. The entry must be a public
 * address: anything else means the header is the wrong one for this host and is treated as
 * unread, and `unread` is told. With no header named, the connection's own address, which
 * tests and local work use. Undefined when no address can be read, and then only the limit
 * on all sign-ups applies (Account.signUp in src/account/service.ts).
 */
export function clientAddress(
  c: Context,
  header: string | undefined,
  unread: () => void,
): string | undefined {
  if (header) {
    const last = c.req.header(header)?.split(",").at(-1) ?? "";
    // Longer than any address is written: not looked at.
    const read = last.length <= 100 ? oneWayOfWriting(last) : undefined;
    if (read === undefined || NOT_A_VISITOR.check(read.address, read.family)) {
      unread();
      return undefined;
    }
    return read.address;
  }
  const env = c.env as { incoming?: { socket?: { remoteAddress?: unknown } } } | undefined;
  const address = env?.incoming?.socket?.remoteAddress;
  return typeof address === "string" && address.length <= 100
    ? oneWayOfWriting(address)?.address
    : undefined;
}

/** One named field of a posted form, when it is a plain string. */
async function formField(c: Context, name: string): Promise<string | undefined> {
  return fieldOf(await postedForm(c), name);
}

/** The whole posted form, read to its end. A body that cannot be read is an empty form. */
function postedForm(c: Context): Promise<Record<string, unknown>> {
  return c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
}

/** One named field of a form already read, when it is a plain string. */
function fieldOf(form: Record<string, unknown>, name: string): string | undefined {
  const value = form[name];
  return typeof value === "string" ? value : undefined;
}

/**
 * What "One step left" shows for a sign-up's code: the prepared text, the line's number, the
 * address that opens the visitor's messages app, the QR code's contents, and whether the visitor
 * is on a phone. The same for a typed sign-up's code and for a signed-in Google account's.
 */
function signUpDoneFor(
  c: Context,
  deps: Pick<AccountHttpDeps, "lineNumber">,
  code: string,
): SignUpDone {
  const text = signUpText(code);
  // The two ways a prepared text is written into an sms: address. Android takes ?body=
  // and iPhone and Mac take &body=, so the one that fits the visitor's device is used.
  // The number and the text are written out beside the button for a device where
  // neither works.
  const agent = c.req.header("user-agent") ?? "";
  const android = /android/i.test(agent);
  // A phone cannot scan its own screen, so it is shown the button before the QR code.
  // A guess from the user agent is enough: a wrong one only changes the order, and an
  // iPad that calls itself a Mac gets the laptop's order with the button still there.
  const onPhone = android || /iphone|ipod|mobile/i.test(agent);
  const line = deps.lineNumber
    ? {
        number: deps.lineNumber,
        href: `sms:${deps.lineNumber}${android ? "?" : "&"}body=${encodeURIComponent(text)}`,
        scan: signUpQrContent(deps.lineNumber, text),
      }
    : undefined;
  return { text, line, onPhone };
}

/**
 * The "One step left" page for a sign-up's code. POST /signup answers with it, and so does taking
 * an invitation from the waitlist (src/http/waitlist.ts), which makes an ordinary sign-up.
 */
export function answerSignUpDone(
  c: Context,
  deps: Pick<AccountHttpDeps, "lineNumber">,
  code: string,
): Response | Promise<Response> {
  return c.html(signUpDonePage(signUpDoneFor(c, deps, code)));
}

/**
 * The session cookie's name for a site served at `baseUrl`. The __Host- prefix makes the browser
 * refuse the cookie unless it is Secure, has Path=/ and names no domain, so no other site under
 * the same name can set it.
 */
export function sessionCookieName(baseUrl: string): string {
  return /^https:\/\//i.test(baseUrl) ? "__Host-ambaron_session" : "ambaron_session";
}

/**
 * How every page behind a session reads it: the one cookie, looked up by the account service.
 * The Buying Pass's waitlist pages (src/http/pass-waitlist.ts) are handed this, so the cookie is
 * read one way only.
 */
export function sessionReader(
  account: Pick<Account, "session">,
  baseUrl: string,
): (c: Context) => Promise<Session | undefined> {
  const cookieName = sessionCookieName(baseUrl);
  return (c) => account.session(getCookie(c, cookieName));
}

/**
 * What clientAddress is told when the named header gives no usable address. The person running
 * the server has to learn that the header is the wrong one, but not from a line on every sign-up,
 * so each reader logs it at most once in UNREAD_ADDRESS_LOG_EVERY_MS.
 */
export function unreadAddressLogger(): () => void {
  let unreadLoggedAt: number | undefined;
  return () => {
    const at = Date.now();
    if (unreadLoggedAt === undefined || at - unreadLoggedAt >= UNREAD_ADDRESS_LOG_EVERY_MS) {
      unreadLoggedAt = at;
      console.warn(UNREAD_ADDRESS_LINE);
    }
  };
}

/** Adds the website's routes to the app. */
export function registerAccount(app: Hono, deps: AccountHttpDeps): void {
  const secure = /^https:\/\//i.test(deps.baseUrl);
  const buildCardPage = deps.cardPage ?? cardPage;
  const cookieName = sessionCookieName(deps.baseUrl);

  /**
   * The buyer's session the cookie names. Every account has a customer from the moment it is made,
   * so a session started by Google or a mailed code is a buyer's like a texted link's.
   */
  const sessionOf = sessionReader(deps.account, deps.baseUrl);

  /** The buyer's session for a route under /account, or a redirect to sign in. */
  const buyerOr = async (c: Context): Promise<Session | Response> => {
    const session = await sessionOf(c);
    if (session && deps.visited) {
      await deps.visited(session.customerId).catch((error: unknown) => {
        console.error(planRouteFailedLine("visited", error));
      });
    }
    return session ?? c.redirect("/signin", 303);
  };

  /** Whether the buyer may text Ambaron: what "One step left" is offered on. */
  const mayText = async (customerId: string): Promise<boolean> => {
    if (!deps.mayTextFor) {
      return false;
    }
    try {
      return await deps.mayTextFor(customerId);
    } catch (error) {
      // Not known: the step is not offered, and the page says nothing about texting.
      console.error(planRouteFailedLine("mayTextFor", error));
      return false;
    }
  };

  /** The session's cookie, set the one way: by the texted link's tap and by "Continue with Google". */
  const setSession = (c: Context, secret: string): void => {
    setCookie(c, cookieName, secret, {
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
      secure,
      maxAge: Math.floor(SESSION_LIFE_MS / 1000),
    });
  };

  const google = deps.google ?? GOOGLE_OFF;
  const forms = { google: google.enabled };
  /** Signing in by email: on only with a door that says so. */
  const mail = deps.email?.enabled === true ? deps.email : undefined;

  /** A typed sign-up that was accepted or held: "One step left", the waitlist's page, or the limit's page. */
  const answerSignUp = (
    c: Context,
    result: Exclude<SignUpResult, { ok: false; reason: "email" }>,
  ): Response | Promise<Response> => {
    if (result.ok) {
      return answerSignUpDone(c, deps, result.code);
    }
    if (result.reason === "full") {
      // Every place under the cap is taken: the address is on the waitlist (docs/signup-cap.md).
      return c.html(waitlistDocument(waitlistFullPage(result.stateToken)));
    }
    return c.html(signUpLimitPage(), 429);
  };

  const unread = unreadAddressLogger();

  // The pages' stylesheet is found now, so a missing file stops the start.
  signInStylesheet();
  for (const [path, back] of pathsOf(mail !== undefined)) {
    registerPagePath(app, path, "private", {
      baseUrl: deps.baseUrl,
      refused: () => refusedPage(back),
    });
  }
  // Registered as the card class for the record of every path's class; its headers are the private
  // class's, and only the card page's own answer below sets CARD_CSP.
  registerPagePath(app, CARD_PATH, "card", {
    baseUrl: deps.baseUrl,
    refused: () => refusedPage(PLAN_DONE),
  });

  // Signing in by email's own routes (src/http/email.ts), only while its door is on.
  const emailRoutes: EmailRoutes | undefined = mail
    ? registerEmail(app, {
        door: mail,
        account: deps.account,
        baseUrl: deps.baseUrl,
        secure,
        sessionOf,
        buyerOr,
        setSession,
        addressOf: (c) => clientAddress(c, deps.clientAddressHeader, unread),
      })
    : undefined;

  app.get("/signup", (c) => c.html(signUpForm(undefined, forms)));

  app.post("/signup", async (c) => {
    // The typed address is handed on and never logged or written into the answer.
    const typed = await formField(c, "email");
    if (emailRoutes) {
      // One step signs up a new address and signs in a known one: a code, mailed to it.
      return emailRoutes.ask(c, typed, () => signUpForm("email", forms));
    }
    const result = await deps.account.signUp(
      typed,
      clientAddress(c, deps.clientAddressHeader, unread),
    );
    if (!result.ok && result.reason === "email") {
      return c.html(signUpForm("email", forms), 400);
    }
    return answerSignUp(c, result);
  });

  // One fixed sentence above the form after a Google account's own session disconnected it
  // (GOOGLE_DISCONNECTED in src/http/google.ts): chosen by this exact query and nothing else, and
  // nothing of the query is written into the page. While signing in by email is on, its field is the
  // email address and the texted link has its own page (/signin/phone, src/http/email.ts).
  const signInForms = mail ? { ...forms, mail: true } : forms;
  app.get("/signin", (c) =>
    c.html(
      signInForm(
        c.req.query("google") === "disconnected"
          ? { ...signInForms, notice: "google_disconnected" }
          : signInForms,
      ),
    ),
  );

  app.post("/signin", async (c) => {
    if (emailRoutes) {
      // The typed address is handed on and never logged or written into the answer.
      const typed = await formField(c, "email");
      return emailRoutes.ask(c, typed, () => signInForm({ ...signInForms, problem: "email" }));
    }
    const phone = normaliseUsPhone(await formField(c, "phone"));
    if (phone !== undefined) {
      // Not waited for. The answer below is the same page, sent as fast, whether or not
      // the number is a customer's and whether or not anything was sent.
      deps.account.requestLink(phone);
    }
    return c.html(signInAskedPage());
  });

  app.get(`${SIGNIN_LINK_PATH}/:token`, async (c) =>
    (await deps.account.linkIsLive(c.req.param("token")))
      ? c.html(linkPage())
      : c.html(deadLinkPage(), 404),
  );

  app.post(`${SIGNIN_LINK_PATH}/:token`, async (c) => {
    const secret = await deps.account.redeemLink(c.req.param("token"));
    if (secret === undefined) {
      return c.html(deadLinkPage(), 404);
    }
    setSession(c, secret);
    return c.redirect("/account", 303);
  });

  /**
   * What a view of the account is drawn from, for the session's customer: what the buyer's own
   * scope holds (Account.settings), and only what the view shows of the two things read as the
   * owner. `billing` is what billing stored of the buyer's plan, which the Plan view shows; it
   * reaches no provider, and if it cannot be read the view still shows the plan as stored, with
   * nothing to press that needs the provider. `google` is the buyer's Google account, which the
   * Account view shows; if it cannot be read the view offers only the texted link, which is always
   * true, and nothing to press. A view that shows neither reads neither. Undefined when the
   * session's customer has no settings to read.
   */
  const viewOf = async (
    session: Session,
    route: string,
    reads: { billing?: true; google?: true },
  ): Promise<AccountView | undefined> => {
    const facts = await deps.account.settings(session.customerId);
    if (!facts) {
      return undefined;
    }
    let billing = BILLING_OFF;
    if (reads.billing) {
      try {
        billing = await deps.plans.planBilling(session.customerId);
      } catch (error) {
        console.error(planRouteFailedLine(route, error));
      }
    }
    let googleAccount: GoogleAccountView = { state: "off" };
    let byMail: AccountView["mail"];
    if (reads.google && mail) {
      // Every way in, in one read, while signing in by email is on. If it cannot be read the view
      // offers only the texted link and nothing to press, and says nothing is verified by a code.
      try {
        const ways = await deps.account.signInWaysOf(session.customerId);
        googleAccount = ways.google;
        byMail = { provedEmail: ways.provedEmail, signedInByEmail: session.via === "email" };
      } catch (error) {
        console.error(planRouteFailedLine(route, error));
      }
    } else if (reads.google && google.enabled) {
      try {
        googleAccount = await deps.account.googleAccountOf(session.customerId);
      } catch (error) {
        console.error(googleRouteFailedLine(route, error));
      }
    }
    return {
      ...facts,
      billing,
      ownerSales: deps.ownerSales === true,
      google: googleAccount,
      // "This browser" names the Google account when Google signed this browser in.
      signedInByGoogle: session.via === "google",
      ...(byMail ? { mail: byMail } : {}),
      // "Your data", last on the Account view, only while the page it links to is served.
      deleteOffered: deps.deletions !== undefined,
      formToken: session.formToken,
    };
  };

  // The Plan view. A buyer who may text and has no phone yet is offered "One step left" on it.
  app.get(PLAN_DONE, async (c) => {
    const session = await sessionOf(c);
    const view = session ? await viewOf(session, `GET ${PLAN_DONE}`, { billing: true }) : undefined;
    if (!session || !view) {
      return c.redirect("/signin", 303);
    }
    const phoneStep =
      view.maskedPhone === undefined && (await mayText(session.customerId)) ? true : undefined;
    return c.html(accountPage(phoneStep ? { ...view, phoneStep } : view));
  });

  // "One step left" for a buyer who may text and has no phone yet. Anyone else goes to the Plan view.
  app.get(PHONE_STEP_PATH, async (c) => {
    const session = await buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    if (!(await mayText(session.customerId))) {
      return c.redirect(PLAN_DONE, 303);
    }
    return phoneStepPage(c, session);
  });

  // The Account view. A Google account with no phone yet is sent to its one page, as from every
  // route under /account (buyerOr). It ends with "Your data" and its link to the page where a buyer
  // deletes their account, while that page is served (viewOf).
  app.get(DETAILS_PATH, async (c) => {
    const session = await buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    const view = await viewOf(session, `GET ${DETAILS_PATH}`, { google: true });
    return view ? c.html(accountDetailsPage(view)) : c.redirect("/signin", 303);
  });

  // The Privacy view.
  app.get(PRIVACY_PATH, async (c) => {
    const session = await buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    const view = await viewOf(session, `GET ${PRIVACY_PATH}`, {});
    return view ? c.html(accountPrivacyPage(view)) : c.redirect("/signin", 303);
  });

  /**
   * "One step left" for a signed-in buyer who may text and has no phone yet, with a code made for
   * this load of the page and named with this session, so that the phone's YES keeps this browser
   * signed in. A HEAD or a prefetch makes no code. Past the day's limit on codes, the page says so
   * and shows none. When the phone was tied a moment ago, or the session is a texted link's, the
   * Plan view.
   */
  const phoneStepPage = async (c: Context, session: Session): Promise<Response> => {
    if (c.req.method === "HEAD") {
      return c.body(null, 200);
    }
    if (isPrefetch(c)) {
      return c.body(null, 204);
    }
    const step = await deps.account.phoneStep(session.customerId, session.id);
    const via = session.via === "email" || session.via === "google" ? session.via : undefined;
    if (step === undefined || via === undefined) {
      return c.redirect(PLAN_DONE, 303);
    }
    // "Signed in as" for a session a mailed code started, "Signed in with Google as" for Google's.
    if ("limit" in step) {
      return c.html(googleCodeLimitPage({ email: step.email, formToken: session.formToken, via }));
    }
    return c.html(
      googlePhoneStepPage({
        ...signUpDoneFor(c, deps, step.code),
        email: step.email,
        formToken: session.formToken,
        via,
      }),
    );
  };

  /**
   * A POST of the plan's: a session, then the session's form token, then the work. The customer is
   * the session's: nothing in a form says whose plan. A throw in the work is answered with the
   * route's own panel for it (`thrown`), in fixed words: by then a request may have gone to the
   * provider, so it is never "nothing was sent" (the not-reached panel is for that outcome alone).
   */
  const planPost = (
    route: string,
    thrown: () => string,
    work: (c: Context, customerId: string) => Promise<Response>,
  ): ((c: Context) => Promise<Response>) => {
    return async (c) => {
      const session = await buyerOr(c);
      if (session instanceof Response) {
        return session;
      }
      if (!deps.account.formTokenMatches(session, await formField(c, "form"))) {
        return c.html(refusedPage(PLAN_DONE), 403);
      }
      try {
        return await work(c, session.customerId);
      } catch (error) {
        console.error(planRouteFailedLine(route, error));
        return c.html(thrown(), 502);
      }
    };
  };

  /** A cancel's or a resume's outcome as the buyer sees it. */
  const changed = (c: Context, outcome: PlanChangeOutcome): Response | Promise<Response> => {
    switch (outcome) {
      case "done":
      case "nothing_to_change":
      case "off":
        return c.redirect(PLAN_DONE, 303);
      case "refused":
        return c.html(refusedChangePage(), 409);
      case "not_reached":
        return c.html(notReachedPage(), 502);
      case "not_confirmed":
        return c.html(notConfirmedPage(), 502);
    }
  };

  app.post(
    "/account/plan/cancel",
    planPost("POST /account/plan/cancel", notConfirmedPage, async (c, customerId) =>
      changed(c, await deps.plans.cancelAtPeriodEnd(customerId)),
    ),
  );

  // The form of a subscription whose payment failed (past_due or unpaid): a renewing plan's cancel
  // never becomes a cancel at once, and this
  // one never a cancel at the period's end (PlanManagement.cancelNow).
  app.post(
    "/account/plan/cancel-now",
    planPost("POST /account/plan/cancel-now", notConfirmedPage, async (c, customerId) =>
      changed(c, await deps.plans.cancelNow(customerId)),
    ),
  );

  app.post(
    "/account/plan/resume",
    planPost("POST /account/plan/resume", notConfirmedPage, async (c, customerId) =>
      changed(c, await deps.plans.resume(customerId)),
    ),
  );

  // The Buying Pass's free quarter (docs/billing.md, "The free quarter with a Buying Pass"): one
  // button, for the session's own customer. The Plan view shows what became of it, so every outcome
  // that changed something, or found nothing to change, goes back there.
  app.post(
    "/account/plan/free-quarter",
    planPost("POST /account/plan/free-quarter", notConfirmedPage, async (c, customerId) => {
      const redeemed = await deps.plans.redeemCredit(customerId);
      switch (redeemed.kind) {
        case "granted":
        case "credited":
        case "none":
        case "plan_ending":
        case "card_first":
          return c.redirect(PLAN_DONE, 303);
        case "not_reached":
          return c.html(notReachedPage(), 502);
        case "not_confirmed":
          return c.html(notConfirmedPage(), 502);
      }
    }),
  );

  // A plan's checkout: the form names the plan and the term, read again here, and the customer is
  // the session's. Only while the owner plan is on sale; otherwise the form is never drawn and a
  // post is sent back to the Plan view.
  app.post(
    "/account/plan/checkout",
    planPost("POST /account/plan/checkout", checkoutFailedPage, async (c, customerId) => {
      const plan = readOwnerPlan(await formField(c, "plan"));
      const term = readPlanTerm(await formField(c, "term"));
      const settings = deps.planSettings;
      if (!deps.ownerSales || !plan || !term || !settings) {
        return c.redirect(PLAN_DONE, 303);
      }
      const view = await deps.account.settings(customerId);
      if (view?.plan.stored !== "free") {
        return c.redirect(PLAN_DONE, 303);
      }
      const checkout = await deps.plans.planCheckout(customerId, plan, term);
      switch (checkout.kind) {
        case "page": {
          // A link on a page of ours, never a redirect, and never logged: the address is Stripe's
          // page for this one checkout. The first payment's day is said as the Plan view says it.
          // The first payment's day is the checkout's own, as Stripe holds it for the session handed
          // out, never worked out here. Only the plan the grant covers waits for its end
          // (src/billing/service.ts); a larger plan during a grant is charged at once, and the
          // panel says so.
          const grantEnd = view.plan.grantEndsAt;
          const grantLive = grantEnd !== undefined && grantEnd.getTime() > view.now.getTime();
          const firstPaymentOn =
            checkout.firstPaymentAt === undefined
              ? undefined
              : planDate(checkout.firstPaymentAt, view.now, view.timezone);
          return c.html(
            checkoutPage(checkout.url, {
              name: planName(plan),
              priceDollars: planDollars(settings, plan, term),
              term,
              firstPaymentOn,
              chargedDuringGrant:
                plan !== "owner_small" && grantLive && firstPaymentOn === undefined,
              creditDollars:
                checkout.creditCents === undefined ? undefined : checkout.creditCents / 100,
            }),
          );
        }
        case "has_subscription":
        case "off":
          // A subscription the provider can still collect (one that gives a plan, a payment being
          // retried included, or one Stripe stopped retrying) is never sold a second time: the
          // plan block shows it.
          return c.redirect(PLAN_DONE, 303);
        case "failed":
          return c.html(checkoutFailedPage(), 502);
      }
    }),
  );

  // Where Stripe sends the buyer back from its checkout page. The plan is asked of the provider
  // now, so the account page shows the plan at once when it was paid for; the provider's own
  // delivery does the same, so an ask that fails here loses nothing.
  app.get("/account/plan/done", async (c) => {
    const session = await buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    try {
      await deps.plans.refresh(session.customerId);
    } catch (error) {
      console.error(planRouteFailedLine("GET /account/plan/done", error));
    }
    return c.redirect(PLAN_DONE, 303);
  });

  app.get(CARD_PATH, async (c) => {
    // Every answer of this path goes out with the private class's header, set by its middleware;
    // only the card page itself, at the end, is given the card class's. Hono routes a HEAD here as
    // a GET, and decodes an escaped spelling of the path before it routes: neither is the page.
    if (new URL(c.req.url).pathname !== CARD_PATH) {
      return c.redirect(CARD_PATH, 303);
    }
    const session = await buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    if (c.req.method === "HEAD") {
      // A HEAD carries no page, so no card set-up is made at the provider for it.
      return c.body(null, 200);
    }
    let setup: Awaited<ReturnType<PlanManagement["cardSetup"]>>;
    try {
      setup = await deps.plans.cardSetup(session.customerId);
    } catch (error) {
      console.error(planRouteFailedLine(`GET ${CARD_PATH}`, error));
      return c.html(cardSetupFailedPage(), 502);
    }
    switch (setup.kind) {
      case "ready": {
        // Built before the header is set: a throw while building is answered with the private
        // class's header, never the card class's.
        let page: string;
        try {
          page = buildCardPage({
            formToken: session.formToken,
            setupId: setup.setupId,
            clientSecret: setup.clientSecret,
            publishableKey: setup.publishableKey,
          });
        } catch (error) {
          console.error(planRouteFailedLine(`GET ${CARD_PATH}`, error));
          return c.html(cardSetupFailedPage(), 502);
        }
        c.header("Content-Security-Policy", CARD_CSP);
        return c.html(page);
      }
      case "saved":
        // A reload after Stripe took the card: the set-up was applied now.
        return c.html(cardChangedPage());
      case "pending":
        // Stripe is still confirming the last set-up, or it could not be applied now: no new one
        // was made, and Stripe's own delivery applies it.
        return c.html(cardNotConfirmedPage(), 502);
      case "no_subscription":
      case "off":
        return c.redirect(PLAN_DONE, 303);
      case "failed":
        return c.html(cardSetupFailedPage(), 502);
    }
  });

  app.post(
    "/account/card/done",
    planPost("POST /account/card/done", cardNotConfirmedPage, async (c, customerId) => {
      const setup = await formField(c, "setup");
      if (setup === undefined || !SETUP_ID_SHAPE.test(setup)) {
        return c.html(refusedPage(PLAN_DONE), 400);
      }
      switch (await deps.plans.applyCard(customerId, setup)) {
        case "changed":
          return c.html(cardChangedPage());
        case "not_finished":
        case "refused":
          return c.html(cardNotChangedPage(), 409);
        case "not_confirmed":
          // Also a set-up Stripe is still confirming: Stripe's own delivery applies it later.
          return c.html(cardNotConfirmedPage(), 502);
        case "off":
          return c.redirect(PLAN_DONE, 303);
      }
    }),
  );

  app.post("/account/improve", async (c) => {
    const session = await buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    const use = await formField(c, "use");
    if (
      !deps.account.formTokenMatches(session, await formField(c, "form")) ||
      (use !== "on" && use !== "off")
    ) {
      return c.html(refusedPage(PRIVACY_PATH), 403);
    }
    // The customer is the one the session names. Nothing in the form says whose switch.
    await deps.account.setImprovement(session.customerId, use === "on");
    return c.redirect(IMPROVE_DONE, 303);
  });

  const deletions = deps.deletions;
  if (deletions) {
    registerDelete(app, deps, deletions, { buyerOr, cookieName, secure });
  }

  // The Cars view and its forms (src/http/cars.ts), under the same sessions.
  if (deps.cars) {
    registerCars(app, { account: deps.account, cars: deps.cars, buyerOr });
  }

  // The search page and its forms (src/http/searches.ts), under the same sessions.
  if (deps.searches) {
    registerSearches(app, { account: deps.account, searches: deps.searches, buyerOr });
  }

  app.post(SIGNOUT_PATH, async (c) => {
    // Every session is a buyer's, and carries the form token of its own secret; signing out ends
    // that one session.
    const session = await sessionOf(c);
    if (!session) {
      return c.redirect("/", 303);
    }
    if (!deps.account.formTokenMatches(session, await formField(c, "form"))) {
      // Back to the Account view, where the form is (and "One step left" is reached from there).
      return c.html(refusedPage(DETAILS_PATH), 403);
    }
    await deps.account.signOut(getCookie(c, cookieName));
    deleteCookie(c, cookieName, { path: "/", secure });
    if (google.enabled) {
      // A Google flow this browser started ends with its session: its return finds no cookie.
      clearGoogleCookie(c, deps.baseUrl);
    }
    // A code this browser asked for ends with its session too: the code page finds no request.
    emailRoutes?.clear(c);
    return c.redirect("/", 303);
  });

  // "Continue with Google", with the session and its cookie shared from here.
  registerGoogle(app, {
    door: google,
    account: deps.account,
    baseUrl: deps.baseUrl,
    secure,
    sessionOf,
    setSession,
  });
}

/**
 * What the delete routes take from registerAccount: its read of the buyer's session, with where a
 * browser that has none goes instead (buyerOr), and its cookie.
 */
interface WebSession {
  buyerOr: (c: Context) => Promise<Session | Response>;
  cookieName: string;
  secure: boolean;
}

/**
 * "Delete my data" (docs/account.md, "Delete my data"; docs/deletion.md): the page before the button,
 * its form and the fresh sign-in, under the Account view: every refusal and every way back goes to
 * DETAILS_PATH. The customer is the session's and nobody else's. Deleting asks for
 * a session made in the last DELETE_FRESH_MS, at the page and again at the button, and for the typed
 * word. Every answer after the call is written from the function's answer alone: the function ends
 * every session of the buyer's, so the session is not read again, and the cookie is cleared.
 */
function registerDelete(
  app: Hono,
  deps: AccountHttpDeps,
  deletions: AccountDeletions,
  web: WebSession,
): void {
  const fresh = (session: Session) => deps.account.signedInWithin(session, DELETE_FRESH_MS);
  const signedOut = (c: Context) =>
    deleteCookie(c, web.cookieName, { path: "/", secure: web.secure });

  /**
   * The page before the button, in the account's frame, with who is signed in at the panel's foot
   * as every view has it: read in the buyer's own scope, for the session's customer. A wrong word
   * answers with the same page and 400.
   */
  const page = async (
    c: Context,
    session: Session,
    plan: Plan,
    wrongWord: boolean,
  ): Promise<Response> => {
    const who = await deps.account.settings(session.customerId);
    if (!who) {
      return c.redirect("/signin", 303);
    }
    return c.html(
      deletePage({
        formToken: session.formToken,
        plan,
        wrongWord,
        who: { email: who.email, maskedPhone: who.maskedPhone },
      }),
      wrongWord ? 400 : 200,
    );
  };

  /**
   * The panel for a session too old to delete with: a texted link for a buyer with a phone, and
   * for one with none (an account opened on the website alone) a sign-out, since such a buyer is
   * never texted.
   */
  const freshPanel = async (session: Session): Promise<string> => {
    const who = await deps.account.settings(session.customerId);
    return freshSignInPage(session.formToken, who?.maskedPhone !== undefined);
  };

  app.get(DELETE_PATH, async (c) => {
    const session = await web.buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    const standing = await deletions.check(session.customerId);
    if (!standing.allowed) {
      return standing.reason !== "not_found"
        ? c.html(deleteRefusedPage(refusalText(deletions, standing.reason)))
        : c.redirect("/signin", 303);
    }
    if (!fresh(session)) {
      return c.html(await freshPanel(session));
    }
    return page(c, session, standing.plan, false);
  });

  // A new sign-in link for a session too old to delete with: counted with the buyer's own links in
  // the chat, so the public form cannot use them up. It lands on /account, as every sign-in does.
  app.post(DELETE_SIGN_IN_PATH, async (c) => {
    // The whole form before the session, as for the delete form below: a sender that holds its
    // body back cannot keep a session read before a sign-out alive past it.
    const posted = await postedForm(c);
    const session = await web.buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    if (!deps.account.formTokenMatches(session, fieldOf(posted, "form"))) {
      return c.html(refusedPage(DETAILS_PATH), 403);
    }
    // Only the panel's own case asks for a link: a session too old to delete with, of a buyer the
    // deletion allows. Any other is sent to the page, which answers as it would on a GET, so no
    // link of the buyer's hour is spent where the page would not have offered one.
    if (fresh(session) || !(await deletions.check(session.customerId)).allowed) {
      return c.redirect(DELETE_PATH, 303);
    }
    let sent: Awaited<ReturnType<Account["deleteSignIn"]>>;
    try {
      sent = await deps.account.deleteSignIn(session.customerId);
    } catch (error) {
      console.error(planRouteFailedLine(`POST ${DELETE_SIGN_IN_PATH}`, error));
      return c.html(linkFailedPage(), 503);
    }
    switch (sent) {
      case "sent":
        return c.html(linkOnItsWayPage());
      case "not_sent":
        return c.html(linkNotSentPage(), 502);
      case "limit":
        return c.html(linkLimitPage(), 429);
      case "not_found":
        return c.redirect("/signin", 303);
      case "no_phone":
        // No phone to text a link to: the page's own panel says how to sign in again.
        return c.redirect(DELETE_PATH, 303);
    }
  });

  app.post(DELETE_PATH, async (c) => {
    // The whole form is read first, and the session only after it. Reading the body waits on the
    // sender, who can hold it back for as long as they like: a session read before that wait
    // could be ended meanwhile (a sign-out in another tab) and still be used to delete. From the
    // session's read to the call below, nothing waits on the sender.
    const posted = await postedForm(c);
    const session = await web.buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    if (!deps.account.formTokenMatches(session, fieldOf(posted, "form"))) {
      return c.html(refusedPage(DETAILS_PATH), 403);
    }
    if (!fresh(session)) {
      return c.html(await freshPanel(session), 403);
    }
    // The one word, trimmed and in any case. Anything else deletes nothing and shows the page again.
    if (fieldOf(posted, "confirm")?.trim().toLowerCase() !== DELETE_WORD) {
      const standing = await deletions.check(session.customerId);
      if (!standing.allowed) {
        return standing.reason !== "not_found"
          ? c.html(deleteRefusedPage(refusalText(deletions, standing.reason)), 409)
          : c.redirect("/signin", 303);
      }
      return page(c, session, standing.plan, true);
    }
    // From here on the session is not read again: the function ends every one of the buyer's.
    let answer: Awaited<ReturnType<AccountDeletions["deleteBuyer"]>>;
    try {
      answer = await deletions.deleteBuyer(session.customerId);
    } catch (error) {
      // A failure at the door: its transaction rolled back, so nothing changed and the buyer is
      // still signed in.
      console.error(planRouteFailedLine(`POST ${DELETE_PATH}`, error));
      return c.html(deleteFailedPage(), 503);
    }
    switch (answer.status) {
      case "deleted":
      case "not_found":
        // not_found: a second press in another tab, after the first deleted the buyer.
        signedOut(c);
        return c.html(deletedPage("deleted"));
      case "started":
        signedOut(c);
        return c.html(deletedPage("under_way"));
      case "refused":
        return c.html(deleteRefusedPage(refusalText(deletions, answer.reason)), 409);
    }
  });
}
