// The check of a VIN that code makes before anything is asked of a decoder (docs/vehicles.md, "The
// VIN's own check"): 17 characters, none of I, O or Q, and the check digit in the ninth place, by
// 49 CFR 565.13 and 565.15 (read 2026-12-06 on law.cornell.edu). Pure: no clock, no decoder.

/** What is wrong with a VIN as typed, for the words a page or a tool gives. */
export type VinProblem = "length" | "letters_ioq" | "characters" | "check_digit";

export type VinCheck = { ok: true; vin: string } | { ok: false; problem: VinProblem };

/** The most characters of a VIN as typed that are read at all. */
export const VIN_TYPED_MAX = 40;

/** 565.13(g): the letters a VIN may hold, with the digits. */
const VIN_SHAPE = /^[A-HJ-NPR-Z0-9]{17}$/;

/** 565.15 Table III: what each letter counts as. */
const LETTER_VALUES: Readonly<Record<string, number>> = {
  A: 1,
  B: 2,
  C: 3,
  D: 4,
  E: 5,
  F: 6,
  G: 7,
  H: 8,
  J: 1,
  K: 2,
  L: 3,
  M: 4,
  N: 5,
  P: 7,
  R: 9,
  S: 2,
  T: 3,
  U: 4,
  V: 5,
  W: 6,
  X: 7,
  Y: 8,
  Z: 9,
};

/** 565.15 Table IV: the weight of each place. */
const WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;

/**
 * The check digit of a VIN of the right shape: the weighted sum of its characters' values, modulo
 * 11, with 10 written as X (565.15(c)). The ninth place itself has weight 0.
 */
export function checkDigitOf(vin: string): string {
  let sum = 0;
  for (let at = 0; at < 17; at += 1) {
    const char = vin[at] ?? "";
    const value = /\d/.test(char) ? Number(char) : (LETTER_VALUES[char] ?? 0);
    sum += value * (WEIGHTS[at] ?? 0);
  }
  const remainder = sum % 11;
  return remainder === 10 ? "X" : String(remainder);
}

/**
 * A VIN as typed, checked. Spaces and dashes inside it are dropped and letters are put in upper
 * case, as people copy a VIN from a card or a windscreen; nothing else is changed or guessed. A VIN
 * whose check digit does not compute is refused: it is mistyped, or not a VIN of a car made for
 * North America since 1981, and either way nothing is asked of the decoder.
 */
export function checkVin(typed: string): VinCheck {
  if (typeof typed !== "string" || typed.length > VIN_TYPED_MAX) {
    return { ok: false, problem: "length" };
  }
  const vin = typed.replace(/[\s-]/g, "").toUpperCase();
  if (vin.length !== 17) {
    return { ok: false, problem: "length" };
  }
  if (!VIN_SHAPE.test(vin)) {
    return { ok: false, problem: /^[A-Z0-9]{17}$/.test(vin) ? "letters_ioq" : "characters" };
  }
  if (vin[8] !== checkDigitOf(vin)) {
    return { ok: false, problem: "check_digit" };
  }
  return { ok: true, vin };
}
