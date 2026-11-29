// Which pictures the texting provider takes by address. This is a fact about Linq, not about
// listings, and the listings code depends on it: the desk chooses a car's photo only from
// addresses that pass here (choosePhoto in src/listings/desk.ts), and the outbox sends a stored
// photo only when it passes here (resolveCars in src/actions/outbox.ts), so that a row stored
// before this check, or under another provider's list, cannot put a picture in a text that
// Linq would refuse. A change of texting provider means a change of this list.

import type { OutboundPart } from "./types.js";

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
export function withoutPictures(parts: readonly OutboundPart[]): OutboundPart[] {
  const words: OutboundPart[] = [];
  for (const part of parts) {
    if (part.type !== "text") {
      continue;
    }
    const last = words.at(-1);
    if (last?.type === "text") {
      last.value = `${last.value}\n\n${part.value}`;
    } else {
      words.push({ type: "text", value: part.value });
    }
  }
  return words;
}
