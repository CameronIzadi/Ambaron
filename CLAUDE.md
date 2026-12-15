# Working on Ambaron

Ambaron helps people find, buy and own a car. Read the [project overview](README.md)
and the [application rules](app/AGENTS.md) before editing the runtime. The
[architecture guide](app/docs/architecture.md) and the feature documents under
`app/docs/` describe the contracts that the implementation must keep.

## Working practices

- Keep changes small enough to review independently. Include tests with behavior changes.
  Use an imperative `type(area)` subject and explain the reason for the change in the body.
- Use the maintainer's configured GitHub identity for maintainer work. Do not add automated
  co-author trailers. Keep personal settings and working notes in ignored local files.
- Never open, print or commit an environment file containing credentials. The operator
  manages service keys. Use the built-in stand-ins and fictional data for local work.
- Review changes involving payments, authentication, deletion, personal data, schema
  migrations or outbound messages against the relevant contracts before merging.
  Add migrations in order and leave committed migrations unchanged.
- Run `npm run check` from `app/` before completing a change. Follow the instructions
  in [app/README.md](app/README.md) for the real PostgreSQL tests when changing
  database behavior. Report what was tested and which integrations used stand-ins.

## Site and prototypes

- Use the Ambaron name and `ambaron.ai` for the site. Keep design references,
  unedited media, local captures and planning notes outside version control.
- Follow the [prototype guide](prototypes/README.md). Preserve the original line
  endings when rebuilding generated assets. Check both mobile and desktop layouts,
  including text wrapping, motion and the page during loading.
- Keep website claims consistent with implemented features. Obtain the owner's
  approval for design changes before publishing them. When the hero changes,
  refresh `docs/ambaron-home.jpg` using `python prototypes/tools/readme_picture.py`.
