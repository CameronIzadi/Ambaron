// The reader of a dealer's own site (src/dealers/own-site.ts), against pages these tests hold,
// modelled on what the research of 2026-11-29 saw on real dealers' sites. Every dealer, person and
// address here is invented, on .example and .test names. Nothing reaches the network: the fetch
// and the name lookup are the tests' own, they answer only the names and pages a test declares,
// and the shared guard fails a test that asked for anything else or left an answer held.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { OwnSiteReader } from "../src/dealers/own-site.js";
import {
  formDemandsPhone,
  hasInquiryForm,
  SITE_MAKERS,
  SITE_REASONS,
} from "../src/dealers/site.js";
import { isPublicAddress } from "../src/dealers/site-net.js";
import {
  guardHeldWebs,
  type HeldAnswer,
  heldWeb,
  html,
  PUBLIC_V4,
  PUBLIC_V6,
  ROBOTS_OPEN,
} from "./site-fixtures.js";

guardHeldWebs();

const SITE = "https://northside-motors.example";
const AGENT = "AmbaronBot/1.0 (+https://example.org/bot)";
const NOW = new Date("2026-11-29T15:00:00.000Z");

const robots = (text = ROBOTS_OPEN): HeldAnswer => ({ body: text, type: "text/plain" });

/** A home page that links to the given paths, with the given words for each. */
function homeLinking(links: Record<string, string>, extra = ""): HeldAnswer {
  const anchors = Object.entries(links)
    .map(([path, words]) => `<a href="${path}">${words}</a>`)
    .join(" ");
  return { body: html("Northside Motors", `<nav>${anchors}</nav>${extra}`) };
}

/** The names this file's sites live at; a test declares any other, or overrides these. */
const NAMES: Record<string, readonly string[]> = {
  "northside-motors.example": [PUBLIC_V4],
  "www.northside-motors.example": [PUBLIC_V4],
};

/** A held web answering this file's names and any the test declares. */
function siteWeb(
  answers: Record<string, HeldAnswer>,
  names: Record<string, readonly string[]> = {},
  options: { lookupDelayMs?: number } = {},
) {
  return heldWeb(answers, { ...NAMES, ...names }, options);
}

function reader(
  web: ReturnType<typeof heldWeb>,
  over: Partial<{ pageMaxBytes: number; timeoutMs: number; pauseMs: number }> = {},
) {
  return new OwnSiteReader({
    userAgent: AGENT,
    pageMaxBytes: over.pageMaxBytes ?? 1024 * 1024,
    pauseMs: over.pauseMs ?? 0,
    ...(over.timeoutMs !== undefined ? { timeoutMs: over.timeoutMs } : {}),
    fetch: web.fetch,
    lookup: web.lookup,
    now: () => NOW,
    // The test's own clock: each pause is recorded among the web's events and takes no time.
    sleep: web.clock,
  });
}

/** A site with robots, a home page and the given further pages, read once. */
async function readSite(
  pages: Record<string, HeldAnswer>,
  links: Record<string, string> = {},
  options: {
    names?: Record<string, readonly string[]>;
    robots?: HeldAnswer;
    home?: HeldAnswer;
  } = {},
) {
  const web = siteWeb(
    {
      [`${SITE}/robots.txt`]: options.robots ?? robots(),
      [`${SITE}/`]: options.home ?? homeLinking(links),
      ...Object.fromEntries(Object.entries(pages).map(([path, page]) => [`${SITE}${path}`, page])),
    },
    options.names ?? {},
  );
  const reading = await reader(web).read({ website: SITE });
  expect(web.unexpected).toEqual([]);
  return { reading, web };
}

/** A staff page of entries, each a name, a title and a mailto link. */
function staffPage(entries: { name: string; title: string; address: string }[]): HeldAnswer {
  const body = entries
    .map(
      (entry) =>
        `<div class="staff-member"><h3>${entry.name}</h3><p class="title">${entry.title}</p><a href="mailto:${entry.address}">Email me</a></div>`,
    )
    .join("\n");
  return { body: html("Meet our staff", `<main>${body}</main>`) };
}

