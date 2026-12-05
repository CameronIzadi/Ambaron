// A dealer's photo, fetched by the app itself so that it can be handed to the texting provider as
// bytes (PHOTO_DELIVERY=upload; docs/listings.md, "Photos sent as bytes"). Some dealers' photo
// hosts refuse the texting provider's own fetcher (Linq answered HTTP 400, code 1005, "media URL
// returned 403", on 2026-12-04), and the provider then refuses the whole text, so the app reads
// the photo and the provider never asks the dealer's host.
//
// A photo's address comes from the listings provider, which is outside content, so it is held to
// the public web exactly as a dealer's own site is (src/dealers/site-net.ts): https with no
// credentials and no port, a public host name, every address the name leads to an eligible
// global unicast one, the request made once to a checked address, and each redirect checked in
// full before it is followed, at most PHOTO_MAX_REDIRECTS of them. One deadline covers every hop;
// the body is read under a cap; the type is decided from the bytes alone. Nothing is asked twice.
//
// Nothing of a photo is kept: its bytes live in memory for the one send they are read for and are
// written to no disk, database or cache. A photo that cannot be read is left out, with its cause.
//
// Never run against a real photo host through this code.

import { PICTURE_MAX_BYTES, pictureTypeOf } from "../channels/pictures.js";
import type {
  PictureLeftOut,
  PictureLeftOutCause,
  PictureSource,
  PictureType,
} from "../channels/types.js";
import {
  isPublicAddress,
  pinnedFetch,
  publicSiteUrl,
  readCapped,
  type SiteFetch,
  type SiteLookup,
  type SiteResponse,
  systemLookup,
} from "../dealers/site-net.js";
import { isPublicHost } from "./desk.js";

/** How long one photo may take, every hop and its body included. */
export const PHOTO_FETCH_MS = 8_000;

/** The most redirects one photo follows; one more is a refusal. */
export const PHOTO_MAX_REDIRECTS = 3;

/**
 * The name the app gives itself to a photo host: our own product token, never a browser's. A host
 * that refuses an unknown agent refuses this one too, and the photo is left out.
 */
export const PHOTO_USER_AGENT = "AmbaronPhotos/1.0";

/** The types the app asks for: the four the texting provider takes as bytes. */
const ACCEPT = "image/jpeg, image/png, image/gif, image/heic";

export interface PhotoFetchOptions {
  /** Looks a name up. Tests pass their own. */
  lookup?: SiteLookup;
  /** Makes one request to a checked address. Tests pass their own. */
  fetch?: SiteFetch;
  timeoutMs?: number;
  maxBytes?: number;
}

type Read =
  | { ok: true; bytes: Uint8Array; contentType: PictureType }
  | { ok: false; leftOut: PictureLeftOut };

const leftOut = (cause: PictureLeftOutCause, status?: number): Read => ({
  ok: false,
  leftOut: status === undefined ? { cause } : { cause, status },
});

/**
 * Why an address may not be asked for, or undefined when it may: "not_https" for anything but a
 * plain https address (credentials, a port, too long, not written as the parser writes it),
 * "private_address" for a host that names a machine by number or a name inside a network.
 */
export function photoAddressFault(value: string): "not_https" | "private_address" | undefined {
  if (publicSiteUrl(value) !== undefined) {
    return undefined;
  }
  if (!URL.canParse(value)) {
    return "not_https";
  }
  const url = new URL(value);
  const plain =
    url.protocol === "https:" && url.username === "" && url.password === "" && url.port === "";
  return plain && url.hostname !== "" && !isPublicHost(url.hostname)
    ? "private_address"
    : "not_https";
}

/** The dealer-photo source the Linq adapter is handed when PHOTO_DELIVERY is "upload". */
export class DealerPhotoSource implements PictureSource {
  private readonly lookup: SiteLookup;
  private readonly fetch: SiteFetch;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;

  constructor(options: PhotoFetchOptions = {}) {
    this.lookup = options.lookup ?? systemLookup;
    this.fetch = options.fetch ?? pinnedFetch;
    this.timeoutMs = options.timeoutMs ?? PHOTO_FETCH_MS;
    this.maxBytes = Math.min(options.maxBytes ?? PICTURE_MAX_BYTES, PICTURE_MAX_BYTES);
  }

