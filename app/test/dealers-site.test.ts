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
const WWW = "https://www.northside-motors.example";
const AGENT = "AmbaronBot/1.0 (+https://example.org/bot)";
const NOW = new Date("2026-11-29T15:00:00.000Z");

const robots = (text = ROBOTS_OPEN): HeldAnswer => ({ body: text, type: "text/plain" });
const redirect = (location: string): HeldAnswer => ({ status: 301, headers: { location } });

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
    /** More answers, by their whole address. */
    more?: Record<string, HeldAnswer>;
  } = {},
) {
  const web = siteWeb(
    {
      [`${SITE}/robots.txt`]: options.robots ?? robots(),
      [`${SITE}/`]: options.home ?? homeLinking(links),
      ...Object.fromEntries(Object.entries(pages).map(([path, page]) => [`${SITE}${path}`, page])),
      ...options.more,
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

  it("takes an inquiry form only on positive evidence, and the contact page's when several qualify", async () => {
    const inquiry = (marker: string) =>
      `<form id="${marker}"><input type="email" name="email"><textarea name="comments"></textarea></form>`;
    for (const form of [
      // An email and a name, but no message: not shown to be an inquiry.
      `<form><input name="first_name"><input type="email" name="email"></form>`,
      `<form><input type="email" name="email"><input type="password" name="password"><textarea name="m"></textarea></form>`,
      `<form><input type="email" name="newsletter_email"><textarea name="comments"></textarea></form>`,
      `<form><input type="email" name="email"><textarea name="comments"></textarea><input name="employer"></form>`,
      `<form><input type="email" name="email"><textarea name="comments"></textarea><input name="appraisal_mileage"></form>`,
      `<form><input name="q"><input type="email" name="email"><textarea name="m"></textarea></form>`,
    ]) {
      const { reading } = await readSite({}, {}, { home: { body: html("Northside", form) } });
      expect(reading.form, form.slice(0, 60)).toBeNull();
    }
    const { reading } = await readSite(
      {
        "/contact/": { body: html("Contact", inquiry("on-contact")) },
        "/staff/": { body: html("Staff", inquiry("on-staff")) },
      },
      {},
      {
        home: homeLinking({ "/staff/": "Staff", "/contact/": "Contact" }, inquiry("on-home")),
      },
    );
    expect(reading.form?.url).toBe(`${SITE}/contact/`);
  });

  it("says a phone demand is unknown when the form had more fields than are read, and never false", async () => {
    const many = Array.from({ length: 45 }, (_, at) => `<input name="f${at}">`).join("");
    const { reading } = await readSite(
      {
        "/contact/": {
          body: html(
            "Contact",
            `<form><input type="email" name="email"><textarea name="m"></textarea>${many}<input type="tel" name="phone" required></form>`,
          ),
        },
      },
      { "/contact/": "Contact" },
    );
    expect(reading.form?.complete).toBe(false);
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
    }
  });

  it("applies the group that names our product token alone, and the * group only when none does", async () => {
    // RFC 9309 section 2.2.1: a "*" that forbids a path our own group allows does not keep us out,
    // and our own group's "Disallow" holds where "*" allows.
    const ours = await readSite(
      { "/contact/": { body: html("Contact", "<p>x</p>") } },
      { "/contact/": "Contact" },
      {
        robots: robots("User-agent: *\nDisallow: /contact/\n\nUser-agent: AmbaronBot\nAllow: /\n"),
      },
    );
    expect(ours.reading.pages).toEqual([`${SITE}/`, `${SITE}/contact/`]);
    const theirs = await readSite(
      {},
      { "/contact/": "Contact" },
      {
        robots: robots("User-agent: AmbaronBot\nDisallow: /contact/\n\nUser-agent: *\nAllow: /\n"),
      },
    );
    expect(theirs.reading.pages).toEqual([`${SITE}/`]);
    expect(theirs.web.requests.map((request) => request.url)).not.toContain(`${SITE}/contact/`);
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

  it("compares paths written the same way, with escapes of letters decoded and of a slash kept", async () => {
    const cases: [string, string, boolean][] = [
      ["Disallow: /contact/", "/%63ontact/", false],
      ["Disallow: /%63ontact/", "/contact/", false],
      ["Disallow: /%7Estaff/", "/~staff/", false],
      ["Disallow: /~staff/", "/%7estaff/", false],
      ["Disallow: /a%2Fb/", "/a%2fb/", false],
      ["Disallow: /a%2Fb/", "/a/b/", true],
      ["Disallow: /a/b/", "/a%2Fb/", true],
    ];
    for (const [rule, path, read] of cases) {
      const { reading } = await readSite(
        { [path]: { body: html("Contact", "<p>x</p>") } },
        { [path]: "Contact" },
        { robots: robots(`User-agent: *\n${rule}\n`) },
      );
      expect(reading.pages.length, `${rule} for ${path}`).toBe(read ? 2 : 1);
    }
  });

  it("refused stops the reading at robots, and anything but a usable answer or a 404 or 410 leaves it unread", async () => {
    const challenge = html("Just a moment...", "<p>Checking your browser</p>");
    for (const [answer, state, reason] of [
      [{ status: 403 }, "refused", SITE_REASONS.robotsRefused],
      [{ status: 401 }, "refused", SITE_REASONS.robotsRefused],
      [{ status: 429 }, "refused", SITE_REASONS.robotsRefused],
      [{ body: challenge }, "refused", SITE_REASONS.challenge],
      [{ body: challenge, type: "text/plain" }, "refused", SITE_REASONS.challenge],
      [
        {
          body: `User-agent: *\nAllow: /\n# <script src="/cdn-cgi/challenge-platform/x"></script>`,
          type: "text/plain",
        },
        "refused",
        SITE_REASONS.challenge,
      ],
      [{ status: 503 }, "unreadable", SITE_REASONS.robotsFailed],
      [{ status: 500 }, "unreadable", SITE_REASONS.robotsFailed],
      [{ status: 400 }, "unreadable", SITE_REASONS.robotsFailed],
      [{ status: 302 }, "unreadable", SITE_REASONS.robotsFailed],
      [{ status: 204 }, "unreadable", SITE_REASONS.robotsFailed],
      [{ body: html("Page not found", "<p>Sorry</p>") }, "unreadable", SITE_REASONS.robotsFailed],
      [
        { chunks: ["User-agent: *\nAllow: /\n", "#".repeat(600 * 1024)], type: "text/plain" },
        "unreadable",
        SITE_REASONS.robotsTooComplex,
      ],
    ] as const) {
      const web = siteWeb({ [`${SITE}/robots.txt`]: answer });
      const reading = await reader(web).read({ website: SITE });
      expect(reading, JSON.stringify(answer).slice(0, 80)).toMatchObject({
        state,
        stoppedAt: "robots",
        reason,
      });
      expect(web.requests).toHaveLength(1);
    }
    for (const status of [404, 410]) {
      const absent = await readSite({}, {}, { robots: { status } });
      expect(absent.reading.state).toBe("read");
      expect(absent.reading.pages).toEqual([`${SITE}/`]);
    }
  });

  it("is not parsed when it is over a bound, however small the file", async () => {
    // A thousand agents over a thousand rules: some 30 KB, and a million copies in the parser.
    const agents = Array.from({ length: 1000 }, (_, at) => `User-agent: bot${at}`).join("\n");
    const rules = Array.from({ length: 1000 }, (_, at) => `Disallow: /p${at}`).join("\n");
    const groups = Array.from({ length: 2500 }, (_, at) => `User-agent: b${at}\nDisallow: /x`).join(
      "\n",
    );
    for (const text of [
      `${agents}\n${rules}\n`,
      groups,
      `User-agent: *\nDisallow: /${"a".repeat(3000)}\n`,
      `User-agent: *\n${"Disallow: /aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n".repeat(1200)}`,
      `${"Sitemap: /s\n".repeat(20_001)}`,
    ]) {
      const web = siteWeb({ [`${SITE}/robots.txt`]: robots(text) });
      expect(await reader(web).read({ website: SITE }), text.slice(0, 40)).toMatchObject({
        state: "unreadable",
        stoppedAt: "robots",
        reason: SITE_REASONS.robotsTooComplex,
      });
    }
  });

  it("follows a robots redirect only to /robots.txt on the same site, checked first", async () => {
    // To the www host's robots file: followed, its rules apply, and it is that host's file too.
    const followed = siteWeb({
      [`${SITE}/robots.txt`]: redirect(`${WWW}/robots.txt`),
      [`${WWW}/robots.txt`]: robots("User-agent: *\nDisallow: /staff/\n"),
      [`${SITE}/`]: homeLinking({ "/staff/": "Staff" }),
    });
    const reading = await reader(followed).read({ website: SITE });
    expect(reading.state).toBe("read");
    expect(followed.requests.map((request) => request.url)).toEqual([
      `${SITE}/robots.txt`,
      `${WWW}/robots.txt`,
      `${SITE}/`,
    ]);
    for (const location of [
      "/sitemap.xml",
      `${WWW}/`,
      `${WWW}/robots.txt?x=1`,
      "https://other-dealer.example/robots.txt",
      "https://user@www.northside-motors.example/robots.txt",
      "https://www.northside-motors.example:443/robots.txt",
      "http://www.northside-motors.example/robots.txt",
    ]) {
      const web = siteWeb({ [`${SITE}/robots.txt`]: redirect(location) });
      expect(await reader(web).read({ website: SITE }), location).toMatchObject({
        state: "unreadable",
        stoppedAt: "robots",
        reason: SITE_REASONS.robotsFailed,
      });
      expect(
        web.requests.map((request) => request.url),
        location,
      ).toEqual([`${SITE}/robots.txt`]);
    }
    // Back to a robots file already asked for, or on past two redirects: not asked again.
    const loop = siteWeb({
      [`${SITE}/robots.txt`]: redirect(`${WWW}/robots.txt`),
      [`${WWW}/robots.txt`]: redirect(`${SITE}/robots.txt`),
    });
    expect(await reader(loop).read({ website: SITE })).toMatchObject({
      state: "unreadable",
      stoppedAt: "robots",
      reason: SITE_REASONS.robotsFailed,
    });
    expect(loop.requests).toHaveLength(2);
  });

  it("is unreadable when it does not answer in time", async () => {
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
    for (const status of [401, 403, 429]) {
      const web = siteWeb({ [`${SITE}/robots.txt`]: robots(), [`${SITE}/`]: { status } });
      const reading = await reader(web).read({ website: SITE });
      expect(reading).toMatchObject({
        state: "refused",
        stoppedAt: "home",
        reason: SITE_REASONS.refused,
        pages: [],
      });
      expect(web.requests.map((request) => request.url)).toEqual([
        `${SITE}/robots.txt`,
        `${SITE}/`,
      ]);
    }
  });

  it("stays a refusal when letting the connection go fails", async () => {
    const web = siteWeb({
      [`${SITE}/robots.txt`]: robots(),
      [`${SITE}/`]: { status: 403, body: "Forbidden", releaseFails: true },
    });
    expect(await reader(web).read({ website: SITE })).toMatchObject({
      state: "refused",
      stoppedAt: "home",
      reason: SITE_REASONS.refused,
    });
  });

  it("on a later page, by status or by challenge, keeps what the earlier pages showed and asks nothing after it", async () => {
    const staff = staffPage([
      { name: "X", title: "Internet Sales Manager", address: "x@northside-motors.example" },
      { name: "Y", title: "Sales Consultant", address: "y@northside-motors.example" },
    ]);
    for (const [answer, reason] of [
      [{ status: 403 }, SITE_REASONS.refused],
      [{ status: 429 }, SITE_REASONS.refused],
      [{ body: html("Just a moment...", "<p>Checking</p>") }, SITE_REASONS.challenge],
      [{ body: html("Access Denied", "<p>No</p>") }, SITE_REASONS.challenge],
      [
        { body: `<script src="/_sec/cp_challenge/x.js"></script>`, type: "text/plain" },
        SITE_REASONS.challenge,
      ],
    ] as const) {
      const { reading, web } = await readSite(
        { "/contact-us/": answer, "/staff/": staff },
        {},
        {
          home: homeLinking(
            { "/contact-us/": "Contact", "/staff/": "Staff" },
            `<p>Sales: sales@northside-motors.example</p><footer>Powered by DealerOn</footer>`,
          ),
        },
      );
      expect(reading, reason).toMatchObject({
        state: "refused",
        stoppedAt: "later_page",
        reason,
        pages: [`${SITE}/`],
        siteMaker: "DealerOn",
        address: { address: "sales@northside-motors.example", kind: "role" },
      });
      expect(web.requests.map((request) => request.url)).toEqual([
        `${SITE}/robots.txt`,
        `${SITE}/`,
        `${SITE}/contact-us/`,
      ]);
    }
  });

  it("at the www host's robots file, on the home page or a later one, is recorded at robots and nothing more is asked", async () => {
    const home = siteWeb({
      [`${SITE}/robots.txt`]: robots(),
      [`${SITE}/`]: redirect(`${WWW}/`),
      [`${WWW}/robots.txt`]: { status: 403 },
    });
    expect(await reader(home).read({ website: SITE })).toMatchObject({
      state: "refused",
      stoppedAt: "robots",
      reason: SITE_REASONS.robotsRefused,
    });
    expect(home.requests.map((request) => request.url)).toEqual([
      `${SITE}/robots.txt`,
      `${SITE}/`,
      `${WWW}/robots.txt`,
    ]);
    const later = siteWeb({
      [`${SITE}/robots.txt`]: robots(),
      [`${SITE}/`]: homeLinking({ "/contact/": "Contact", "/staff/": "Staff" }),
      [`${SITE}/contact/`]: redirect(`${WWW}/contact/`),
      [`${WWW}/robots.txt`]: { body: html("Just a moment...", "<p>Checking</p>") },
    });
    const reading = await reader(later).read({ website: SITE });
    expect(reading).toMatchObject({
      state: "refused",
      stoppedAt: "robots",
      reason: SITE_REASONS.challenge,
      pages: [`${SITE}/`],
    });
    expect(later.requests.map((request) => request.url)).toEqual([
      `${SITE}/robots.txt`,
      `${SITE}/`,
      `${SITE}/contact/`,
      `${WWW}/robots.txt`,
    ]);
  });

  it("with a challenge page served as 200 on the home page is refused", async () => {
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
    const cases: [
      HeldAnswer,
      Record<string, HeldAnswer>,
      Record<string, readonly string[]>,
      object,
    ][] = [
      [
        redirect("https://another-dealer.example/"),
        {},
        {},
        { stoppedAt: "home", reason: SITE_REASONS.redirectAway },
      ],
      [
        redirect("http://northside-motors.example/"),
        {},
        {},
        { stoppedAt: "home", reason: SITE_REASONS.redirectAway },
      ],
      [
        // The www host's robots file is asked for first, and its name is not public.
        redirect(`${WWW}/`),
        {},
        { "www.northside-motors.example": ["10.0.0.7"] },
        { stoppedAt: "robots", reason: SITE_REASONS.notPublic },
      ],
      [
        redirect(`${WWW}/a`),
        {
          [`${WWW}/robots.txt`]: robots(),
          [`${WWW}/a`]: redirect("/b"),
          [`${WWW}/b`]: redirect("/c"),
        },
        {},
        { stoppedAt: "home", reason: SITE_REASONS.tooManyRedirects },
      ],
      [
        // Back to an address already asked for: not asked again.
        redirect("/a"),
        { [`${SITE}/a`]: redirect("/") },
        {},
        { stoppedAt: "home", reason: SITE_REASONS.repeated },
      ],
      [{ status: 302 }, {}, {}, { stoppedAt: "home", reason: SITE_REASONS.failed }],
    ];
    for (const [home, more, names, expected] of cases) {
      const web = siteWeb({ [`${SITE}/robots.txt`]: robots(), [`${SITE}/`]: home, ...more }, names);
      const reading = await reader(web).read({ website: SITE });
      expect(reading, JSON.stringify(expected)).toMatchObject({ state: "unreadable", ...expected });
      expect(new Set(web.requests.map((request) => request.url)).size).toBe(web.requests.length);
    }
  });

  it("follows a redirect to the www host after reading that host's robots file, and not where it forbids", async () => {
    const web = siteWeb({
      [`${SITE}/robots.txt`]: robots(),
      [`${SITE}/`]: redirect(`${WWW}/`),
      [`${WWW}/robots.txt`]: robots(),
      [`${WWW}/`]: { body: html("Northside", "<p>Hi</p>") },
    });
    const reading = await reader(web).read({ website: SITE });
    expect(reading.state).toBe("read");
    expect(reading.pages).toEqual([`${WWW}/`]);
    expect(web.requests.map((request) => request.url)).toEqual([
      `${SITE}/robots.txt`,
      `${SITE}/`,
      `${WWW}/robots.txt`,
      `${WWW}/`,
    ]);
    const forbidden = siteWeb({
      [`${SITE}/robots.txt`]: robots(),
      [`${SITE}/`]: redirect(`${WWW}/`),
      [`${WWW}/robots.txt`]: robots("User-agent: *\nDisallow: /\n"),
    });
    expect(await reader(forbidden).read({ website: SITE })).toMatchObject({
      state: "refused",
      stoppedAt: "robots",
      reason: SITE_REASONS.robotsForbids,
    });
    expect(forbidden.requests.map((request) => request.url)).toEqual([
      `${SITE}/robots.txt`,
      `${SITE}/`,
      `${WWW}/robots.txt`,
    ]);
  });

  it("checks a redirect in full before any robots file is asked for on its behalf", async () => {
    for (const location of [
      "https://user@www.northside-motors.example/",
      "https://user:pw@www.northside-motors.example/",
      "https://www.northside-motors.example:443/",
      "https://www.northside-motors.example:8443/",
      "//www.northside-motors.example:443/",
      "https:www.northside-motors.example:443/",
      "https://www.northside-motors.example\t:443/",
      "https://93.184.215.14/",
      "https://www.other-dealer.example/",
    ]) {
      const web = siteWeb({ [`${SITE}/robots.txt`]: robots(), [`${SITE}/`]: redirect(location) });
      expect(await reader(web).read({ website: SITE }), location).toMatchObject({
        state: "unreadable",
        stoppedAt: "home",
        reason: SITE_REASONS.redirectAway,
      });
      expect(
        web.requests.map((request) => request.url),
        location,
      ).toEqual([`${SITE}/robots.txt`, `${SITE}/`]);
    }
  });

  it("checks a link in full before any robots file is asked for on its behalf, against the page's base", async () => {
    const { reading, web } = await readSite(
      {},
      {},
      {
        home: {
          body: html(
            "Northside",
            `<a href="https://user@www.northside-motors.example/contact/">Contact</a>
             <a href="https://www.northside-motors.example:443/staff/">Staff</a>
             <a href="//other-dealer.example/about/">About</a>`,
          ),
        },
      },
    );
    expect(reading.pages).toEqual([`${SITE}/`]);
    expect(web.requests.map((request) => request.url)).toEqual([`${SITE}/robots.txt`, `${SITE}/`]);
    // A base element is honoured, and what it gives is held to the same site.
    const based = await readSite(
      {},
      {},
      {
        home: {
          body: html(
            "Northside",
            `<a href="contact/">Contact</a>`,
            `<base href="https://www.northside-motors.example/en/">`,
          ),
        },
        more: {
          [`${WWW}/robots.txt`]: robots(),
          [`${WWW}/en/contact/`]: { body: html("Contact", "<p>x</p>") },
        },
      },
    );
    expect(based.reading.pages).toEqual([`${SITE}/`, `${WWW}/en/contact/`]);
    const elsewhere = await readSite(
      {},
      {},
      {
        home: {
          body: html(
            "Northside",
            `<a href="contact/">Contact</a>`,
            `<base href="https://other-dealer.example/">`,
          ),
        },
      },
    );
    expect(elsewhere.web.requests.map((request) => request.url)).toEqual([
      `${SITE}/robots.txt`,
      `${SITE}/`,
    ]);
  });

  it("keeps a page's address without its query or fragment, and follows no link to a form's action", async () => {
    const { reading, web } = await readSite(
      {
        "/contact/?utm_source=jo.pell%40mail.example": {
          body: html(
            "Contact",
            `<form action="/contact/submit"><input type="email" name="email"><textarea name="m"></textarea></form>`,
          ),
        },
      },
      {},
      {
        home: {
          body: html(
            "Northside",
            `<a href="/contact/?utm_source=jo.pell%40mail.example#top">Contact</a>
             <a href="/lead/send">Our team</a>
             <form action="/lead/send"><input type="email" name="email"></form>`,
          ),
        },
      },
    );
    expect(reading.pages).toEqual([`${SITE}/`, `${SITE}/contact/`]);
    expect(reading.form?.url).toBe(`${SITE}/contact/`);
    expect(JSON.stringify(reading)).not.toContain("utm_source");
    expect(web.requests.map((request) => request.url)).not.toContain(`${SITE}/lead/send`);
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
