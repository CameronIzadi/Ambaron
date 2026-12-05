// The routes behind a dealer's three links (docs/dealers.md, "The invite and confirmation pages"
// and "The stop link"): GET and POST /dealer-invite/<token>, /dealer-confirm/<token> and
// /dealer-stop/<token>. They are private pages (src/site/policy.ts): no script, no-store, no
// referrer, and a form posted from another site is refused, but on the stop link's path, whose
// token is its authority. The token is in the address and nowhere else: it is handed to the directory's
// functions and never logged or written into a page, and the app's error handler logs the route as
// registered (":token"), never the path as requested.
//
// Only the confirmation page's POST confirms: a mail scanner opens links, so its GET shows a button
// and calls nothing. Opening an invite reads it and uses nothing up.

import type { Context, Hono } from "hono";
import { DEALER_CONFIRM_PATH, DEALER_INVITE_PATH } from "../dealers/directory.js";
import {
  confirmedPage,
  confirmPage,
  DEALER_ADDRESS_MAX,
  DEALER_PERSON_MAX,
  deadDealerLinkPage,
  dealerRefusedPage,
  inviteAcceptedPage,
  invitePage,
  stopPage,
  stoppedPage,
} from "../dealers/invite-pages.js";
import { DEALER_STOP_PATH } from "../dealers/stop-link.js";
import { registerPagePath } from "../site/policy.js";

/** The three functions the pages call, bound to the app's database and settings (Ambaron.dealerInvitePage). */
export interface DealerPagesDeps {
  readDealerInvite: (
    token: string,
  ) => Promise<{ status: "valid"; dealershipName: string } | { status: "invalid" }>;
  acceptDealerInvite: (input: {
    token: string;
    designatedAddress: string;
    agreedByName: string;
    agreedByRole: string;
    evidence: string;
  }) => Promise<
    { status: "accepted" } | { status: "invalid" } | { status: "refused"; reason: string }
  >;
  confirmDealerAddress: (
    token: string,
  ) => Promise<{ status: "confirmed"; dealershipName: string } | { status: "invalid" }>;
  /** The press of a stop link: "stopped" once the dealer's no is recorded, else "invalid". */
  stopDealer: (token: string) => Promise<"stopped" | "invalid">;
}

/** The fields of the invite form, in the order the page shows them. */
const FIELDS = ["address", "name", "role"] as const;

/** One field of the posted form as received, or empty when it is missing or not a string. */
function received(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  return typeof value === "string" ? value : "";
}

/** A person's name or role, trimmed and held to the field's length. */
function personField(value: string): string {
  return Array.from(value.trim()).slice(0, DEALER_PERSON_MAX).join("");
}

/**
 * The address, trimmed. One longer than an address may be is passed on as nothing, never cut, so
 * that cutting it cannot make another address: the directory then refuses it in its own words.
 */
function addressField(value: string): string {
  const address = value.trim();
  return address.length > DEALER_ADDRESS_MAX ? "" : address;
}

async function formBody(c: Context): Promise<Record<string, unknown>> {
  return c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
}

/** Adds the two links' pages to the app. */
export function registerDealerPages(app: Hono, deps: DealerPagesDeps & { baseUrl: string }): void {
  // Built once: each is the same bytes for every request.
  const dead = deadDealerLinkPage();
  const confirm = confirmPage();
  const policy = { baseUrl: deps.baseUrl, refused: dealerRefusedPage };
  const invitePath = `${DEALER_INVITE_PATH}:token`;
  const confirmPath = `${DEALER_CONFIRM_PATH}:token`;

  const stop = stopPage();
  const stopped = stoppedPage();
  const stopPath = `${DEALER_STOP_PATH}:token`;

  registerPagePath(app, `${DEALER_INVITE_PATH}*`, "private", policy);
  registerPagePath(app, `${DEALER_CONFIRM_PATH}*`, "private", policy);
  registerPagePath(app, `${DEALER_STOP_PATH}*`, "private", { ...policy, postsFromAnySite: true });

  app.get(invitePath, async (c) => {
    const invite = await deps.readDealerInvite(c.req.param("token"));
    return invite.status === "valid"
      ? c.html(invitePage(invite.dealershipName))
      : c.html(dead, 404);
  });

  app.post(invitePath, async (c) => {
    const token = c.req.param("token");
    const body = await formBody(c);
    const typed = {
      address: received(body, "address"),
      name: received(body, "name"),
      role: received(body, "role"),
    };
    const outcome = await deps.acceptDealerInvite({
      token,
      designatedAddress: addressField(typed.address),
      agreedByName: personField(typed.name),
      agreedByRole: personField(typed.role),
      // The submitted fields as the page received them, one to a line. The directory cleans and
      // caps it before it keeps it.
      evidence: FIELDS.map((name) => `${name}=${typed[name]}`).join("\n"),
    });
    if (outcome.status === "accepted") {
      return c.html(inviteAcceptedPage(typed.address.trim().toLowerCase()));
    }
    if (outcome.status === "refused") {
      // The invite is not used up: the form again, with its own words and what was typed. The
      // dealership's name is read again, so a link replaced meanwhile gets the dead page.
      const invite = await deps.readDealerInvite(token);
      if (invite.status !== "valid") {
        return c.html(dead, 404);
      }
      const shown = {
        address: typed.address.slice(0, DEALER_ADDRESS_MAX),
        name: personField(typed.name),
        role: personField(typed.role),
      };
      return c.html(invitePage(invite.dealershipName, shown, outcome.reason), 400);
    }
    return c.html(dead, 404);
  });

  // Confirms nothing, and reads nothing: it cannot tell a live link from a dead one, so every link
  // gets the same button.
  app.get(confirmPath, (c) => c.html(confirm));

  app.post(confirmPath, async (c) => {
    const confirmed = await deps.confirmDealerAddress(c.req.param("token"));
    return confirmed.status === "confirmed"
      ? c.html(confirmedPage(confirmed.dealershipName))
      : c.html(dead, 404);
  });

  // The stop link (docs/dealers.md, "The stop link"). Its GET stops nothing and reads nothing of
  // the token: every link gets the same button. Its POST is the one way a no is recorded, from the
  // button and from a mail program's one-click POST (RFC 8058) alike, which comes from another
  // site with no cookie: so this path alone takes a POST from any site, and the token's mac is its
  // authority. The body is not read. The answer is 200 with the page, never a redirect.
  app.get(stopPath, (c) => c.html(stop));
  app.post(stopPath, async (c) => {
    const outcome = await deps.stopDealer(c.req.param("token"));
    return outcome === "stopped" ? c.html(stopped) : c.html(dead, 404);
  });

  // Anything else under each path (no token, or more after it) is a link that does not work.
  for (const path of [
    `${DEALER_INVITE_PATH}*`,
    `${DEALER_CONFIRM_PATH}*`,
    `${DEALER_STOP_PATH}*`,
  ]) {
    app.on(["GET", "POST"], path, (c) => c.html(dead, 404));
  }
}
