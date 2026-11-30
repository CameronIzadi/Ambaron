// The stand-in reader of dealer sites, for tests and the demo. It reads nothing: it answers each
// website with the reading a test held for it, or as a site it could not read. Only the app's
// wiring may name it (test/dealers-site.test.ts holds that), and production refuses it.

import { type DealerSiteReader, SITE_REASONS, type SiteReading } from "./site.js";

export class FakeSiteReader implements DealerSiteReader {
  readonly name = "stand-in";
  /** Every website it was asked to read, in order. */
  readonly asked: string[] = [];
  private readonly readings = new Map<string, SiteReading>();

  /** Holds the reading a website is answered with. */
  hold(website: string, reading: SiteReading): void {
    this.readings.set(website, reading);
  }

  async read(site: { website: string }): Promise<SiteReading> {
    this.asked.push(site.website);
    const held = this.readings.get(site.website);
    if (held) {
      return { ...held, pages: [...held.pages] };
    }
    return {
      state: "unreadable",
      stoppedAt: "home",
      reason: SITE_REASONS.other,
      pages: [],
      address: null,
      form: null,
      formByScript: false,
      siteMaker: null,
      hiddenAddressSeen: false,
      readAt: new Date(),
    };
  }
}