describe("the address a reading takes", () => {
  it("takes only the internet sales manager's from a staff page of thirty-eight addresses, and no name", async () => {
    const entries = Array.from({ length: 37 }, (_, at) => ({
      name: `Person ${at}`,
      title:
        at % 3 === 0 ? "BDC Representative" : at % 3 === 1 ? "Sales Consultant" : "Service Advisor",
      address: `person${at}@northside-motors.example`,
    }));
    entries.splice(20, 0, {
      name: "Avery Quill",
      title: "Internet Sales Manager",
      address: "avery.quill@northside-motors.example",
    });
    expect(entries).toHaveLength(38);
    const { reading } = await readSite(
      { "/staff/": staffPage(entries) },
      { "/staff/": "Our Staff" },
    );
    expect(reading.address).toEqual({
      address: "avery.quill@northside-motors.example",
      kind: "internet_sales_staff",
      sourceUrl: `${SITE}/staff/`,
      title: "Internet Sales Manager",
    });
    expect(JSON.stringify(reading)).not.toContain("Avery");
    expect(reading.state).toBe("read");
    expect(reading.pages).toEqual([`${SITE}/`, `${SITE}/staff/`]);
  });

  it("takes an internet director's, the same way", async () => {
    const { reading } = await readSite(
      {
        "/staff/": staffPage([
          { name: "Jo Pell", title: "General Manager", address: "jo@northside-motors.example" },
          { name: "Sam Ives", title: "Internet Director", address: "sam@northside-motors.example" },
        ]),
      },
      { "/staff/": "Staff" },
    );
    expect(reading.address).toMatchObject({
      address: "sam@northside-motors.example",
      title: "Internet Director",
    });
  });

  it("prefers a published sales address to a named internet sales manager", async () => {
    const { reading } = await readSite(
      {
        "/contact-us/": {
          body: html(
            "Contact",
            `<p>Write to <a href="mailto:Sales@Northside-Motors.example">Sales@Northside-Motors.example</a></p>`,
          ),
        },
        "/staff/": staffPage([
          {
            name: "Avery Quill",
            title: "Internet Sales Manager",
            address: "avery@northside-motors.example",
          },
        ]),
      },
      { "/contact-us/": "Contact Us", "/staff/": "Staff" },
    );
    expect(reading.address).toEqual({
      address: "sales@northside-motors.example",
      kind: "role",
      sourceUrl: `${SITE}/contact-us/`,
      title: null,
    });
  });

  it("takes an address its own link calls the sales desk's in fixed words, on free mail too, and not a free-mail staff address", async () => {
    for (const words of ["Contact Sales", "Sales", "Internet Sales", "Sales Department"]) {
      const labelled = await readSite(
        {
          "/contact/": {
            body: html(
              "Contact",
              `<p>EMAIL: <a href="mailto:northsidemotors.cars@gmail.com">${words}</a></p>`,
            ),
          },
        },
        { "/contact/": "Contact" },
      );
      expect(labelled.reading.address, words).toMatchObject({
        kind: "role",
        address: "northsidemotors.cars@gmail.com",
      });
    }
    // Words that only hold "sales" are not the label: a person's title, another department's.
    for (const words of [
      "Contact our Sales Team",
      "Sales Owner",
      "Service Sales",
      "Sales Consultant",
    ]) {
      const labelled = await readSite(
        {
          "/contact/": {
            body: html(
              "Contact",
              `<p><a href="mailto:jo.pell@northside-motors.example">${words}</a></p>`,
            ),
          },
        },
        { "/contact/": "Contact" },
      );
      expect(labelled.reading.address, words).toBeNull();
    }
    // gmail.com is on the free-mail list: a person's address on it is never taken.
    const personal = await readSite(
      {
        "/staff/": staffPage([
          { name: "A B", title: "Internet Sales Manager", address: "ab@gmail.com" },
          { name: "C D", title: "Service Advisor", address: "cd@northside-motors.example" },
        ]),
      },
      { "/staff/": "Staff" },
    );
    expect(personal.reading.address).toBeNull();
    const consultant = await readSite(
      {
        "/staff/": staffPage([
          { name: "C D", title: "Sales Consultant", address: "cd@northside-motors.example" },
        ]),
      },
      { "/staff/": "Staff" },
    );
    expect(consultant.reading.address).toBeNull();
  });

  it("does not take info@, another department, or an address with no title beside it", async () => {
    const { reading } = await readSite(
      {
        "/contact-us/": {
          body: html(
            "Contact",
            `<p>Sales: <a href="mailto:info@northside-motors.example">info@northside-motors.example</a></p>
             <p>Service: service@northside-motors.example</p>
             <p>Parts: <a href="mailto:parts@northside-motors.example">parts</a></p>
             <p>Finance: finance@northside-motors.example</p>
             <p>Write to us at hello@northside-motors.example</p>`,
          ),
        },
      },
      { "/contact-us/": "Contact" },
    );
    expect(reading.address).toBeNull();
  });

  it("takes no address that is only in the page's data, and says one was seen", async () => {
    const hiddenPlaces = [
      `<meta property="og:email" content="leads@northside-motors.example">`,
      `<script type="application/ld+json">{"@type":"AutoDealer","email":"sales@northside-motors.example"}</script>`,
      `<script>var leadEmail = "sales@northside-motors.example";</script>`,
    ];
    for (const head of hiddenPlaces) {
      const { reading } = await readSite(
        {},
        {},
        { home: { body: html("Northside Motors", "<p>Welcome</p>", head) } },
      );
      expect(reading.address, head).toBeNull();
      expect(reading.hiddenAddressSeen, head).toBe(true);
    }
    const hiddenBodies = [
      "<!-- sales@northside-motors.example -->",
      `<div hidden><a href="mailto:sales@northside-motors.example">sales@northside-motors.example</a></div>`,
      `<div aria-hidden="true">sales@northside-motors.example</div>`,
      `<p style="display: none">sales@northside-motors.example</p>`,
      `<p style="visibility:hidden">sales@northside-motors.example</p>`,
      `<span data-lead="sales@northside-motors.example">Call us</span>`,
    ];
    for (const body of hiddenBodies) {
      const { reading } = await readSite(
        {},
        {},
        { home: { body: html("Northside Motors", body) } },
      );
      expect(reading.address, body).toBeNull();
      expect(reading.hiddenAddressSeen, body).toBe(true);
    }
    // A page with no address anywhere says none was seen.
    const plain = await readSite(
      {},
      {},
      { home: { body: html("Northside Motors", "<p>Welcome</p>") } },
    );
    expect(plain.reading.hiddenAddressSeen).toBe(false);
  });

  it("does not read an address a page protects so that only a script shows it", async () => {
    const protectedLink = `<p>Sales: <a href="/cdn-cgi/l/email-protection#3a4955565f49"><span class="__cf_email__" data-cfemail="3a4955565f49">[email&#160;protected]</span></a></p>`;
    const { reading } = await readSite(
      {},
      {},
      { home: { body: html("Northside Motors", protectedLink) } },
    );
    expect(reading.address).toBeNull();
    expect(reading.hiddenAddressSeen).toBe(true);
  });

  it("drops a printed address whose domain is a misprint of the page's usual one, or that is malformed", async () => {
    const misprinted = await readSite(
      {
        "/staff/": staffPage([
          { name: "A", title: "Sales Consultant", address: "a@northsidemotors.example" },
          { name: "B", title: "Sales Consultant", address: "b@northsidemotors.example" },
          { name: "C", title: "BDC Representative", address: "c@northsidemotors.example" },
          { name: "D", title: "Internet Sales Manager", address: "d@northsidemotros.example" },
        ]),
      },
      { "/staff/": "Staff" },
    );
    expect(misprinted.reading.address).toBeNull();
    for (const printed of [
      "sales@northside-motors..example",
      "sales@northside-motors",
      ".sales@northside-motors.example",
      "sales@-northside.example",
    ]) {
      const { reading } = await readSite(
        {},
        {},
        {
          home: { body: html("Northside Motors", `<p>Sales: ${printed}</p>`) },
        },
      );
      expect(reading.address, printed).toBeNull();
    }
    // A link written as http://mailto... is no mailto link, and its words hold no address.
    const broken = await readSite(
      {},
      {},
      {
        home: {
          body: html(
            "Northside Motors",
            `<a href="http://mailto:sales@northside-motors.example">Email sales</a>`,
          ),
        },
      },
    );
    expect(broken.reading.address).toBeNull();
  });
});

