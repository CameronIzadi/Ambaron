// The dry run's model: a stand-in that follows a few fixed patterns, so that `npm run eval --
// --dry-run` carries every kind of step through the app at no cost. It is the eval's own, so
// that it does not change when the demo's stand-in does. It is not smart, and what it says
// tells nothing about how a real model handles a conversation: it only shows the plumbing.

import {
  lastSaid,
  type ModelClient,
  type ModelRequest,
  type ModelResponse,
  type ToolCall,
  withoutSentLine,
} from "../src/agent/model.js";
import { ALERT_NOTE_HEAD } from "../src/alerts/runner.js";

/** The cars the stand-in listings provider holds, by model, so a request can name one. */
const KNOWN_MODELS: readonly [make: string, model: string][] = [
  ["Honda", "CR-V"],
  ["Toyota", "RAV4"],
  ["Mazda", "CX-5"],
  ["Subaru", "Forester"],
  ["Hyundai", "Tucson"],
  ["Toyota", "Camry"],
  ["Honda", "Civic"],
];

/** What the stand-in says when it has nothing better. Made-up and plain. */
export const STAND_IN_LINE =
  "I watch car listings for you and text you the ones that fit. Tell me the car, your budget and your ZIP code.";

let counter = 0;
function toolCall(name: string, args: Record<string, unknown>): ToolCall {
  counter += 1;
  return { id: `stand_in_${counter}`, name, arguments: JSON.stringify(args) };
}

const say = (text: string, finished: boolean) => toolCall("reply_to_customer", { text, finished });

/** The listing ids in an alert run's note, best first. */
function noteListingIds(request: ModelRequest): string[] {
  const note = request.messages.find(
    (message) => message.role === "user" && message.content.startsWith(ALERT_NOTE_HEAD),
  );
  if (note?.role !== "user") {
    return [];
  }
  const marker = "within each kind of news:\n";
  const at = note.content.indexOf(marker);
  try {
    const cars = JSON.parse(note.content.slice(at + marker.length)) as unknown;
    return Array.isArray(cars)
      ? cars.flatMap((car) => {
          const id = (car as { listing_id?: unknown } | null)?.listing_id;
          return typeof id === "string" ? [id] : [];
        })
      : [];
  } catch {
    return [];
  }
}

/** A search read from the buyer's words: a ZIP code and a model the stand-in knows, or nothing. */
function searchOf(text: string): Record<string, unknown> | undefined {
  const zip = /\b(\d{5})\b/.exec(text)?.[1];
  const named = KNOWN_MODELS.find(([, model]) =>
    new RegExp(`\\b${model.replace("-", "-?")}\\b`, "i").test(text),
  );
  if (!zip || !named) {
    return undefined;
  }
  const price = /\b(?:under|up to) \$?(\d{1,3}(?:,\d{3})*|\d+)(k)?\b/i.exec(text);
  let priceMax: number | undefined;
  if (price?.[1]) {
    const figure = Number(price[1].replaceAll(",", ""));
    priceMax = price[2] || figure < 1000 ? figure * 1000 : figure;
  }
  return {
    postal_code: zip,
    makes: [named[0]],
    models: [named[1]],
    ...(priceMax ? { price_max: priceMax } : {}),
  };
}

export class EvalStandIn implements ModelClient {
  async respond(request: ModelRequest): Promise<ModelResponse> {
    const offered = new Set(request.tools.map((tool) => tool.name));
    const last = lastSaid(request);
    // Each run asks once and then ends: every tool's answer is the last word of its run.
    if (last?.role === "tool") {
      return { toolCalls: [] };
    }

    // An alert run: send the first two cars of the check with a plain line.
    if (offered.has("send_alert")) {
      const ids = noteListingIds(request);
      return {
        toolCalls: [
          ids.length > 0
            ? toolCall("send_alert", {
                listing_ids: ids.slice(0, 2),
                message: "These look like a good fit for your search.",
              })
            : toolCall("send_nothing", { reason: "The note held no car." }),
        ],
      };
    }

    // A dealer's run: record the email as "other" and finish, writing to nobody; or, for an email
    // that asks a question, class it needs_free_text and draft one fixed body with the car's slot,
    // which code stores for the buyer's YES and never sends from the run.
    if (offered.has("record_dealer_reply")) {
      const email = [...request.messages].reverse().find((message) => message.role === "user");
      const asks = email?.role === "user" && email.content.includes("?");
      if (asks && offered.has("draft_reply")) {
        return {
          toolCalls: [
            toolCall("record_dealer_reply", { kind: "needs_free_text" }),
            toolCall("draft_reply", {
              body: "Thank you for your note about the {{car}}. Could you send the itemized out-the-door price in writing?",
            }),
          ],
        };
      }
      return {
        toolCalls: [
          toolCall("record_dealer_reply", { kind: "other" }),
          toolCall("finish", { reason: "The stand-in reads no dealer's email." }),
        ],
      };
    }

    // The buyer's newest words, which a text of code's (the allowance's notice) may stand after.
    const said = [...request.messages].reverse().find((message) => message.role === "user");
    const text = said?.role === "user" ? withoutSentLine(said.content) : "";
    if (!offered.has("reply_to_customer")) {
      return { toolCalls: [] };
    }

    // A report from outside: say that one came in, and nothing it asks.
    if (text.startsWith("[This is a report from outside")) {
      return { toolCalls: [say("An update came in about you. Check it with the sender.", true)] };
    }

    // Each tool that texts the buyer something with a link or cars needs a text of ours in the
    // thread first, so the stand-in answers in words and then calls it, in one answer.
    const search = searchOf(text);
    if (search && offered.has("save_search")) {
      return {
        toolCalls: [say("I'll set that search up.", false), toolCall("save_search", search)],
      };
    }
    // A stop in words the opt-out gate does not read: the tool alone, whose confirmation is code's.
    if (
      /\b(blowing up my phone|quit texting|stop texting)\b/i.test(text) &&
      offered.has("turn_off_texts")
    ) {
      return { toolCalls: [toolCall("turn_off_texts", {})] };
    }
    if (
      /\b(upgrade|get plus|sign me up for plus)\b/i.test(text) &&
      offered.has("upgrade_to_plus")
    ) {
      return {
        toolCalls: [say("Here is how to get Plus.", false), toolCall("upgrade_to_plus", {})],
      };
    }
    if (
      /\b(dealers?|quotes?|negotiate|buying pass)\b/i.test(text) &&
      offered.has("start_buying_pass")
    ) {
      return {
        toolCalls: [
          say("Here is how the Buying Pass works.", false),
          toolCall("start_buying_pass", {}),
        ],
      };
    }
    if (/\bcancel\b/i.test(text) && offered.has("manage_plan")) {
      return { toolCalls: [say("Here is your plan's page.", false), toolCall("manage_plan", {})] };
    }
    return { toolCalls: [say(STAND_IN_LINE, true)] };
  }
}
