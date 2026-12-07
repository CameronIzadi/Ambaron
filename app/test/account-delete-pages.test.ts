// The pages of "Delete my data" (src/account/delete-pages.ts): the page before the button, the
// Account view's block that links to it, and the panels its routes answer with, each drawn here
// from its function alone and held to the private pages' rules (src/site/policy.ts): no script, no
// style, nothing from another site, every value escaped, and every way back to the Account view.
// The routes that serve them are in test/account-delete.test.ts.

import { describe, expect, it } from "vitest";
import {
  DELETE_BLOCK_SENTENCE,
  DELETE_FAILED_SENTENCE,
  DELETE_HAPPENS_CLOSED,
  DELETE_HAPPENS_FREE,
  DELETE_HAPPENS_PAID,
  DELETE_HAPPENS_ROWS,
  DELETE_LEAD,
  DELETE_PATH,
  DELETE_SIGN_IN_PATH,
  DELETE_WRONG_WORD,
  DELETED_SENTENCE,
  DELETING_SENTENCE,
  deleteBlock,
  deletedPage,
  deleteFailedPage,
  deletePage,
  deleteRefusedPage,
  FRESH_SIGN_IN_SENTENCE,
  freshSignInPage,
  LINK_FAILED_SENTENCE,
  LINK_LIMIT_SENTENCE,
  LINK_NOT_SENT_SENTENCE,
  LINK_ON_ITS_WAY_SENTENCE,
  linkFailedPage,
  linkLimitPage,
  linkNotSentPage,
  linkOnItsWayPage,
} from "../src/account/delete-pages.js";
import { escapeHtml } from "../src/site/html.js";

const ACCOUNT_VIEW = "/account/details";
const TOKEN = "f".repeat(64);
// No space before "onerror", so the escaped text does not itself read as an event attribute.
const NASTY = `<script>alert("x")</script>'&"><img/src=x/onerror=y>`;
const ESCAPED = escapeHtml(NASTY);

/** The panels for a signed-in buyer, each with its heading and sentence. */
const PANELS: readonly { name: string; html: string; heading: string; sentence: string }[] = [
  {
    name: "refused",
    html: deleteRefusedPage("A sentence of the pass's own."),
    heading: "Delete my data",
    sentence: "A sentence of the pass&#39;s own.",
  },
  {
    name: "fresh sign-in",
    html: freshSignInPage(TOKEN),
    heading: "Sign in again to do this",
    sentence: FRESH_SIGN_IN_SENTENCE,
  },
  {
    name: "link on its way",
    html: linkOnItsWayPage(),
    heading: "Check your texts",
    sentence: LINK_ON_ITS_WAY_SENTENCE,
  },
  {
    name: "link not sent",
    html: linkNotSentPage(),
    heading: "The text was not sent",
    sentence: LINK_NOT_SENT_SENTENCE,
  },
  {
    name: "link limit",
    html: linkLimitPage(),
    heading: "Try again later",
    sentence: LINK_LIMIT_SENTENCE,
  },
  {
    name: "link failed",
    html: linkFailedPage(),
    heading: "No link yet",
    sentence: LINK_FAILED_SENTENCE,
  },
  {
    name: "delete failed",
    html: deleteFailedPage(),
    heading: "Nothing was deleted",
    sentence: DELETE_FAILED_SENTENCE,
  },
];

/** Every whole page the file builds, with the inputs it takes, hostile where it takes one. */
function everyPage(): { name: string; html: string }[] {
  return [
    {
      name: "delete page",
      html: deletePage({
        formToken: NASTY,
        plan: "owner_small",
        wrongWord: true,
        who: { email: `${NASTY}@example.com`, maskedPhone: NASTY },
      }),
    },
    { name: "delete page, free", html: deletePage({ formToken: TOKEN, plan: "free" }) },
    { name: "refused, hostile", html: deleteRefusedPage(NASTY) },
    { name: "fresh sign-in, hostile", html: freshSignInPage(NASTY) },
    ...PANELS.map(({ name, html }) => ({ name, html })),
    { name: "deleted", html: deletedPage("deleted") },
    { name: "under way", html: deletedPage("under_way") },
  ];
}

/** The account's list of views in a page, when the page stands in the frame. */
function accountList(html: string): string | undefined {
  const start = html.indexOf('<nav class="kt-account__nav" aria-label="Your account">');
  return start === -1 ? undefined : html.slice(start, html.indexOf("</nav>", start));
}

/** The panel's card, where its heading, sentence and buttons are. */
function panelCard(html: string): string {
  const start = html.indexOf('<div class="kt-signin__card">');
  expect(start).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf("</section>", start));
}

