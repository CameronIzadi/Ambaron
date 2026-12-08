// The free check's routes (docs/check.md, "The pages"). The form at /check and the two examples at
// /check/example/* are public pages; the form's answer, the private result at /check/r/<id>, the
// share page at /c/<token> and the card's pictures are private pages: no script, no-store,
// noindex. Only the form's POST takes a body over MAX_FORM_BYTES, sized for its pictures. A
// picture is handed to the service in memory and never written anywhere; nothing a visitor typed
// or sent is logged.

import type { Context, Hono } from "hono";
import { refusedPage } from "../account/pages.js";
import { cardDataOf } from "../check/card.js";
import { renderCard } from "../check/card-render.js";
import { exampleRepairResult, exampleResult } from "../check/example.js";
import { PICTURES_MAX, PICTURES_TOTAL_MAX_BYTES } from "../check/intake.js";
import {
  CHECK_PATH,
  checkFormPage,
  EXAMPLE_PATH,
  EXAMPLE_PATHS,
  examplePage,
  quotesPage,
  RESULT_PATH,
  resultPage,
  SHARE_PATH,
  type WordsOf,
} from "../check/pages.js";
import type { CheckAnswer, CheckInput, CheckRefusal } from "../check/service.js";
import { sharePage } from "../check/share-page.js";
import {
  checkById,
  checkByShareToken,
  recordDemand,
  type StoredCheck,
  shareCheck,
} from "../check/store.js";
import type { CheckKind } from "../check/types.js";
import type { Db } from "../db/client.js";
import type { Vault } from "../secrets/vault.js";
import { readZip } from "../site/calculator.js";
import { notFoundPage } from "../site/lost-page.js";
import { PRIVATE_CSP, registerPagePath } from "../site/policy.js";
import { clientAddress, unreadAddressLogger } from "./account.js";

/** The form's whole body: its pictures and room for the form's own parts. */
export const CHECK_FORM_MAX_BYTES = PICTURES_TOTAL_MAX_BYTES + 1024 * 1024;

export interface CheckHttpDeps {
  db: Db;
  now: () => Date;
  baseUrl: string;
  clientAddressHeader: string | undefined;
  vault: Pick<Vault, "keyedHash">;
  check: { check(input: CheckInput, addressHash: string | undefined): Promise<CheckAnswer> };
  wordsOf: WordsOf;
  keepDays: number;
  /**
   * Step 4: while REPAIR_JOB is set, "Get me other quotes" on a repair estimate's result leads to
   * the repair job's offer (docs/repair-job.md). A dealer quote's answer is unchanged.
   */
  repairJobOffer?: boolean | undefined;
}

/** The status each refusal answers with. */
function statusOf(refusal: CheckRefusal): 400 | 429 | 502 {
  if (refusal === "limit_address" || refusal === "limit_everyone") {
    return 429;
  }
  if (refusal === "not_read") {
    return 502;
  }
  return 400;
}

/** The files of the form's picture field, at most one more than it takes, so too many is seen. */
async function picturesOf(value: unknown): Promise<Uint8Array[]> {
  const list = Array.isArray(value) ? value : value === undefined ? [] : [value];
  const files = list
    .filter((item): item is File => item instanceof File)
    .slice(0, PICTURES_MAX + 1);
  return Promise.all(files.map(async (file) => new Uint8Array(await file.arrayBuffer())));
}

function kindOf(value: unknown): CheckKind | undefined {
  return value === "car_quote" || value === "repair" ? value : undefined;
}

// The card and the share page carry no label read off the page (src/check/wording.ts): a label
// can hold a name, and both are seen by people the visitor sends them to.
const SHARED = { share: true } as const;

// A card is a private page's picture: never kept by a cache, never indexed.
const PNG_HEADERS = {
  "Content-Type": "image/png",
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex",
};

/**
 * How many posted forms are read at once, in this process. A form can carry 31 MB of pictures,
 * and each is held in memory while it is read and sent; past this, the visitor is asked to try
 * again before anything of the body is read, and no attempt is counted.
 */
export const CHECKS_AT_ONCE = 4;

/** The keyed hash a network address is counted under: the check's own, never another feature's. */
export function checkAddressHash(vault: Pick<Vault, "keyedHash">, address: string): string {
  return vault.keyedHash("ambaron check address", address);
}

