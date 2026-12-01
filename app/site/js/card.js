// The card page's own script (GET /account/card; docs/account.md, rule 11), the second script of
// the site and the only one on a page behind a session. It sets Stripe's own card fields into the
// page, asks Stripe to confirm the card set-up, and then posts the page's form. The server reads the
// set-up from Stripe and decides; this script decides nothing.
//
// It has no dependency and makes no request of its own (Stripe.js makes Stripe's). It reads no
// field of ours and sets none: the set-up's id in the form is the server's. It writes only fixed
// words, as text, and never Stripe's own message. With script off nothing runs, and the page's
// sentence about script stays. That this script runs proves script is on, so when Stripe.js did not
// load (blocked by an ad blocker or a firewall) it puts the load sentence in that sentence's place,
// as it does when Stripe's fields fail to load. "Save card" stays disabled, as the page sends it,
// until Stripe's fields say they are ready. test/account-plan.test.ts holds it to this.

(() => {
  const box = document.getElementById("card-fields");
  const form = document.getElementById("card-form");
  const button = document.getElementById("card-save");
  const problem = document.getElementById("card-error");
  if (!box || !form || !button || !problem) return;

  const CHECK_CARD = "Check the card details, or use another card.";
  const NOT_CONFIRMED =
    "The card could not be confirmed just now. Load this page again to try once more.";
  const NOT_LOADED = "The card fields did not load. Load this page again.";
  const say = (words) => {
    problem.textContent = words;
  };
  // The sentence about script stands where the fields go until Stripe says they are ready. When
  // they cannot load, its place takes the sentence that says so.
  const notLoaded = () => {
    const sentence = document.getElementById("card-needs-script");
    if (sentence) {
      sentence.textContent = NOT_LOADED;
    } else {
      say(NOT_LOADED);
    }
  };
  if (typeof window.Stripe !== "function") {
    notLoaded();
    return;
  }

  let stripe;
  let elements;
  try {
    stripe = window.Stripe(box.getAttribute("data-key"));
    elements = stripe.elements({ clientSecret: box.getAttribute("data-secret") });
    const fields = elements.create("payment");
    // Stripe's own word that its fields are drawn, not mount's return, which comes before they are.
    // Only then can "Save card" do anything: until then it stays disabled, as the page sends it.
    fields.on("ready", () => {
      document.getElementById("card-needs-script")?.remove();
      button.disabled = false;
    });
    fields.on("loaderror", notLoaded);
    fields.mount(box);
  } catch {
    notLoaded();
    return;
  }

  let busy = false;
  const again = (words) => {
    say(words);
    busy = false;
    button.disabled = false;
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    button.disabled = true;
    say("");
    let asked;
    try {
      asked = stripe.confirmSetup({ elements, redirect: "if_required" });
    } catch {
      again(NOT_CONFIRMED);
      return;
    }
    Promise.resolve(asked).then(
      (result) => {
        const intent = result?.setupIntent;
        if (intent && (intent.status === "succeeded" || intent.status === "processing")) {
          // The form's own submit, which fires no submit event: the server reads the truth.
          form.submit();
          return;
        }
        const type = result?.error?.type;
        again(type === "card_error" || type === "validation_error" ? CHECK_CARD : NOT_CONFIRMED);
      },
      () => again(NOT_CONFIRMED),
    );
  });
})();