describe("the inquiry form a reading finds", () => {
  const contactForm = (extra = "", phoneRequired = false) => `
    <form id="contact" action="/form/submit">
      <label for="fn">First Name</label><input id="fn" name="first_name" required>
      <label for="ln">Last Name</label><input id="ln" name="last_name">
      <label for="em">Email</label><input id="em" type="email" name="email" aria-required="true">
      <label for="ph">Phone</label><input id="ph" type="tel" name="phone" ${phoneRequired ? "required" : ""}>
      <label for="zp">ZIP</label><input id="zp" name="zip">
      <label for="cm">Comments</label><textarea id="cm" name="comments"></textarea>
      <label><input type="checkbox" name="consent" required> I agree to be contacted</label>
      <label for="pc">Preferred Store</label><select id="pc" name="store_choice" required><option>A</option></select>
      <label for="nt">Nickname</label><input id="nt" name="nickname">
      <input type="hidden" name="dealer_id" value="7">
      <input name="honeypot" style="display:none">
      <button type="submit">Send</button>
      ${extra}
    </form>`;

  it("reads a contact form's fields, their kinds and which are required", async () => {
    const { reading } = await readSite(
      { "/contact-us/": { body: html("Contact", contactForm()) } },
      { "/contact-us/": "Contact" },
    );
    // Only a field of no known kind keeps its label, and only cut short.
    expect(reading.form).toEqual({
      url: `${SITE}/contact-us/`,
      challenge: false,
      complete: true,
      fields: [
        { kind: "first_name", label: null, required: true },
        { kind: "last_name", label: null, required: false },
        { kind: "email", label: null, required: true },
        { kind: "phone", label: null, required: false },
        { kind: "zip", label: null, required: false },
        { kind: "message", label: null, required: false },
        { kind: "consent", label: null, required: true },
        { kind: "other", label: "Preferred Store", required: true },
      ],
    });
    expect(hasInquiryForm(reading)).toBe(true);
    expect(formDemandsPhone(reading)).toBe(false);
    const phone = await readSite(
      { "/contact-us/": { body: html("Contact", contactForm("", true)) } },
      { "/contact-us/": "Contact" },
    );
    expect(formDemandsPhone(phone.reading)).toBe(true);
  });

  it("marks a form whose page loads a challenge script, and acts on nothing", async () => {
    for (const challenge of [
      `<script src="https://www.google.com/recaptcha/api.js" async></script>`,
      `<div class="h-captcha" data-sitekey="x"></div>`,
      `<div class="cf-turnstile" data-sitekey="x"></div>`,
    ]) {
      const { reading, web } = await readSite(
        { "/contact-us/": { body: html("Contact", contactForm(challenge)) } },
        { "/contact-us/": "Contact" },
      );
      expect(reading.form?.challenge, challenge).toBe(true);
      expect(reading.state).toBe("read");
      // Nothing was sent to the form: only the robots file and the two pages were asked for.
      expect(web.requests.map((request) => request.url)).toEqual([
        `${SITE}/robots.txt`,
        `${SITE}/`,
        `${SITE}/contact-us/`,
      ]);
    }
  });

  it("does not take a search, newsletter, finance or trade-in form for the inquiry form", async () => {
    const forms = [
      `<form role="search" action="/search"><input type="search" name="q"><input type="email" name="email"><input name="name"></form>`,
      `<form action="/newsletter"><p>Subscribe to our newsletter</p><input name="name"><input type="email" name="email"></form>`,
      `<form action="/finance/apply"><input name="first_name"><input type="email" name="email"><input name="ssn"><input name="annual_income"></form>`,
      `<form id="trade"><p>Value your trade</p><input name="name"><input type="email" name="email"><input name="vin"></form>`,
      `<form><input name="first_name"><input name="phone"></form>`,
    ];
    for (const form of forms) {
      const { reading } = await readSite(
        {},
        {},
        { home: { body: html("Northside Motors", form) } },
      );
      expect(reading.form, form.slice(0, 50)).toBeNull();
      expect(hasInquiryForm(reading)).toBe(false);
    }
  });

  it("says a contact page builds its form by script when its HTML shows none, and the phone is unknown", async () => {
    const { reading } = await readSite(
      {
        "/contact/": {
          body: html(
            "Contact",
            `<h1>Contact us</h1><div id="contact-form-root"></div>`,
            `<script src="/assets/forms/lead-form.js"></script>`,
          ),
        },
      },
      { "/contact/": "Contact" },
    );
    expect(reading.form).toBeNull();
    expect(reading.formByScript).toBe(true);
    expect(formDemandsPhone(reading)).toBe("unknown");
  });
});

