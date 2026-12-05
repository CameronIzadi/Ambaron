// Which pictures the texting provider takes by address. This is a fact about Linq, not about
// listings, and the listings code depends on it: the desk chooses a car's photo only from
// addresses that pass here (choosePhoto in src/listings/desk.ts), and the outbox sends a stored
// photo only when it passes here (resolveCars in src/actions/outbox.ts), so that a row stored
// before this check, or under another provider's list, cannot put a picture in a text that
// Linq would refuse. A change of texting provider means a change of this list.

import type { PictureType } from "./types.js";

/**
 * The most bytes of one picture the app will hold to send. Linq takes up to 100 MB by its
 * pre-upload and 10 MB by address (its API contract, read 2026-12-04); a car's photo is far
 * smaller, and this bounds what one text holds in memory.
 */
export const PICTURE_MAX_BYTES = 5 * 1024 * 1024;

/** The file name's ending for each picture type, for the names code gives the files. */
export const PICTURE_ENDING: Readonly<Record<PictureType, string>> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/heic": ".heic",
};

/**
 * The picture type of some bytes, read from their first bytes alone, or undefined when they are
 * none of the four the app sends as bytes. JPEG, PNG and GIF by their signatures, and HEIC by an
 * ISO box `ftyp` whose major brand is one of HEIF's for HEVC pictures (heic, heix, heim, heis).
 * WebP (RIFF....WEBP), which Linq's pre-upload refuses by name ("Unsupported Types: WebP, SVG"),
 * AVIF and the brand `mif1`, which AVIF shares, and anything else are undefined: never guessed
 * from an address's ending or a host's Content-Type.
 */
export function pictureTypeOf(bytes: Uint8Array): PictureType | undefined {
  const at = (offset: number, ...expected: number[]) =>
    expected.every((value, index) => bytes[offset + index] === value);
  const ascii = (offset: number, text: string) =>
    at(offset, ...[...text].map((character) => character.charCodeAt(0)));
  if (bytes.length >= 3 && at(0, 0xff, 0xd8, 0xff)) {
    return "image/jpeg";
  }
  if (bytes.length >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) {
    return "image/png";
  }
  if (bytes.length >= 6 && (ascii(0, "GIF87a") || ascii(0, "GIF89a"))) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    ascii(4, "ftyp") &&
    ["heic", "heix", "heim", "heis"].some((brand) => ascii(8, brand))
  ) {
    return "image/heic";
  }
  return undefined;
}

/**
 * A text's parts with the pictures `keep` refuses taken out, and neighbouring text parts joined
 * by a blank line, as withoutPictures joins them, because Linq refuses two text parts in a row.
 * The words are all kept, in order.
 */
export function dropPictures<P extends { type: string }>(
  parts: readonly (P | Words)[],
  keep: (part: P, index: number) => boolean,
): (P | Words)[] {
  const out: (P | Words)[] = [];
  parts.forEach((part, index) => {
    if (isWords(part)) {
      const last = out.at(-1);
      if (last !== undefined && isWords(last)) {
        last.value = `${last.value}\n\n${part.value}`;
      } else {
        out.push({ type: "text", value: part.value });
      }
    } else if (keep(part, index)) {
      out.push(part);
    }
  });
  return out;
}

/** A part of words. */
type Words = { type: "text"; value: string };

function isWords(part: { type: string }): part is Words {
  return part.type === "text";
}

/**
 * Linq's list of image types for a media part given by `url`, from its documentation on
 * docs.linqapp.com (the page "Create a new chat" and the guide "Attachments"), read on
 * 2026-11-29. It lists neither .webp nor .avif. Linq says it checks the file's actual content
 * and works out the type itself, so an ending on this list is needed and is not proof that
 * Linq will take the picture: a refusal is still handled when the text is sent
 * (src/channels/linq.ts).
 */
export const SENDABLE_PICTURE_ENDINGS: readonly string[] = [
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".heic",
  ".heif",
  ".tif",
  ".tiff",
  ".bmp",
];

/**
 * Whether a picture's address ends, in its path, decoded and lower-cased, in one of the
 * endings Linq lists. The query and the fragment are not part of the path, so "a.jpg?w=640"
 * passes and "a?f=.jpg" does not. An address that cannot be parsed or decoded does not pass.
 */
export function isSendablePicture(address: string): boolean {
  let path: string;
  try {
    path = decodeURIComponent(new URL(address).pathname).toLowerCase();
  } catch {
    return false;
  }
  return SENDABLE_PICTURE_ENDINGS.some((ending) => path.endsWith(ending));
}

/** A stored photo address as it may be sent: itself when it passes, otherwise no photo. */
export function sendablePhoto(address: string | null): string | null {
  return address !== null && isSendablePicture(address) ? address : null;
}

/**
 * Added to a text's own idempotency key for the second request that carries its words without
 * its pictures, after the provider refused the first (src/channels/linq.ts). It is a different
 * request, so it needs a key of its own. Every key the code gives an action is 40 hexadecimal
 * characters (idempotencyKey in src/core/ids.ts), so no action's own key holds a colon and
 * none can be another's key with this added.
 */
export const WITHOUT_PICTURES_KEY_SUFFIX = ":without-pictures";

/**
 * A text's parts without its pictures: the text parts alone, in order, with neighbouring text
 * parts joined by a blank line into one, because Linq refuses two text parts in a row.
 */
export function withoutPictures<P extends { type: string }>(
  parts: readonly (P | Words)[],
): Words[] {
  return dropPictures(parts, () => false).filter(isWords);
}
