// The door the website's routes reach signing in by email through (src/account/email-types.ts;
// docs/account.md, "Signing in by email"): the email cookie that binds a code to the browser that
// asked for it, the one mail for each code, and the account's side, which src/account/service.ts
// holds. Off unless BUYER_MAIL is set: then there is no mail sender, `enabled` is false, and
// nothing asked of the door changes anything.
//
// Logged: one fixed line for a withheld request, a refused mail and a mail whose outcome is not
// known, with the limit's name or the provider's status and our numeric code. Never an address, a
// code, a cookie or the network address.

import { z } from "zod";
import type { Clock } from "../core/clock.js";
import type { Vault } from "../secrets/vault.js";
import { type BuyerMail, type BuyerMailOutcome, signInCodeMail } from "./buyer-mail.js";
import type {
  EmailAsked,
  EmailDoor,
  EmailIntent,
  EmailPending,
  EmailRedeemed,
} from "./email-types.js";
import type { GoogleConnectSession } from "./google-types.js";
import type { Account } from "./service.js";
import { cleanSignUpEmail } from "./signups.js";

/**
 * How long the email cookie is good for: fifteen minutes, longer than a code's ten, so that a code
 * asked for again late in a cookie's life still has the page to be typed on (the design, section 2).
 */
export const EMAIL_COOKIE_LIFE_MS = 15 * 60_000;

/**
 * The email cookie's name: `__Host-ambaron_email` when the site is https, which the browser holds
 * to Secure, Path=/ and no domain, and `ambaron_email` on plain http, as the session's and the
 * Google flow's cookies are named. The routes set it HttpOnly, SameSite=Lax, Path=/, Secure on
 * https, for EMAIL_COOKIE_LIFE_MS, and clear it with the same attributes when a code is redeemed
 * and on sign-out.
 */
export function emailCookieName(baseUrl: string): string {
  return /^https:\/\//i.test(baseUrl) ? "__Host-ambaron_email" : "ambaron_email";
}

/** Ties a sealed value to this cookie, so nothing else the vault sealed can stand in for it. */
const PURPOSE = "ambaron email code request";

/** The most of the cookie's value that is opened at all. A real one is a few hundred characters. */
const COOKIE_MAX = 2000;

const CookieContents = z.strictObject({
  p: z.literal(PURPOSE),
  /** The request's row in email_codes. */
  id: z.uuid(),
  /** The address the code went to, as cleaned: what the code page shows. */
  email: z.string().min(3).max(254),
  intent: z.enum(["signin", "verify"]),
  /** For verify, the buyer and the session row that asked: only that session may finish it. */
  customerId: z.uuid().nullable(),
  sessionId: z.uuid().nullable(),
  until: z.number().int(),
});
type Contents = z.infer<typeof CookieContents>;

export interface EmailDoorDeps {
  account: Account;
  vault: Vault;
  clock: Clock;
  /** The mail sender; undefined when BUYER_MAIL is off, and then the door is off. */
  mail: BuyerMail | undefined;
  /** BUYER_MAIL_DAILY_MAX. */
  dailyMax: number;
  /** Where the fixed lines go. */
  log?: ((line: string) => void) | undefined;
}

