// A walk through the whole loop on one machine, with nothing connected: an in-memory
// database, a stand-in texting provider, the stand-in catalogue and the scripted demo
// model.
// Part one is a first text, and Ambaron remembering what the buyer says.
// Part two finds them things to buy and texts them the list with its pictures.
// Part three is a payment, which waits for their tap and then fails in fixed words, because
// no payment provider is connected.
// Part four is a report from outside, whose run can only tell them and take notes.
//
// Usage: npm run demo

import { createAmbaron } from "../src/app.js";
import { loadConfig } from "../src/config.js";

const config = loadConfig({
  AMBARON_ENV: "development",
  // The demo's customer is made by the buyer's first text, with no website in front of it.
  SIGNUP_REQUIRED: "off",
  // The payment tool is offered only with this on. Every payment fails when it is sent.
  PAY_ON_BEHALF: "stand-in",
} as NodeJS.ProcessEnv);
const ambaron = createAmbaron(config);
await ambaron.migrate();
if (!ambaron.fakes || !ambaron.fakeCatalogue) {
  throw new Error("the demo expects the stand-in providers");
}
const { messaging } = ambaron.fakes;

const BUYER_NUMBER = "+15550100111";
let shown = 0;
let customerId: string | undefined;

function showNewTexts(): void {
  for (const entry of messaging.sent.slice(shown)) {
    const [first, ...rest] = entry.message.body.split("\n");
    console.log(`  Ambaron -> buyer:  ${first}`);
    for (const line of rest) {
      console.log(`                 ${line}`);
    }
    for (const picture of entry.message.media ?? []) {
      // A product's picture goes by its stored address.
      console.log(`                 [picture: ${picture.url}]`);
    }
  }
  shown = messaging.sent.length;
}

async function buyerTexts(body: string): Promise<void> {
  console.log(`  Buyer -> Ambaron:  ${body}`);
  const taken = await ambaron.router.ingestExternal({
    type: "message.received",
    source: "demo",
    externalId: `demo-${Date.now()}-${Math.random()}`,
    channel: "imessage",
    from: BUYER_NUMBER,
    body,
  });
  if (taken.status === "accepted") {
    customerId = taken.customerId;
  }
  showNewTexts();
}

console.log("\nPART ONE. A first text, and remembering what the buyer says.");

console.log(
  "\n1. The buyer texts Ambaron for the first time. That text creates the buyer's account.\n",
);
await buyerTexts("Hi, I'm Maya");

console.log(
  "\n2. The buyer tells Ambaron something about themselves. It goes on the buyer's card.\n",
);
await buyerTexts("By the way, my shoe size is 8");

console.log("\n3. The buyer asks to be reminded of something. It is kept as a task.\n");
await buyerTexts("Remind me to renew my parking permit");

console.log("\nPART TWO. Things to buy, with their pictures.");

console.log("\n1. The buyer asks. Code searches the stand-in catalogue and stores what it found.");
console.log("   The model names products by id. Code writes the text and attaches each");
console.log("   product's stored picture address.\n");
await buyerTexts("Can you find me a black coat under $200?");
const shownProducts = messaging.sent.at(-1)?.message.media ?? [];
if (shownProducts.length === 0 || !shownProducts.every((picture) => "url" in picture)) {
  throw new Error("the demo expected a text of products with their picture addresses");
}

console.log("\nPART THREE. A payment that needs the buyer's tap.");

console.log(
  "\n1. The buyer asks Ambaron to pay someone. Code records the request and texts the buyer a",
);
console.log("   link. The page names the amount and the payee.\n");
await buyerTexts("Can you pay Halo Nails $45 for my manicure?");
const token = messaging
  .bodies()
  .flatMap((body) => /\/a\/([A-Za-z0-9_-]+)/.exec(body)?.[1] ?? [])
  .at(-1);
if (!token) {
  throw new Error("the demo expected a text with an approval link");
}

console.log(
  "\n2. The buyer taps Approve. No payment provider is connected, so the payment fails in",
);
console.log("   fixed words and the buyer is told.\n");
const tapped = await ambaron.http.request(`/a/${token}`, { method: "POST" });
if (tapped.status !== 200) {
  throw new Error("the demo expected the buyer's tap to be taken");
}
showNewTexts();

console.log("\nPART FOUR. A report from outside.");

console.log("\n1. Our own code hands the router someone else's words about the buyer. That run is");
console.log("   offered only the tools that tell the buyer and take notes.\n");
if (!customerId) {
  throw new Error("the demo expected the buyer's account to exist");
}
await ambaron.router.ingest({
  type: "outside.report",
  source: "demo",
  externalId: `demo-report-${Date.now()}`,
  customerId,
  summary: "Your order has shipped and should arrive on Thursday.",
});
showNewTexts();

console.log(
  "\nNothing left this machine: the texting and catalogue providers here are stand-ins, and no payment provider is connected.\n",
);
await ambaron.close();