describe("every page of Delete my data", () => {
  it("has no script, no style element and no style attribute", () => {
    for (const { name, html } of everyPage()) {
      expect(html, name).toMatch(/^<!doctype html>/i);
      expect(html, name).not.toMatch(/<script|<style|\sstyle=|\son[a-z]+=/i);
    }
    expect(deleteBlock()).not.toMatch(/<script|<style|\sstyle=|\son[a-z]+=/i);
  });

  it("loads nothing from another host: every address is a path of the app's own", () => {
    for (const { name, html } of [...everyPage(), { name: "block", html: deleteBlock() }]) {
      const addresses = [...html.matchAll(/\s(?:href|src|action|srcset)="([^"]*)"/g)].map((match) =>
        String(match[1]),
      );
      expect(addresses.length, name).toBeGreaterThan(0);
      for (const address of addresses) {
        expect(address, name).toMatch(/^\/(?!\/)/);
      }
      expect(html, name).not.toMatch(/https?:|\/\/|url\(/i);
    }
  });

  it("escapes every value it is given: the form token, who is signed in and the refusal's sentence", () => {
    for (const { name, html } of everyPage()) {
      expect(html, name).not.toContain("<script");
      expect(html, name).not.toContain("<img/src");
      expect(html, name).not.toContain('alert("x")');
    }
    const page = deletePage({
      formToken: NASTY,
      plan: "owner_household",
      who: { email: `${NASTY}@example.com`, maskedPhone: NASTY },
    });
    expect(page).toContain(`<input type="hidden" name="form" value="${ESCAPED}">`);
    expect(page).toContain(
      `<p class="kt-account__mename"><span class="kt-account__email">${ESCAPED}<wbr>@example.com</span></p>`,
    );
    expect(page).toContain(`<span class="kt-account__mono">${ESCAPED}</span>`);
    expect(deleteRefusedPage(NASTY)).toContain(`<p class="kt-signin__lead">${ESCAPED}</p>`);
    expect(freshSignInPage(NASTY)).toContain(
      `<input type="hidden" name="form" value="${ESCAPED}">`,
    );
  });
});

describe("the page before the button", () => {
  it("stands in the account's frame with Back to the Account view, and marks no item of the list", () => {
    for (const who of [undefined, { email: "name@example.com", maskedPhone: "+*******0142" }]) {
      const html = deletePage({ formToken: TOKEN, plan: "free", who });
      expect(html).toContain("<title>Delete my data | Ambaron</title>");
      const list = accountList(html);
      expect(list).toBeDefined();
      expect(list).toContain('<a href="/account">');
      expect(list).toContain('<a href="/account/details">');
      expect(list).toContain('<a href="/account/privacy">');
      expect(list).not.toContain("aria-current");
      expect(html).toMatch(
        /<a class="kt-account__back" href="\/account\/details"><svg [^>]*>[\s\S]*?<\/svg>Back<\/a>\n<h1 class="kt-account__title" id="delete-title">Delete my data<\/h1>/,
      );
      expect(html).toContain(
        `<a class="kt-account__keep" href="${ACCOUNT_VIEW}">Keep my account</a>`,
      );
    }
  });

  it("shows who is signed in only when it is told, and a bare panel otherwise", () => {
    const bare = deletePage({ formToken: TOKEN, plan: "free" });
    expect(bare).toContain('<aside class="kt-account__rail kt-account__rail--bare">');
    expect(bare).not.toContain("kt-account__me");
    const named = deletePage({
      formToken: TOKEN,
      plan: "free",
      who: { email: "name@example.com", maskedPhone: "+*******0142" },
    });
    expect(named).toContain('<aside class="kt-account__rail">');
    expect(named).toContain('<span class="kt-account__email">name<wbr>@example.com</span>');
    expect(named).toContain('<span class="kt-account__mono">+*******0142</span>');
  });

  it("says what happens with the line about the buyer's own plan, and what is not deleted", () => {
    const paid = (["owner_small", "owner_household", "fleet"] as const).map((plan) =>
      deletePage({ formToken: TOKEN, plan }),
    );
    const free = deletePage({ formToken: TOKEN, plan: "free" });
    for (const html of [...paid, free]) {
      expect(html).toContain(`<p class="kt-account__lead">${DELETE_LEAD}</p>`);
      expect(html).toContain(`<li>${escapeHtml(DELETE_HAPPENS_CLOSED)}</li>`);
      expect(html).toContain(`<li>${escapeHtml(DELETE_HAPPENS_ROWS)}</li>`);
      expect(html).toContain('<a class="kt-link" href="/privacy#delete">');
    }
    for (const html of paid) {
      expect(html).toContain(`<li>${escapeHtml(DELETE_HAPPENS_PAID)}</li>`);
      expect(html).not.toContain(escapeHtml(DELETE_HAPPENS_FREE));
    }
    expect(free).toContain(`<li>${escapeHtml(DELETE_HAPPENS_FREE)}</li>`);
    expect(free).not.toContain(escapeHtml(DELETE_HAPPENS_PAID));
  });

  it("posts the typed word with the form token to its own path, and says nothing was deleted only after a wrong word", () => {
    const first = deletePage({ formToken: TOKEN, plan: "free" });
    expect(first).toContain(
      `<form class="kt-account__delform" method="post" action="${DELETE_PATH}#confirm">\n<input type="hidden" name="form" value="${TOKEN}">`,
    );
    expect(DELETE_PATH).toBe("/account/delete");
    // The button is never disabled: the word is checked when the form is sent.
    expect(first).toContain(
      '<button class="btn btn--lg btn--block kt-account__del" type="submit">Delete everything</button>',
    );
    expect(first).not.toMatch(/disabled|aria-invalid|role="alert"/);
    expect(first).not.toContain(DELETE_WRONG_WORD);
    const wrong = deletePage({ formToken: TOKEN, plan: "free", wrongWord: true });
    expect(wrong).toContain(
      `<p class="kt-account__error" id="confirm-problem" role="alert">${DELETE_WRONG_WORD}</p>`,
    );
    expect(wrong).toContain('required aria-invalid="true" aria-describedby="confirm-problem">');
  });
});

