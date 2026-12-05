/**
 * Whether a published address's domain accepts mail, asked of DNS once before the address is
 * taken into the dealer list (docs/dealers.md, "How a dealer is reached"). SES's best practices
 * ask that addresses "refer to domains with valid MX records", and a bounce counts against the
 * whole account, so an address whose domain names no mail server is never written to.
 *
 * NEVER RUN AGAINST DNS in a test: every test passes the stand-in. The real lookup has met no
 * live resolver.
 *
 * One MX query, one try on each name server (Node's Resolver, `tries: 1`), within a short bound;
 * no loop of tries. The answers, from Node's dns page and RFC 7505 (read 2026-12-05):
 * - "accepts": at least one MX record names a host.
 * - "null_mx": the only MX is RFC 7505's null MX, preference 0 and the root "." as its exchange:
 *   "a domain does not accept email". Root exchanges in any other shape are "not_known".
 * - "no_mx": the domain exists and has no MX record (ENODATA, or an empty answer). A domain with an
 *   A record and no MX may still take mail by RFC 5321's fallback; it is counted as not taking it
 *   here, a known limit.
 * - "no_domain": the name does not exist (ENOTFOUND).
 * - "not_known": anything else, a timeout, a refusal or a failure on the way. Never counted as
 *   reachable and never recorded as a no; asked again when the dealer's site is next read.
 */

import { Resolver } from "node:dns/promises";
import type { MailServerCheck } from "../db/schema/pass.js";

export type { MailServerCheck };

/** The answers that say the domain takes no mail: a no, recorded with its day. */
export const NO_MAIL_SERVER: readonly MailServerCheck[] = ["null_mx", "no_mx", "no_domain"];

export interface MailServers {
  /** Whether the domain accepts mail. Never throws. */
  check(domain: string): Promise<MailServerCheck>;
}

/** How long the one lookup may take, all name servers together. */
export const MX_LOOKUP_MS = 5_000;

type MxRecord = { priority: number; exchange: string };

/**
 * What an MX answer says. By RFC 7505, section 3, a null MX is a single record with preference 0
 * and the root as its exchange (Node gives the root as "", a zone file writes "."): only that
 * shape is "null_mx". An answer of root exchanges in any other shape (another preference, or more
 * than one record) is malformed, and is "not_known", never a no.
 */
export function checkOfRecords(records: readonly MxRecord[]): MailServerCheck {
  if (records.length === 0) {
    return "no_mx";
  }
  const isRoot = (record: MxRecord) => {
    const exchange = record.exchange.trim();
    return exchange === "" || exchange === ".";
  };
  if (records.some((record) => !isRoot(record))) {
    return "accepts";
  }
  return records.length === 1 && records[0]?.priority === 0 ? "null_mx" : "not_known";
}

/** What a failed lookup says, by Node's error codes: only "no data" and "not found" are answers. */
export function checkOfError(error: unknown): MailServerCheck {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code: unknown }).code
      : undefined;
  if (code === "ENODATA") {
    return "no_mx";
  }
  if (code === "ENOTFOUND") {
    return "no_domain";
  }
  return "not_known";
}

/** The part of Node's Resolver the lookup uses. Tests pass one of their own: none reaches DNS. */
export interface MxResolver {
  resolveMx(name: string): Promise<MxRecord[]>;
  cancel(): void;
}

/** The real lookup, through Node's own resolver and the system's name servers. */
export class DnsMailServers implements MailServers {
  constructor(
    private readonly options: {
      timeoutMs?: number;
      /** A resolver for one lookup. Node's own, with one try on each name server, unless a test sets it. */
      resolver?: (timeoutMs: number) => MxResolver;
    } = {},
  ) {}

  async check(domain: string): Promise<MailServerCheck> {
    const name = domain.trim().toLowerCase();
    if (name === "") {
      return "not_known";
    }
    const bound = this.options.timeoutMs ?? MX_LOOKUP_MS;
    // A resolver of its own, so that cancelling it at the bound cancels this lookup alone.
    const resolver = this.options.resolver?.(bound) ?? new Resolver({ timeout: bound, tries: 1 });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), bound);
    });
    const lookup = resolver.resolveMx(name);
    // Cancelled at the bound, the lookup rejects after the race is over: that is handled here.
    lookup.catch(() => {});
    try {
      const answer = await Promise.race([lookup, late]);
      if (answer === "late") {
        resolver.cancel();
        return "not_known";
      }
      return checkOfRecords(answer);
    } catch (error) {
      return checkOfError(error);
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * The stand-in: every domain accepts mail unless a test has given it another answer. It reaches
 * nothing, and keeps each domain it was asked about.
 */
export class StandInMailServers implements MailServers {
  readonly asked: string[] = [];
  private readonly answers = new Map<string, MailServerCheck>();

  /** The answer for one domain from now on. */
  answer(domain: string, check: MailServerCheck): void {
    this.answers.set(domain.trim().toLowerCase(), check);
  }

  async check(domain: string): Promise<MailServerCheck> {
    const name = domain.trim().toLowerCase();
    this.asked.push(name);
    return this.answers.get(name) ?? "accepts";
  }
}
