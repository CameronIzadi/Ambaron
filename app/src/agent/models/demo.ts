import {
  lastSaid,
  type ModelClient,
  type ModelRequest,
  type ModelResponse,
  type ToolCall,
  withoutSentLine,
} from "../model.js";

let counter = 0;
function toolCall(name: string, args: Record<string, unknown>): ToolCall {
  counter += 1;
  return { id: `demo_${counter}`, name, arguments: JSON.stringify(args) };
}

function reply(text: string): ModelResponse {
  return { toolCalls: [toolCall("reply_to_customer", { text, finished: true })] };
}

/**
 * A stand-in for the language model, for the local demo only. It follows a few fixed
 * patterns so the plumbing can be seen working without an API key. It is not smart and it
 * is never used when OPENAI_API_KEY is set.
 */
export class DemoModel implements ModelClient {
  async respond(request: ModelRequest): Promise<ModelResponse> {
    // The note code wrote stands last in a run's first question. It is not what was said.
    const last = lastSaid(request);
    const offered = new Set(request.tools.map((tool) => tool.name));

    // After a tool result: decide the next step from what the tool said.
    if (last?.role === "tool") {
      const result = safeParse(last.content);
      const previous = findLastCalls(request);
      // A fact was saved a moment ago: greet the buyer by their name, or say it is kept.
      const saved = previous.find((call) => call.name === "update_card");
      if (saved && result.ok === true) {
        const fact = safeParse(saved.arguments);
        return fact.field === "name" && typeof fact.value === "string"
          ? reply(`Nice to meet you, ${fact.value}. What can I do for you?`)
          : reply("Got it, I will remember that.");
      }
      const listed = previous.find((call) => call.name === "create_task");
      if (listed && result.ok === true) {
        return reply("It is on your list.");
      }
      const paid = previous.find((call) => call.name === "propose_payment");
      if (paid && result.status === "waiting_for_buyer_approval") {
        return reply("Nothing is paid until you approve it on that page.");
      }
      // Products were found and stored: show the buyer the first few. Code writes the text.
      const searched = previous.find((call) => call.name === "find_products");
      if (searched && offered.has("show_products") && Array.isArray(result.products)) {
        const ids = result.products.flatMap((entry: unknown) => {
          const id = (entry as { product_id?: unknown } | null)?.product_id;
          return typeof id === "string" ? [id] : [];
        });
        if (ids.length > 0) {
          return { toolCalls: [toolCall("show_products", { product_ids: ids.slice(0, 3) })] };
        }
        return reply("I could not find one. Sorry.");
      }
      // After show_products there is nothing to add: code texts the buyer the list itself.
      return { toolCalls: [] };
    }

    // The buyer's words, without the line code puts in front of them to say when the buyer sent them.
    const text = last?.role === "user" ? withoutSentLine(last.content) : "";

    // A report from outside: tell the buyer what it says.
    if (text.startsWith("[This is a report from outside")) {
      const report = safeParse(text.slice(text.indexOf("{")));
      return reply(
        typeof report.summary === "string" && report.summary.trim()
          ? report.summary
          : "An update came in for you.",
      );
    }

    // "Hi, I'm Maya": save the buyer's name, then greet them (next turn).
    const named = /\bI(?:'m| am) ([A-Z][a-z]+)\b/.exec(text);
    if (offered.has("update_card") && named?.[1]) {
      return { toolCalls: [toolCall("update_card", { field: "name", value: named[1] })] };
    }

    // "... my shoe size is 8": save the fact, then say so (next turn).
    const fact = /\bmy ([a-z ]{2,40}?) is ([\w.$ ]{1,40}?)[.!]*$/i.exec(text);
    if (offered.has("update_card") && fact?.[1] && fact[2]) {
      return {
        toolCalls: [toolCall("update_card", { field: fact[1].trim(), value: fact[2].trim() })],
      };
    }

    // "... remind me to renew my parking permit": keep it as a task.
    const task = /\bremind me to (.{3,180}?)[?.!]*$/i.exec(text);
    if (offered.has("create_task") && task?.[1]) {
      return { toolCalls: [toolCall("create_task", { title: task[1].trim() })] };
    }

    // "... pay Halo Nails $45 for my manicure": ask to pay. Code sends the buyer the page to tap.
    const payment =
      /\bpay (?:my )?([A-Za-z][\w' ]{0,60}?) \$(\d{1,5})(?: for (.{1,180}?))?[?.!]*$/i.exec(text);
    if (offered.has("propose_payment") && payment?.[1] && payment[2]) {
      return {
        toolCalls: [
          toolCall("propose_payment", {
            amount_cents: Number(payment[2]) * 100,
            payee: payment[1].trim(),
            reason: payment[3]?.trim() || "what the buyer asked for",
          }),
        ],
      };
    }

    // "... find me a black coat under $200?": search the catalogue, then show (next turn).
    const product = /\bfind me an? ([a-z ]+?)(?: under \$?(\d+))?[?.!]*$/i.exec(text);
    if (offered.has("find_products") && product?.[1]) {
      return {
        toolCalls: [
          toolCall("find_products", {
            what: product[1].trim(),
            ...(product[2] ? { max_price_dollars: Number(product[2]) } : {}),
          }),
        ],
      };
    }

    if (offered.has("reply_to_customer")) {
      return reply(
        "I can look for things to buy, remember what you tell me and keep a list of things to do. What would you like?",
      );
    }
    return { toolCalls: [] };
  }
}

function safeParse(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function findLastCalls(request: ModelRequest): ToolCall[] {
  for (let i = request.messages.length - 1; i >= 0; i -= 1) {
    const message = request.messages[i];
    if (message?.role === "assistant_tool_calls") {
      return message.calls;
    }
  }
  return [];
}