describe("the Account view's block", () => {
  it("is a link to the page before the button, and deletes nothing itself", () => {
    const block = deleteBlock();
    expect(block).toContain('<h2 class="kt-account__h" id="account-delete">Your data</h2>');
    expect(block).toContain(`<p class="kt-account__desc">${DELETE_BLOCK_SENTENCE}</p>`);
    expect(block).toContain(
      `<a class="btn btn--line btn--sm kt-account__danger" href="${DELETE_PATH}">Delete my data</a>`,
    );
    expect(block).not.toMatch(/<form|<button/);
  });
});

describe("the panels", () => {
  it("each says its heading and sentence, and its every way back goes to the Account view", () => {
    for (const { name, html, heading, sentence } of PANELS) {
      expect(html, name).toContain(`<title>${heading} | Ambaron</title>`);
      const card = panelCard(html);
      expect(card, name).toContain(`<h1 class="kt-signin__cardh1">${heading}</h1>`);
      expect(card, name).toContain(`<p class="kt-signin__lead">${sentence}</p>`);
      const links = [...card.matchAll(/<a [^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map((m) => [
        String(m[1]),
        String(m[2]),
      ]);
      expect(links, name).toContainEqual([ACCOUNT_VIEW, "Back to your account"]);
      // Any other button is Try again, to the page before the button.
      for (const [href, words] of links) {
        if (href !== ACCOUNT_VIEW) {
          expect([href, words], name).toEqual([DELETE_PATH, "Try again"]);
        }
      }
      // A panel stands outside the account's frame, so it has no list to mark.
      expect(accountList(html), name).toBeUndefined();
    }
  });

  it("asks for a new sign-in link by a POST with the form token, never by a link", () => {
    const html = freshSignInPage(TOKEN);
    expect(DELETE_SIGN_IN_PATH).toBe("/account/delete/sign-in");
    expect(panelCard(html)).toContain(
      `<form class="kt-signin__acts" method="post" action="${DELETE_SIGN_IN_PATH}">\n<input type="hidden" name="form" value="${TOKEN}">\n<button class="btn btn--lg btn--block" type="submit">Text me a sign-in link</button>`,
    );
  });

  it("offers Try again only where trying again can help", () => {
    for (const html of [linkNotSentPage(), deleteFailedPage()]) {
      expect(panelCard(html)).toContain(
        `<a class="btn btn--lg btn--block" href="${DELETE_PATH}">Try again</a>`,
      );
    }
    for (const html of [
      deleteRefusedPage("x"),
      freshSignInPage(TOKEN),
      linkOnItsWayPage(),
      linkLimitPage(),
      linkFailedPage(),
    ]) {
      expect(panelCard(html)).not.toContain("Try again</a>");
    }
  });
});

describe("the page after the button", () => {
  it("says the data is deleted or being deleted, signed out, with the way home and nothing of the account", () => {
    for (const [state, heading, sentence] of [
      ["deleted", "Your data is deleted", DELETED_SENTENCE],
      ["under_way", "Your data is being deleted", DELETING_SENTENCE],
    ] as const) {
      const html = deletedPage(state);
      expect(html).toContain(`<title>${heading} | Ambaron</title>`);
      const card = panelCard(html);
      expect(card).toContain(`<p class="kt-signin__lead">${sentence}</p>`);
      expect(card).toContain('<a class="btn btn--lg btn--block" href="/">Go to the home page</a>');
      expect(card).not.toContain("/account");
      // The browser is signed out from this answer: the bar offers Log in, not the account.
      expect(html).toContain('href="/signin">Log in</a>');
      expect(html).not.toContain('class="kt-nav__login" href="/account"');
      expect(accountList(html)).toBeUndefined();
    }
  });
});