/** The door: on when a mail sender is given, off otherwise (EmailDoor's `enabled`). */
export function emailDoor(deps: EmailDoorDeps): EmailDoor {
  const log = deps.log ?? ((line: string) => console.warn(line));
  const { account, vault, clock, mail } = deps;

  const seal = (contents: Omit<Contents, "p" | "until">): string =>
    vault.seal(
      JSON.stringify({
        p: PURPOSE,
        ...contents,
        until: clock.now().getTime() + EMAIL_COOKIE_LIFE_MS,
      } satisfies Contents),
    );

  const open = (sealed: string | undefined): Contents | undefined => {
    if (sealed === undefined || sealed.length === 0 || sealed.length > COOKIE_MAX) {
      return undefined;
    }
    let contents: Contents;
    try {
      const parsed = CookieContents.safeParse(JSON.parse(vault.open(sealed)));
      if (!parsed.success) {
        return undefined;
      }
      contents = parsed.data;
    } catch {
      return undefined;
    }
    const verify = contents.intent === "verify";
    if (verify !== (contents.customerId !== null) || verify !== (contents.sessionId !== null)) {
      return undefined;
    }
    if (contents.until <= clock.now().getTime()) {
      return undefined;
    }
    return contents;
  };

  const sameSession = (contents: Contents, session: GoogleConnectSession | undefined): boolean =>
    session !== undefined &&
    contents.customerId === session.customerId &&
    contents.sessionId === session.sessionId;

  /**
   * The one request for one code's mail, made after its row was committed, never again. It goes to
   * the address folded to lower case, the form the account is found by (`addressKey` in
   * service.ts, `email_key` here), and never to the address as typed: on a mail host that tells
   * `Smith@` from `smith@`, a code mailed to one would otherwise open the other's account. So the
   * code proves the very key it opens. Supabase, Auth0 and Firebase lower-case every address too.
   */
  const send = async (id: string, typed: string, code: string): Promise<void> => {
    if (!mail) {
      return;
    }
    const to = typed.toLowerCase();
    let outcome: BuyerMailOutcome;
    try {
      outcome = await mail.send({ to, ...signInCodeMail(code) });
    } catch {
      // The seam says a sender never throws; one that did may have sent all the same.
      outcome = { status: "unknown" };
    }
    if (outcome.status === "failed") {
      log(
        `email sign-in: the mail provider refused a code's mail: HTTP ${outcome.httpStatus}, code ${outcome.code}`,
      );
    } else if (outcome.status === "unknown") {
      log("email sign-in: a code's mail has an outcome that is not known, and is not sent again");
    }
    await account.emailCodeMailed(id, outcome);
  };

  /**
   * Stores a request and mails its code, or keeps the browser's own cookie when a limit withheld
   * the mail and that cookie still names an open request for the same address, intent and session.
   */
  const request = async (input: {
    email: string;
    intent: EmailIntent;
    session: GoogleConnectSession | undefined;
    address: string | undefined;
    cookie: string | undefined;
  }): Promise<EmailAsked> => {
    const stored = await account.askEmailCode({
      email: input.email,
      intent: input.intent,
      address: input.address,
      dailyMax: deps.dailyMax,
    });
    if (stored.kind === "withheld") {
      log(`email sign-in: a request for a code was withheld by a limit: ${stored.limit}`);
      const held = open(input.cookie);
      if (
        held !== undefined &&
        held.email.toLowerCase() === input.email.toLowerCase() &&
        held.intent === input.intent &&
        (input.intent === "signin" || sameSession(held, input.session)) &&
        (await account.emailRequestOpen(held.id))
      ) {
        return { kind: "asked", cookie: input.cookie as string };
      }
    } else {
      await send(stored.id, input.email, stored.code);
    }
    return {
      kind: "asked",
      cookie: seal({
        id: stored.id,
        email: input.email,
        intent: input.intent,
        customerId: input.session?.customerId ?? null,
        sessionId: input.session?.sessionId ?? null,
      }),
    };
  };

  return {
    enabled: mail !== undefined,

    ask: async (input) => {
      if (input.intent === "signin") {
        const email = cleanSignUpEmail(input.email);
        if (!mail || email === undefined) {
          return { kind: "not_an_address" };
        }
        return request({
          email,
          intent: "signin",
          session: undefined,
          address: input.address,
          cookie: input.cookie,
        });
      }
      if (!mail) {
        return { kind: "no_address" };
      }
      const facts = await account.settings(input.session.customerId);
      const email = cleanSignUpEmail(facts?.email);
      if (email === undefined) {
        return { kind: "no_address" };
      }
      return request({
        email,
        intent: "verify",
        session: input.session,
        address: input.address,
        cookie: input.cookie,
      });
    },

    pending: async (cookie): Promise<EmailPending | undefined> => {
      const contents = mail ? open(cookie) : undefined;
      if (!contents || !(await account.emailRequestOpen(contents.id))) {
        return undefined;
      }
      return { email: contents.email, intent: contents.intent };
    },

    again: async (input) => {
      const contents = mail ? open(input.cookie) : undefined;
      if (!contents) {
        return { kind: "over" };
      }
      if (contents.intent === "verify" && !sameSession(contents, input.session)) {
        return { kind: "over" };
      }
      const session =
        contents.intent === "verify" && contents.customerId !== null && contents.sessionId !== null
          ? { customerId: contents.customerId, sessionId: contents.sessionId }
          : undefined;
      return request({
        email: contents.email,
        intent: contents.intent,
        session,
        address: input.address,
        cookie: input.cookie,
      });
    },

    redeem: async (input): Promise<EmailRedeemed> => {
      const contents = mail ? open(input.cookie) : undefined;
      if (!contents) {
        return { kind: "over" };
      }
      if (contents.intent === "signin") {
        return account.redeemEmailCode({ intent: "signin", id: contents.id, typed: input.code });
      }
      if (
        !sameSession(contents, input.session) ||
        contents.customerId === null ||
        contents.sessionId === null
      ) {
        return { kind: "over" };
      }
      return account.redeemEmailCode({
        intent: "verify",
        id: contents.id,
        typed: input.code,
        session: { customerId: contents.customerId, sessionId: contents.sessionId },
      });
    },
  };
}
