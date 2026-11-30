// The website's files (stylesheets, the one script, pictures and fonts), read once into memory
// when the server starts and served under addresses that hold a hash of each file's bytes.
//
// The files are in app/site/, found from this module and never from the working directory, so
// the same code finds them from src/site/ in development and from dist/site/ after a build.
// Nothing a request asks for ever reaches the file system: a request names an address, and an
// address is looked up in the map made at start.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";

/** The site's folder: app/site/, beside src/ and dist/. */
export const SITE_FOLDER = fileURLToPath(new URL("../../site/", import.meta.url));

/** The folders whose files are served. Parts (site/parts/) are read by the pages, never served. */
const SERVED_FOLDERS = ["css", "js", "img", "fonts"] as const;

/** Every kind of file the site serves, with the type it is served as. Any other file stops the start. */
const TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/** A served file's name, before its hash: letters, digits and dashes, so an address needs no escaping. */
const STEM = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

/** The headers every served file carries: kept for a year, since a changed file has a new address. */
export const ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable";

/** The whole answer to an address the site does not serve. Fixed words. */
export const ASSET_NOT_FOUND = "Not found.";

export interface Asset {
  /** Its path inside site/, as a page names it: "css/base.css". */
  file: string;
  /** The last part of its address: "base.0123456789.css". */
  name: string;
  /** Its whole address: "/assets/base.0123456789.css". */
  address: string;
  type: string;
  body: Uint8Array;
}

export class SiteFileError extends Error {}

interface Store {
  byFile: Map<string, Asset>;
  byName: Map<string, Asset>;
}

let store: Store | undefined;

/** The files under one served folder, as paths inside site/, in a fixed order. Dot files are skipped. */
function listFiles(folder: string): string[] {
  const out: string[] = [];
  const walk = (inside: string) => {
    for (const entry of readdirSync(join(SITE_FOLDER, inside)).sort()) {
      if (entry.startsWith(".")) {
        continue;
      }
      const path = posix.join(inside, entry);
      if (statSync(join(SITE_FOLDER, path)).isDirectory()) {
        walk(path);
      } else {
        out.push(path);
      }
    }
  };
  walk(folder);
  return out;
}

function addressed(file: string, body: Uint8Array): Asset {
  const extension = posix.extname(file);
  const type = TYPES[extension];
  const stem = posix.basename(file, extension);
  if (type === undefined || !STEM.test(stem)) {
    throw new SiteFileError(`site: ${file} is not a file the site can serve`);
  }
  const hash = createHash("sha256").update(body).digest("hex").slice(0, 10);
  const name = `${stem}.${hash}${extension}`;
  return { file, name, address: `/assets/${name}`, type, body };
}

/**
 * A stylesheet, without its comments, with each url() replaced by the address of the file it names, which must be one the
 * site serves, named relative to the sheet ("../fonts/x.woff2"). A url() that names anything else (a
 * data: address, another host, a missing file) stops the start: the pages' headers would block it.
 */
function withAddresses(file: string, text: string, served: ReadonlyMap<string, Asset>): string {
  // The sheets' comments are for whoever edits them, and one may well mention url(): they are
  // left out of what is served, so only a real url() is read.
  const bare = text.replace(/\/\*[\s\S]*?\*\//g, "");
  return bare.replace(/url\(\s*(["']?)([^"')]*)\1\s*\)/g, (_whole, _quote, target: string) => {
    const named = posix.normalize(posix.join(posix.dirname(file), target));
    const asset = served.get(named);
    if (asset === undefined || /^[a-z][a-z0-9+.-]*:|^\//i.test(target)) {
      throw new SiteFileError(`site: ${file} has a url() that names no file the site serves`);
    }
    return `url("${asset.address}")`;
  });
}

function load(): Store {
  const byFile = new Map<string, Asset>();
  const byName = new Map<string, Asset>();
  // An address keeps a file's name and drops its folder, so two files of one name in two folders
  // would read as one file to anyone looking at the addresses.
  const names = new Set<string>();
  const add = (asset: Asset) => {
    const plain = posix.basename(asset.file);
    if (names.has(plain)) {
      throw new SiteFileError(`site: two files would be served under one name: ${asset.file}`);
    }
    names.add(plain);
    byFile.set(asset.file, asset);
    byName.set(asset.name, asset);
  };
  const files = SERVED_FOLDERS.flatMap((folder) => listFiles(folder));
  // Everything but the stylesheets first, so a stylesheet can be given the addresses it names.
  for (const file of files.filter((f) => posix.extname(f) !== ".css")) {
    add(addressed(file, new Uint8Array(readFileSync(join(SITE_FOLDER, file)))));
  }
  for (const file of files.filter((f) => posix.extname(f) === ".css")) {
    const text = withAddresses(file, readFileSync(join(SITE_FOLDER, file), "utf8"), byFile);
    add(addressed(file, new TextEncoder().encode(text)));
  }
  return { byFile, byName };
}

/** The site's files, read on first use and kept. A file the site cannot serve throws here. */
export function siteAssets(): ReadonlyMap<string, Asset> {
  store ??= load();
  return store.byFile;
}

/**
 * The address of a file in site/, for a page to write into its markup: assetPath("css/base.css").
 * Throws for a file that does not exist, so a page that names a missing file fails when it is
 * built, at start, and never serves a dead link.
 */
export function assetPath(file: string): string {
  const asset = siteAssets().get(file);
  if (asset === undefined) {
    throw new SiteFileError(`site: no file ${file} in site/`);
  }
  return asset.address;
}

/** The served file with this name ("base.0123456789.css"), or undefined. Never a path. */
export function assetNamed(name: string): Asset | undefined {
  siteAssets();
  return store?.byName.get(name);
}

/** A stylesheet's text as the loader serves it, against the files loaded at start. For the tests. */
export function addressStylesheet(file: string, text: string): string {
  return withAddresses(file, text, siteAssets());
}