export function registerCheck(app: Hono, deps: CheckHttpDeps): void {
  const unread = unreadAddressLogger();
  let reading = 0;
  const policy = { baseUrl: deps.baseUrl };
  // The form's answer holds what was sent: it leaves with the private class's headers, as the
  // calculator's does (src/http/site.ts).
  app.use(CHECK_PATH, async (c, next) => {
    await next();
    if (c.req.method === "POST") {
      c.res.headers.set("Content-Security-Policy", PRIVATE_CSP);
      c.res.headers.set("Cache-Control", "no-store");
    }
  });
  registerPagePath(app, CHECK_PATH, "public", {
    ...policy,
    refused: () => refusedPage(CHECK_PATH),
    maxFormBytes: CHECK_FORM_MAX_BYTES,
  });
  // The examples hold nothing of anyone's: public pages, computed on each request and never stored.
  registerPagePath(app, `${EXAMPLE_PATH}/*`, "public", {
    ...policy,
    refused: () => refusedPage(EXAMPLE_PATH),
  });
  registerPagePath(app, `${RESULT_PATH}/*`, "private", {
    ...policy,
    refused: () => refusedPage(RESULT_PATH),
  });
  registerPagePath(app, `${SHARE_PATH}/*`, "private", {
    ...policy,
    refused: () => refusedPage(SHARE_PATH),
  });

  app.get(CHECK_PATH, (c) => c.html(checkFormPage()));

  // An example's result: a made-up document checked by code on this request. No row, no attempt,
  // no limit, no model and no link: nothing of it is stored or counted.
  app.get(EXAMPLE_PATHS.car_quote, (c) =>
    c.html(examplePage(exampleResult(deps.now()), deps.wordsOf)),
  );
  app.get(EXAMPLE_PATHS.repair, (c) =>
    c.html(examplePage(exampleRepairResult(deps.now()), deps.wordsOf)),
  );

  app.post(CHECK_PATH, async (c) => {
    if (reading >= CHECKS_AT_ONCE) {
      return c.html(checkFormPage("limit_everyone"), statusOf("limit_everyone"));
    }
    reading += 1;
    try {
      return await answerForm(c);
    } finally {
      reading -= 1;
    }
  });

  const answerForm = async (c: Context) => {
    const body = await c.req.parseBody({ all: true }).catch(() => ({}) as Record<string, unknown>);
    const pictures = await picturesOf(body.pictures);
    const link = typeof body.link === "string" ? body.link.trim() : "";
    const kindHint = kindOf(body.kind);
    // A ZIP code that is not five digits is left out, not refused: it only sharpens a tax note.
    const buyerZip = typeof body.zip === "string" ? readZip(body.zip) : undefined;
    const input: CheckInput =
      pictures.some((file) => file.byteLength > 0) || link === ""
        ? { pictures, kindHint, buyerZip }
        : { link, kindHint, buyerZip };
    const address = clientAddress(c, deps.clientAddressHeader, unread);
    const answer = await deps.check.check(
      input,
      address === undefined ? undefined : checkAddressHash(deps.vault, address),
    );
    if (!answer.ok) {
      return c.html(checkFormPage(answer.refusal), statusOf(answer.refusal));
    }
    return c.redirect(`${RESULT_PATH}/${answer.checkId}`, 303);
  };

  const stored = async (c: Context): Promise<StoredCheck | undefined> =>
    checkById(deps.db, c.req.param("id") ?? "", deps.now());
  const shared = async (c: Context): Promise<StoredCheck | undefined> =>
    checkByShareToken(deps.db, c.req.param("token") ?? "", deps.now());
  const lost = (c: Context) => c.html(notFoundPage(), 404);

  app.get(`${RESULT_PATH}/:id`, async (c) => {
    const check = await stored(c);
    return check ? c.html(resultPage(check, deps.wordsOf, deps.keepDays)) : lost(c);
  });

  app.get(`${RESULT_PATH}/:id/card.png`, async (c) => {
    const check = await stored(c);
    if (!check) {
      return lost(c);
    }
    const png = await renderCard(cardDataOf(check.result, (f) => deps.wordsOf(f, SHARED).headline));
    return c.body(png as Uint8Array<ArrayBuffer>, 200, PNG_HEADERS);
  });

  app.post(`${RESULT_PATH}/:id/share`, async (c) => {
    const id = c.req.param("id");
    const token = await shareCheck(deps.db, id, deps.now());
    return token ? c.redirect(`${SHARE_PATH}/${token}`, 303) : lost(c);
  });

  app.post(`${RESULT_PATH}/:id/quotes`, async (c) => {
    const check = await stored(c);
    if (!check) {
      return lost(c);
    }
    await recordDemand(deps.db, check.id, deps.now());
    // Step 4: a repair estimate's way to the repair job's offer.
    if (deps.repairJobOffer === true && check.result.kind === "repair") {
      return c.redirect(`/repair-jobs/offer/${check.id}`, 303);
    }
    return c.html(quotesPage(check.result.kind));
  });

  app.get(`${SHARE_PATH}/:token`, async (c) => {
    const check = await shared(c);
    // The link-preview tags name the card's picture by its whole address, from PUBLIC_BASE_URL.
    return check
      ? c.html(sharePage(check, c.req.param("token"), (f) => deps.wordsOf(f, SHARED), deps.baseUrl))
      : lost(c);
  });

  app.get(`${SHARE_PATH}/:token/card.png`, async (c) => {
    const check = await shared(c);
    if (!check) {
      return lost(c);
    }
    const png = await renderCard(cardDataOf(check.result, (f) => deps.wordsOf(f, SHARED).headline));
    return c.body(png as Uint8Array<ArrayBuffer>, 200, PNG_HEADERS);
  });
}
