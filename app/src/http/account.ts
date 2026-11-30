// The routes of the website: the start page, signing up, signing in and the buyer's settings.
// docs/account.md is the contract. The pages are strings from src/account/pages.ts, and
// everything that touches the database is in src/account/service.ts.

import { BlockList, isIP } from "node:net";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import {
  accountPage,
  deadLinkPage,
  linkPage,
  refusedPage,
  signInAskedPage,
  signInForm,
  signUpDonePage,
  signUpForm,
  signUpLimitPage,
  startPage,
} from "../account/pages.js";
import { normaliseUsPhone } from "../account/phone.js";
import { signUpQrContent } from "../account/qr.js";
import {
  type Account,
  SESSION_LIFE_MS,
  type Session,
  SIGNIN_LINK_PATH,
} from "../account/service.js";
import { signUpText } from "../account/signups.js";

export interface AccountHttpDeps {
  account: Account;
  /** Where the pages are served. The cookie is Secure exactly when this is https. */
  baseUrl: string;
  /** The number of the line the buyer texts. Absent when texting is a stand-in. */
  lineNumber?: string | undefined;
  /** The header a proxy in front of the server writes the visitor's address into, if any. */
  clientAddressHeader?: string | undefined;
}

export const PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

/** Every path the website answers on. The headers below are set for all of them. */
const PATHS = [
  "/",
  "/signup",
  "/signin",
  `${SIGNIN_LINK_PATH}/*`,
  "/account",
  "/account/*",
  "/signout",
];

/** A form here is a few short fields. Anything larger is turned away before it is read. */
const MAX_FORM_BYTES = 8 * 1024;

/** The whole answer to a form that is larger than that. Fixed words. */
const FORM_TOO_LARGE = "That form is too large.";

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
function clientAddress(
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

/**
 * Whether a POST came from one of these pages and not from another site. The browser's
 * own word for it is Sec-Fetch-Site, which a page cannot set or change. Origin is read
 * only when that header is missing, as on an older browser, and a missing or "null"
 * Origin is let through: these pages send Referrer-Policy: no-referrer, and under it a
 * browser writes "null" as the Origin of a form it posts to its own site.
 */
function fromThisSite(c: Context, baseUrl: string): boolean {
  const site = c.req.header("sec-fetch-site");
  if (site !== undefined) {
    return site === "same-origin" || site === "none";
  }
  const origin = c.req.header("origin");
  if (origin === undefined || origin === "null") {
    return true;
  }
  try {
    return origin === new URL(baseUrl).origin || new URL(origin).host === c.req.header("host");
  } catch {
    return false;
  }
}

/** One named field of a posted form, when it is a plain string. */
async function formField(c: Context, name: string): Promise<string | undefined> {
  const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
  const value = body[name];
  return typeof value === "string" ? value : undefined;
}

/** Adds the website's routes to the app. */
export function registerAccount(app: Hono, deps: AccountHttpDeps): void {
  const secure = /^https:\/\//i.test(deps.baseUrl);
  // The __Host- prefix makes the browser refuse the cookie unless it is Secure, has
  // Path=/ and names no domain, so no other site under the same name can set it.
  const cookieName = secure ? "__Host-ambaron_session" : "ambaron_session";

  const sessionOf = (c: Context): Promise<Session | undefined> =>
    deps.account.session(getCookie(c, cookieName));

  // The person running the server has to learn that the header is the wrong one, but not
  // from a line on every sign-up.
  let unreadLoggedAt: number | undefined;
  const unread = () => {
    const at = Date.now();
    if (unreadLoggedAt === undefined || at - unreadLoggedAt >= UNREAD_ADDRESS_LOG_EVERY_MS) {
      unreadLoggedAt = at;
      console.warn(UNREAD_ADDRESS_LINE);
    }
  };

  for (const path of PATHS) {
    // Set before a handler runs, so that an answer the app's error handler makes for one
    // of these pages carries the same headers as the page would have.
    app.use(path, async (c, next) => {
      c.header("Content-Security-Policy", PAGE_CSP);
      c.header("X-Content-Type-Options", "nosniff");
      c.header("Referrer-Policy", "no-referrer");
      if (c.req.path !== "/") {
        // Everything but the start page is a form, an answer to one, or behind a link or
        // a session. None of it should be kept by a browser or anything in between.
        c.header("Cache-Control", "no-store");
      }
      if (c.req.method === "POST" && !fromThisSite(c, deps.baseUrl)) {
        return c.html(refusedPage(), 403);
      }
      await next();
    });
    app.post(
      path,
      bodyLimit({
        maxSize: MAX_FORM_BYTES,
        // An answer made here goes out through this request's own context, so it carries
        // the headers set above. The limit's own answer is a bare response without them.
        onError: (c) => c.text(FORM_TOO_LARGE, 413),
      }),
    );
  }

  app.get("/", (c) => c.html(startPage()));

  app.get("/signup", (c) => c.html(signUpForm()));

  app.post("/signup", async (c) => {
    // The typed address is handed on and never logged or written into the answer.
    const typed = await formField(c, "email");
    const result = await deps.account.signUp(
      typed,
      clientAddress(c, deps.clientAddressHeader, unread),
    );
    if (!result.ok) {
      return result.reason === "email"
        ? c.html(signUpForm("email"), 400)
        : c.html(signUpLimitPage(), 429);
    }
    const text = signUpText(result.code);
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
    return c.html(signUpDonePage({ text, line, onPhone }));
  });

  app.get("/signin", (c) => c.html(signInForm()));

  app.post("/signin", async (c) => {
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
    setCookie(c, cookieName, secret, {
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
      secure,
      maxAge: Math.floor(SESSION_LIFE_MS / 1000),
    });
    return c.redirect("/account", 303);
  });

  app.get("/account", async (c) => {
    const session = await sessionOf(c);
    const view = session ? await deps.account.settings(session.customerId) : undefined;
    if (!session || !view) {
      return c.redirect("/signin", 303);
    }
    return c.html(accountPage({ ...view, formToken: session.formToken }));
  });

  app.post("/account/improve", async (c) => {
    const session = await sessionOf(c);
    if (!session) {
      return c.redirect("/signin", 303);
    }
    const use = await formField(c, "use");
    if (
      !deps.account.formTokenMatches(session, await formField(c, "form")) ||
      (use !== "on" && use !== "off")
    ) {
      return c.html(refusedPage(), 403);
    }
    // The customer is the one the session names. Nothing in the form says whose switch.
    await deps.account.setImprovement(session.customerId, use === "on");
    return c.redirect("/account", 303);
  });

  app.post("/signout", async (c) => {
    const session = await sessionOf(c);
    if (!session) {
      return c.redirect("/", 303);
    }
    if (!deps.account.formTokenMatches(session, await formField(c, "form"))) {
      return c.html(refusedPage(), 403);
    }
    await deps.account.signOut(getCookie(c, cookieName));
    deleteCookie(c, cookieName, { path: "/", secure });
    return c.redirect("/", 303);
  });
}
