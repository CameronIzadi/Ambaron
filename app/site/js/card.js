// The card page's own script (GET /account/card; docs/account.md, rule 11), the second script of
// the site and the only one on a page behind a session. It sets Stripe's own card fields into the
// page, asks Stripe to confirm the card set-up, and then posts the page's form. The server reads the
// set-up from Stripe and decides; this script decides nothing.
//
// It has no dependency and makes no request of its own (Stripe.js makes Stripe's). It reads no
// field of ours and sets none: the set-up's id in the form is the server's. It writes only fixed
// words, as text, and never Stripe's own message. Without Stripe.js (blocked, or script off) it
// leaves the page's sentence about script as it is. test/account-plan.test.ts holds it to this.

(() => {
  const box = document.getElementById("card-fields");
  const form = document.getElementById("card-form");
  const button = document.getElementById("card-save");
  const problem = document.getElementById("card-error");
  if (!box || !form || !button || !problem || typeof window.Stripe !== "function") return;

  const NOT_ACCEPTED = "That card was not accepted. Check the details, or use another card.";
  const NOT_USED = "The card fields could not be used just now. Nothing was changed.";
  const say = (words) => {
    problem.textContent = words;
  };

  let stripe;
  let elements;
  try {
    stripe = window.Stripe(box.getAttribute("data-key"));
    elements = stripe.elements({ clientSecret: box.getAttribute("data-secret") });
    elements.create("payment").mount(box);
  } catch {
    say(NOT_USED);
    return;
  }
  // The fields are in: the sentence about script has said what it had to.
  document.getElementById("card-needs-script")?.remove();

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
      again(NOT_USED);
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
        again(type === "card_error" || type === "validation_error" ? NOT_ACCEPTED : NOT_USED);
      },
      () => again(NOT_USED),
    );
  });
})();