describe("the maker of a site", () => {
  const marks: Record<(typeof SITE_MAKERS)[number], string> = {
    "Dealer.com": `<footer>Website by Dealer.com</footer>`,
    DealerOn: `<footer>Powered by DealerOn</footer>`,
    "Dealer Inspire": `<script src="https://cdn.dealerinspire.com/app.js"></script>`,
    "Team Velocity": `<footer>Team Velocity Marketing</footer>`,
    "Sincro or CDK": `<footer>Site by Sincro</footer>`,
    "Dealer eProcess": `<footer>Dealer eProcess</footer>`,
    Jazel: `<footer>Powered by Jazel</footer>`,
    DealerSync: `<footer>DealerSync</footer>`,
    DealerCarSearch: `<div class="site-footer">Website by DealerCarSearch</div>`,
    "Carsforsale.com": `<footer>Carsforsale.com</footer>`,
    Automatrix: `<footer>Developed by AUTOMATRIX</footer>`,
    SavvyDealer: `<footer>SavvyDealer</footer>`,
    eBizAutos: `<footer>eBizAutos</footer>`,
    DealerCenter: `<footer>powered by DealerCenter</footer>`,
    WordPress: `<script src="/wp-content/themes/x/app.js"></script>`,
  };

  it("is named from the fixed list by its footer, its generator or its scripts, and never in the page's words", async () => {
    for (const maker of SITE_MAKERS) {
      const { reading } = await readSite(
        {},
        {},
        { home: { body: html("Northside Motors", marks[maker]) } },
      );
      expect(reading.siteMaker, maker).toBe(maker);
    }
    const generator = await readSite(
      {},
      {},
      {
        home: {
          body: html(
            "Northside Motors",
            "<p>Hi</p>",
            `<meta name="generator" content="WordPress 6.9">`,
          ),
        },
      },
    );
    expect(generator.reading.siteMaker).toBe("WordPress");
    const none = await readSite(
      {},
      {},
      { home: { body: html("Northside Motors", "<footer>Northside Motors 2026</footer>") } },
    );
    expect(none.reading.siteMaker).toBeNull();
  });
});

