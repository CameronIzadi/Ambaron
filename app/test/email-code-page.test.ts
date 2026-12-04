// "Check your email", the page where an emailed six-digit code is typed: designed and not built
// (src/account/email-code-page.ts says so). Until the piece that builds email sign-in wires it,
// this holds the page to what every private page is held to, and to the one field a phone's
// keyboard can fill.

import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { emailCodePage } from "../src/account/email-code-page.js";

const INPUT = { email: "maya@example.com", formToken: "f".repeat(64) };

function mainOf(html: string): string {
  return html.slice(html.indexOf("<main>"), html.indexOf("</main>"));
}

describe("the page where an emailed code is typed", () => {
  it("says where the code went and takes six digits in one field a phone can fill", () => {
    const main = mainOf(emailCodePage(INPUT));
    expect(main).toContain('<h1 class="kt-signin__h1">Check your email.</h1>');
    expect(main).toContain(
      'We sent a 6-digit code to <span class="kt-signin__address">maya@example.com</span>.',
    );
    expect(main).toMatch(
      /<input class="kt-signin__code" type="text" id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="\[0-9\]\{6\}" minlength="6" maxlength="6" required/,
    );
    expect(main).toContain(">Send a new code</button>");
    expect(main).toContain(">Use a different address</a>");
    expect(main).toContain("The code works once and for 10 minutes.");
  });

  it("is a private page: no script, no style of its own, nothing from another host", () => {
    for (const html of [emailCodePage(INPUT), emailCodePage({ ...INPUT, problem: "code" })]) {
      expect(html).not.toMatch(/<script|<style|<[^>]*\sstyle=|<[^>]*\son[a-z]+=|https?:|@import/i);
      expect(html).toContain('<meta name="robots" content="noindex">');
    }
  });

  it("escapes the address and the token, and names a wrong code beside its field", () => {
    const html = emailCodePage({ email: `<b>"x"@example.com`, formToken: `"><i>` });
    expect(html).toContain("&lt;b&gt;&quot;x&quot;@example.com");
    expect(html).not.toContain('<b>"x"');
    expect(html).toContain('name="form" value="&quot;&gt;&lt;i&gt;"');
    const wrong = mainOf(emailCodePage({ ...INPUT, problem: "code" }));
    expect(wrong).toContain('<p class="kt-signin__error" id="code-problem">');
    expect(wrong).toContain('aria-invalid="true" aria-describedby="code-problem"');
  });

  it("is served by no route yet: no file of the app names it", () => {
    const folder = fileURLToPath(new URL("../src/", import.meta.url));
    const files = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((file) =>
      file.endsWith(".ts"),
    );
    expect(files.length).toBeGreaterThan(100);
    for (const file of files) {
      if (file.replaceAll("\\", "/") === "account/email-code-page.ts") {
        continue;
      }
      expect(readFileSync(`${folder}${file}`, "utf8"), file).not.toMatch(
        /email-code-page|emailCodePage/,
      );
    }
  });

  it("draws the code beside the form as six marks and never as digits, whatever was typed", () => {
    const pictureOf = (html: string) =>
      html.slice(html.indexOf('<div class="pc pc--mail"'), html.indexOf("</section>"));
    const one = pictureOf(emailCodePage(INPUT));
    const other = pictureOf(
      emailCodePage({
        email: "someone.else@example.org",
        formToken: "0".repeat(64),
        problem: "code",
      }),
    );
    expect(one).toContain(
      '<p class="pc-mail__code"><i></i><i></i><i></i><b></b><i></i><i></i><i></i></p>',
    );
    // The form asks for six digits, so the picture holds none a visitor could type: the only
    // number in its words is how long the code lasts.
    const words = one.replace(/<[^>]*>/g, " ");
    expect(words).toContain("10 minutes");
    expect(words.replace(/10 minutes/g, "")).not.toMatch(/\d/);
    expect(other).toBe(one);
    expect(one).not.toMatch(/maya|example\.com/);
  });
});
