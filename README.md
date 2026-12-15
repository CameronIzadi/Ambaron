# Ambaron

Ambaron helps car buyers track listings and work out what they’ll pay before they visit a dealer. Tell it what you want, what you can spend, and how far you’ll travel. It saves the search and watches for changes.

![Ambaron’s homepage showing a text alert for a 2022 Honda CR-V EX listed at $25,480 and the buyer asking for the out-the-door price](docs/ambaron-home.jpg)

## From a listing to a written quote

The CR-V in the [homepage example](app/site/parts/home/10-hero.html) lists for **$25,480**. Add the dealer fee, sales tax, title, and registration, and the estimated total comes to **$28,516–$28,827**. A written quote from the dealer is a separate step.

- **Watch the market.** Ambaron checks saved searches on a schedule, compares prices with similar listings, and flags new matches, price drops, and cars that have sold.
- **Check the numbers.** Compare cars side by side, estimate the out-the-door cost, or submit a dealer quote or repair estimate for a line-by-line check.
- **Contact dealers.** The optional Buying Pass lets a buyer approve a list of dealers to contact. Ambaron requests written quotes and tracks replies. The buyer approves the exact wording of a counteroffer or acceptance by text.
- **After purchase.** Owners can save vehicles, check recalls by model year, track renewal dates, and request repair estimates from local shops.

## Run the demo

Use Node.js 20.19 or later and npm 11. The [pinned Node version](app/.node-version) matches the development environment.

```sh
cd app
npm ci
npm run demo
```

The demo follows a buyer looking for a CR-V or RAV4 under $30,000 near Miami. It advances the clock to show new listings, a price drop, and a sale, then compares two cars. It uses in-memory Postgres, a scripted model, and simulated providers. It needs no API keys and sends no messages or payments.

From the same directory, use `npm run dev` to serve the site at [localhost:3000](http://127.0.0.1:3000/) or `npm run check` to type-check, lint, and run the tests.

## Integration status

The app runs locally. Visor listing searches, OpenAI model calls, Linq texting, and Stripe test checkout have each had limited live testing. Buying Pass sales are off by default. Dealer outreach, negotiation, and repair booking have been exercised with simulated providers. The site uses example listings and prices.

See the [integration notes](app/README.md#what-is-not-built-or-not-yet-run) before connecting external services.

## Inside the repository

| Area | Where to start |
| --- | --- |
| Server and agent | [App guide](app/README.md) · [Architecture](app/docs/architecture.md) · [Configuration](app/.env.example) |
| Search and pricing | [Listings](app/docs/listings.md) · [Saved searches](app/docs/searches.md) · [Alerts](app/docs/alerts.md) · [Estimates](app/docs/estimate.md) |
| Quotes and ownership | [Document checks](app/docs/check.md) · [Buying Pass](app/docs/pass.md) · [Dealers](app/docs/dealers.md) · [Owner tools](app/docs/owner-agent.md) |
| Website | [Page templates](app/site/parts/) · [Styles](app/site/css/) · [Public routes](app/src/http/site.ts) |
| Product and design history | [Original brief](Always-On-Car-Buying-Agent.pdf) · [Prototype history](prototypes/README.md) · [Build 17](prototypes/build-17/) |