describe("the robots file", () => {
  it("is read first, under the reader's own name, and a page it forbids is not read", async () => {
    for (const text of [
      "User-agent: *\nDisallow: /\n",
      "User-agent: AmbaronBot\nDisallow: /\n\nUser-agent: *\nAllow: /\n",
    ]) {
      const web = siteWeb({ [`${SITE}/robots.txt`]: robots(text) });
      const reading = await reader(web).read({ website: SITE });
      expect(reading, text).toMatchObject({
        state: "refused",
        stoppedAt: "robots",
        reason: SITE_REASONS.robotsForbids,
        pages: [],
      });
      expect(web.requests.map((request) => request.url)).toEqual([`${SITE}/robots.txt`]);
      expect(web.requests[0]?.headers["User-Agent"]).toBe(AGENT);
      expect(web.unexpected).toEqual([]);
    }
  });

  it("forbidding one later page keeps it unread and reads the rest", async () => {
    const { reading } = await readSite(
      { "/contact-us/": { body: html("Contact", "<p>Hi</p>") } },
      { "/contact-us/": "Contact", "/staff/": "Staff" },
      { robots: robots("User-agent: *\nDisallow: /staff/\n") },
    );
    expect(reading.pages).toEqual([`${SITE}/`, `${SITE}/contact-us/`]);
    expect(reading.state).toBe("read");
  });

  it("refused or failing stops the reading at robots; absent means no rules", async () => {
    for (const [answer, state, reason] of [
      [{ status: 403 }, "refused", SITE_REASONS.robotsRefused],
      [{ status: 401 }, "refused", SITE_REASONS.robotsRefused],
      [{ status: 429 }, "refused", SITE_REASONS.robotsRefused],
      [{ status: 503 }, "unreadable", SITE_REASONS.robotsFailed],
      [
        { body: html("Just a moment...", "<p>Checking your browser</p>") },
        "refused",
        SITE_REASONS.challenge,
      ],
    ] as const) {
      const web = siteWeb({ [`${SITE}/robots.txt`]: answer });
      const reading = await reader(web).read({ website: SITE });
      expect(reading, JSON.stringify(answer)).toMatchObject({ state, stoppedAt: "robots", reason });
      expect(web.requests).toHaveLength(1);
    }
    const absent = await readSite({}, {}, { robots: { status: 404 } });
    expect(absent.reading.state).toBe("read");
    expect(absent.reading.pages).toEqual([`${SITE}/`]);
  });

  it("is never fetched for a robots file that times out, and the reading is unreadable", async () => {
    const web = siteWeb({ [`${SITE}/robots.txt`]: { silent: true } });
    const reading = await reader(web, { timeoutMs: 200 }).read({ website: SITE });
    expect(reading).toMatchObject({
      state: "unreadable",
      stoppedAt: "robots",
      reason: SITE_REASONS.robotsFailed,
    });
  });
});

describe("a site that refuses", () => {
  it("on the home page is recorded with its step, and nothing more is asked", async () => {
    const web = siteWeb({ [`${SITE}/robots.txt`]: robots(), [`${SITE}/`]: { status: 403 } });
    const reading = await reader(web).read({ website: SITE });
    expect(reading).toMatchObject({
      state: "refused",
      stoppedAt: "home",
      reason: SITE_REASONS.refused,
      pages: [],
    });
    expect(web.requests.map((request) => request.url)).toEqual([`${SITE}/robots.txt`, `${SITE}/`]);
  });

  it("on a later page keeps what the earlier pages showed, and asks for no page after it", async () => {
    const { reading, web } = await readSite(
      {
        "/contact-us/": { status: 403 },
        "/staff/": staffPage([
          { name: "X", title: "Internet Sales Manager", address: "x@northside-motors.example" },
        ]),
      },
      { "/contact-us/": "Contact", "/staff/": "Staff" },
      {
        home: homeLinking(
          { "/contact-us/": "Contact", "/staff/": "Staff" },
          `<footer>Powered by DealerOn</footer>`,
        ),
      },
    );
    expect(reading).toMatchObject({
      state: "refused",
      stoppedAt: "later_page",
      reason: SITE_REASONS.refused,
      pages: [`${SITE}/`],
      siteMaker: "DealerOn",
    });
    expect(web.requests.map((request) => request.url)).not.toContain(`${SITE}/staff/`);
  });

  it("with a challenge page served as 200 is refused, home or later", async () => {
    for (const title of ["Just a moment...", "Access Denied", "Attention Required! | Cloudflare"]) {
      const web = siteWeb({
        [`${SITE}/robots.txt`]: robots(),
        [`${SITE}/`]: { body: html(title, "<p>Please wait</p>") },
      });
      const reading = await reader(web).read({ website: SITE });
      expect(reading, title).toMatchObject({
        state: "refused",
        stoppedAt: "home",
        reason: SITE_REASONS.challenge,
      });
    }
    const script = siteWeb({
      [`${SITE}/robots.txt`]: robots(),
      [`${SITE}/`]: {
        body: html(
          "Dealer Website",
          "<p>...</p>",
          `<script src="/cdn-cgi/challenge-platform/h/b/orchestrate/jsch/v1"></script>`,
        ),
      },
    });
    expect((await reader(script).read({ website: SITE })).state).toBe("refused");
  });
});

