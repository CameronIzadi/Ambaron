// The stand-in line lookup, for tests and the demo (LINE_LOOKUP=stand-in): answers from a map it
// is given and asks nobody. A number it was not told about is "unknown", which is never called.
// Production refuses it (checkReachingSettings in src/config.ts).

import type { LineLookup, LineType } from "./provider.js";

export class StandInLineLookup implements LineLookup {
  readonly name = "stand-in" as const;
  /** Every number asked about, in order. */
  readonly asked: string[] = [];
  /** Numbers the lookup fails for, as a lookup that could not say. */
  readonly failing = new Set<string>();
  private readonly lines: Map<string, LineType>;

  constructor(lines: Iterable<readonly [string, LineType]> | Record<string, LineType> = {}) {
    this.lines = new Map(
      Symbol.iterator in Object(lines)
        ? (lines as Iterable<readonly [string, LineType]>)
        : Object.entries(lines as Record<string, LineType>),
    );
  }

  /** Tells the stand-in what a number is. */
  set(phone: string, type: LineType): void {
    this.lines.set(phone, type);
  }

  async lineType(phone: string): Promise<LineType> {
    this.asked.push(phone);
    if (this.failing.has(phone)) {
      throw new Error("the stand-in lookup could not say");
    }
    return this.lines.get(phone) ?? "unknown";
  }
}