  /**
   * The photo at `url` as bytes of a type the provider takes, or why it is left out. One request
   * a hop, each to a checked address, inside one deadline that the caller's signal also ends.
   * Never throws.
   */
  async bytesOf(url: string, signal: AbortSignal): Promise<Read> {
    if (signal.aborted) {
      return leftOut("timed_out");
    }
    const abort = new AbortController();
    let stopLate = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      stopLate = () => {
        abort.abort();
        resolve("late");
      };
      timer = setTimeout(stopLate, this.timeoutMs);
    });
    signal.addEventListener("abort", stopLate, { once: true });
    try {
      let address = url;
      for (let hop = 0; hop <= PHOTO_MAX_REDIRECTS; hop += 1) {
        const answer = await this.once(address, abort.signal, late);
        if (answer.kind === "done") {
          return answer.read;
        }
        if (hop === PHOTO_MAX_REDIRECTS) {
          // One redirect more than the limit: the host would not give the photo here.
          return leftOut("host_refused", answer.status);
        }
        address = answer.location;
      }
      return leftOut("host_refused");
    } catch {
      return leftOut("unreachable");
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stopLate);
    }
  }

  /** One hop: the address checked, its name looked up and checked, one request, its answer. */
  private async once(
    address: string,
    signal: AbortSignal,
    late: Promise<"late">,
  ): Promise<
    { kind: "done"; read: Read } | { kind: "redirect"; status: number; location: string }
  > {
    const done = (read: Read) => ({ kind: "done" as const, read });
    const fault = photoAddressFault(address);
    if (fault !== undefined) {
      return done(leftOut(fault));
    }
    const checked = new URL(address);
    if (signal.aborted) {
      return done(leftOut("timed_out"));
    }
    // The wait is cut at the deadline, but the lookup itself cannot be cancelled: node:dns/promises'
    // lookup takes no signal, so one that hangs runs on in the background, holding nothing of ours.
    const looked = this.lookup(checked.hostname).catch(() => "noName" as const);
    const found = await Promise.race([looked, late]);
    if (found === "late" || signal.aborted) {
      return done(leftOut("timed_out"));
    }
    if (found === "noName" || found.length === 0) {
      return done(leftOut("unreachable"));
    }
    const pinned = found[0];
    if (pinned === undefined || !found.every((entry) => isPublicAddress(entry.address))) {
      return done(leftOut("private_address"));
    }
    let response: SiteResponse | undefined;
    try {
      const sent = this.fetch(
        checked.href,
        {
          headers: {
            "User-Agent": PHOTO_USER_AGENT,
            Accept: ACCEPT,
            // A compressed body would be larger than the bytes the cap counts.
            "Accept-Encoding": "identity",
          },
          signal,
        },
        pinned,
      );
      sent.catch(() => {});
      const answered = await Promise.race([sent, late]);
      if (answered === "late") {
        // An answer that comes after the deadline is let go unread.
        sent.then(
          (later) => later.release(),
          () => {},
        );
        return done(leftOut("timed_out"));
      }
      response = answered;
      const status = response.status;
      if (status >= 300 && status < 400) {
        const location = response.headers.get("location");
        if (location === null || !URL.canParse(location, checked.href)) {
          return done(leftOut("host_refused", status));
        }
        return { kind: "redirect", status, location: new URL(location, checked.href).href };
      }
      if (status < 200 || status >= 300) {
        return done(leftOut("host_refused", status));
      }
      const encoding = (response.headers.get("content-encoding") ?? "").trim().toLowerCase();
      if (encoding !== "" && encoding !== "identity") {
        // Bytes that are not the picture itself are not a picture the provider takes.
        return done(leftOut("not_a_type"));
      }
      const reading = readCapped(response, this.maxBytes);
      reading.catch(() => {});
      const body = await Promise.race([reading, late]);
      if (body === "late") {
        return done(leftOut("timed_out"));
      }
      if (body === "tooLarge") {
        return done(leftOut("too_large"));
      }
      const contentType = pictureTypeOf(body);
      if (contentType === undefined) {
        return done(leftOut("not_a_type"));
      }
      return done({ ok: true, bytes: body, contentType });
    } catch {
      return done(signal.aborted ? leftOut("timed_out") : leftOut("unreachable"));
    } finally {
      if (response) {
        try {
          await response.release();
        } catch {
          // Letting go never changes what the answer was.
        }
      }
    }
  }
}