describe("the bounds on a reading", () => {
  it("reads never more than three pages, one request at a time", async () => {
    const links: Record<string, string> = {
      "/contact-us/": "Contact Us",
      "/staff/": "Our Staff",
      "/about-us/": "About Us",
      "/sales-team/": "Sales Team",
      "/team/": "Team",
    };
    const pages = Object.fromEntries(
      Object.keys(links).map((path) => [path, { body: html(path, "<p>x</p>") }]),
    );
    const { reading, web } = await readSite(pages, links);
    expect(reading.pages).toEqual([`${SITE}/`, `${SITE}/contact-us/`, `${SITE}/staff/`]);
    expect(web.requests).toHaveLength(4);
    expect(web.mostInFlight).toBe(1);
  });

  it("pauses before every request but the first, on the test's own clock", async () => {
    const web = siteWeb({
      [`${SITE}/robots.txt`]: robots(),
      [`${SITE}/`]: homeLinking({ "/contact/": "Contact", "/staff/": "Staff" }),
      [`${SITE}/contact/`]: { body: html("Contact", "<p>x</p>") },
      [`${SITE}/staff/`]: { body: html("Staff", "<p>x</p>") },
    });
    await reader(web, { pauseMs: 2000 }).read({ website: SITE });
    expect(web.events.filter((event) => !event.startsWith("lookup"))).toEqual([
      `fetch ${SITE}/robots.txt`,
      `let go ${SITE}/robots.txt`,
      "pause 2000",
      `fetch ${SITE}/`,
      `let go ${SITE}/`,
      "pause 2000",
      `fetch ${SITE}/contact/`,
      `let go ${SITE}/contact/`,
      "pause 2000",
      `fetch ${SITE}/staff/`,
      `let go ${SITE}/staff/`,
    ]);
  });

  it("reads no page over the cap, and no page that is not HTML", async () => {
    const large = siteWeb({
      [`${SITE}/robots.txt`]: robots(),
      [`${SITE}/`]: { body: html("Northside", "x".repeat(5000)) },
    });
    expect(await reader(large, { pageMaxBytes: 1000 }).read({ website: SITE })).toMatchObject({
      state: "unreadable",
      stoppedAt: "home",
      reason: SITE_REASONS.tooLarge,
    });
    const pdf = siteWeb({
      [`${SITE}/robots.txt`]: robots(),
      [`${SITE}/`]: { body: "%PDF-1.7", type: "application/pdf" },
    });
    expect(await reader(pdf).read({ website: SITE })).toMatchObject({
      state: "unreadable",
      stoppedAt: "home",
      reason: SITE_REASONS.notHtml,
    });
  });

  it("calls a home page that does not answer in time, or fails, unreadable", async () => {
    for (const answer of [{ silent: true }, { status: 502 }]) {
      const web = siteWeb({ [`${SITE}/robots.txt`]: robots(), [`${SITE}/`]: answer });
      expect(await reader(web, { timeoutMs: 200 }).read({ website: SITE })).toMatchObject({
        state: "unreadable",
        stoppedAt: "home",
        reason: SITE_REASONS.failed,
      });
    }
  });
});

describe("one request, inside one deadline", () => {
  it("dispatches nothing when the name's lookup answers after the deadline", async () => {
    const web = siteWeb({ [`${SITE}/robots.txt`]: robots() }, {}, { lookupDelayMs: 150 });
    const reading = await reader(web, { timeoutMs: 30 }).read({ website: SITE });
    expect(reading).toMatchObject({
      state: "unreadable",
      stoppedAt: "robots",
      reason: SITE_REASONS.robotsFailed,
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(web.requests).toEqual([]);
  });

  it("calls a body that stalls after its headers unreadable, and lets the connection go", async () => {
    const web = siteWeb({
      [`${SITE}/robots.txt`]: robots(),
      [`${SITE}/`]: { chunks: ["<html><body><p>Hel"], stall: true },
    });
    expect(await reader(web, { timeoutMs: 200 }).read({ website: SITE })).toMatchObject({
      state: "unreadable",
      stoppedAt: "home",
      reason: SITE_REASONS.failed,
    });
    expect(web.inFlight).toBe(0);
    expect(web.events).toContain(`let go ${SITE}/`);
  });

  it("lets the connection go when a body fails part way", async () => {
    const web = siteWeb({
      [`${SITE}/robots.txt`]: robots(),
      [`${SITE}/`]: { chunks: ["<html>"], failBody: true },
    });
    expect(await reader(web).read({ website: SITE })).toMatchObject({
      state: "unreadable",
      reason: SITE_REASONS.failed,
    });
    expect(web.inFlight).toBe(0);
  });

  it("asks for an uncompressed answer and reads no compressed one", async () => {
    const web = siteWeb({
      [`${SITE}/robots.txt`]: robots(),
      [`${SITE}/`]: { body: "\u001f\u008b...", headers: { "content-encoding": "gzip" } },
    });
    expect(await reader(web).read({ website: SITE })).toMatchObject({
      state: "unreadable",
      stoppedAt: "home",
      reason: SITE_REASONS.compressed,
    });
    expect(web.requests.map((request) => request.headers["Accept-Encoding"])).toEqual([
      "identity",
      "identity",
    ]);
  });

  it("stops reading a streamed body whose chunk carries it over the cap, and keeps none of it", async () => {
    const web = siteWeb({
      [`${SITE}/robots.txt`]: robots(),
      [`${SITE}/`]: {
        chunks: ["<p>".padEnd(600, "x"), "sales@northside-motors.example".padEnd(600, " ")],
      },
    });
    const reading = await reader(web, { pageMaxBytes: 1000 }).read({ website: SITE });
    expect(reading).toMatchObject({
      state: "unreadable",
      stoppedAt: "home",
      reason: SITE_REASONS.tooLarge,
      pages: [],
      address: null,
    });
  });

  it("takes the media type exactly, its parameters aside", async () => {
    for (const [type, read] of [
      ["text/html; charset=utf-8", true],
      ["application/xhtml+xml", true],
      ["TEXT/HTML", true],
      ["text/html-extra", false],
      ["text/htmlx; charset=utf-8", false],
      ["text/plain", false],
    ] as const) {
      const web = siteWeb({
        [`${SITE}/robots.txt`]: robots(),
        [`${SITE}/`]: { body: html("Northside", "<p>Hi</p>"), type },
      });
      expect((await reader(web).read({ website: SITE })).state, type).toBe(
        read ? "read" : "unreadable",
      );
    }
  });

  it("has one request in flight at a time, counted to the end of each body", async () => {
    const slow = (text: string): HeldAnswer => ({ chunks: [text.slice(0, 20), text.slice(20)] });
    const web = siteWeb({
      [`${SITE}/robots.txt`]: { ...slow(ROBOTS_OPEN.padEnd(40, "\n")), type: "text/plain" },
      [`${SITE}/`]: slow(homeLinking({ "/contact/": "Contact", "/staff/": "Staff" }).body ?? ""),
      [`${SITE}/contact/`]: slow(html("Contact", "<p>x</p>")),
      [`${SITE}/staff/`]: slow(html("Staff", "<p>x</p>")),
    });
    const reading = await reader(web).read({ website: SITE });
    expect(reading.pages).toHaveLength(3);
    expect(web.mostInFlight).toBe(1);
  });
});

describe("the public web, before every request and after every redirect", () => {
  it("refuses a website that is not https, or names no public host, before any request", async () => {
    for (const website of [
      "http://northside-motors.example",
      "https://localhost",
      "https://10.0.0.5",
      "https://user:pw@northside-motors.example",
      "https://northside-motors.example:8443",
      "https://intranet.local",
      "not a website",
    ]) {
      const web = siteWeb({});
      expect(await reader(web).read({ website }), website).toMatchObject({
        state: "unreadable",
        stoppedAt: "home",
        reason: SITE_REASONS.notHttps,
      });
      expect(web.requests, website).toEqual([]);
    }
  });

  it("refuses a host whose name leads to an address that is not public, IPv4 or IPv6, before any request", async () => {
    for (const addresses of [
      ["127.0.0.1"],
      ["10.1.2.3"],
      ["172.16.0.9"],
      ["192.168.1.1"],
      ["169.254.169.254"],
      ["100.64.0.1"],
      ["::1"],
      ["fd00::1"],
      ["fe80::1"],
      ["::ffff:127.0.0.1"],
      [PUBLIC_V4, "10.0.0.1"],
    ]) {
      const web = siteWeb({}, { "northside-motors.example": addresses });
      expect(await reader(web).read({ website: SITE }), addresses.join()).toMatchObject({
        state: "unreadable",
        reason: SITE_REASONS.notPublic,
      });
      expect(web.requests).toEqual([]);
    }
  });

  it("sends each request to the address it checked, IPv4 or IPv6", async () => {
    for (const address of [PUBLIC_V4, PUBLIC_V6]) {
      const { web } = await readSite({}, {}, { names: { "northside-motors.example": [address] } });
      expect(web.requests.every((request) => request.pinned.address === address)).toBe(true);
    }
    expect(isPublicAddress(PUBLIC_V4)).toBe(true);
    expect(isPublicAddress(PUBLIC_V6)).toBe(true);
    expect(isPublicAddress("not an address")).toBe(false);
  });

  it("follows a redirect by hand only to the same site, over https, at a public address, and twice at most", async () => {
    const redirect = (location: string): HeldAnswer => ({ status: 301, headers: { location } });
    const cases: [
      HeldAnswer,
      Record<string, HeldAnswer>,
      Record<string, readonly string[]>,
      string,
    ][] = [
      [redirect("https://another-dealer.example/"), {}, {}, SITE_REASONS.redirectAway],
      [redirect("http://northside-motors.example/"), {}, {}, SITE_REASONS.redirectAway],
      [
        redirect("https://www.northside-motors.example/"),
        {},
        { "www.northside-motors.example": ["10.0.0.7"] },
        SITE_REASONS.notPublic,
      ],
      [
        redirect("https://www.northside-motors.example/a"),
        {
          "https://www.northside-motors.example/robots.txt": robots(),
          "https://www.northside-motors.example/a": redirect("/b"),
          "https://www.northside-motors.example/b": redirect("/c"),
        },
        {},
        SITE_REASONS.tooManyRedirects,
      ],
    ];
    for (const [home, more, names, reason] of cases) {
      const web = siteWeb({ [`${SITE}/robots.txt`]: robots(), [`${SITE}/`]: home, ...more }, names);
      const reading = await reader(web).read({ website: SITE });
      expect(reading, reason).toMatchObject({ state: "unreadable", stoppedAt: "home", reason });
      expect(
        web.requests.every((request) => request.headers["Accept-Encoding"] === "identity"),
      ).toBe(true);
      expect(web.unexpected).toEqual([]);
    }
    // To the www. host of the same site it is followed, and that host's robots file is read.
    const web = siteWeb({
      [`${SITE}/robots.txt`]: robots(),
      [`${SITE}/`]: redirect("https://www.northside-motors.example/"),
      "https://www.northside-motors.example/robots.txt": robots(),
      "https://www.northside-motors.example/": { body: html("Northside", "<p>Hi</p>") },
    });
    const reading = await reader(web).read({ website: SITE });
    expect(reading.state).toBe("read");
    expect(reading.pages).toEqual(["https://www.northside-motors.example/"]);
    expect(web.requests.map((request) => request.url)).toEqual([
      `${SITE}/robots.txt`,
      `${SITE}/`,
      "https://www.northside-motors.example/robots.txt",
      "https://www.northside-motors.example/",
    ]);
    expect(web.unexpected).toEqual([]);
    // And not followed when that host's rules forbid the page.
    const forbidden = siteWeb({
      [`${SITE}/robots.txt`]: robots(),
      [`${SITE}/`]: redirect("https://www.northside-motors.example/"),
      "https://www.northside-motors.example/robots.txt": robots("User-agent: *\nDisallow: /\n"),
    });
    expect(await reader(forbidden).read({ website: SITE })).toMatchObject({
      state: "refused",
      stoppedAt: "home",
      reason: SITE_REASONS.robotsForbids,
    });
    expect(forbidden.unexpected).toEqual([]);
  });
});

describe("where the stand-in may be used", () => {
  it("is named by no file under src/ but its own and the app's wiring", () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        return statSync(path).isDirectory() ? walk(path) : path.endsWith(".ts") ? [path] : [];
      });
    const naming = walk(join(root, "src"))
      .map((path) => relative(root, path).replaceAll("\\", "/"))
      .filter((name) => name !== "src/dealers/fake-site.ts" && name !== "src/app.ts")
      .filter((name) =>
        /fake-site\.js|FakeSiteReader/.test(readFileSync(join(root, name), "utf8")),
      );
    expect(naming).toEqual([]);
  });
});
