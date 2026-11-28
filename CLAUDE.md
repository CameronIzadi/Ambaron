# CARAGENT

Implementation of the always-on car-buying agent specified in `Always-On-Car-Buying-Agent.pdf`.

## Name

The product is called Ambaron (Cameron, 2026-11-27). It is Tolkien's Quenya for "sunrise" (*ambaron* / *Ambaróne* in the Etymologies), in the manner of Palantir, Anduril and Erebor, and it matches the hero's Dawn colour world.

- Through build 16 the mock carried the placeholder name Keyturn. On 2026-11-27, at Cameron's request, every mention and file name in this folder was changed (`ambaron.html`, `ambaron-standalone.html`; the avatar initial is A), and the three published pages were republished under the new name. A copy of the folder from before the change is `C:\Users\Cameron\Agent_Projects\CARAGENT-before-ambaron-rename-2026-11-27.zip`, until he deletes it.
- What still shows the old name: the `kt` abbreviation inside the code (the `kt-` prefix on CSS classes, ids, custom properties and animation names, `data-kt-draw`, the `--k` modifier on the product's messages in How it works), which Cameron chose to leave, and the pictures on the published wording study, which were taken before the rename.
- ambaron.com belongs to someone else (a Turkish shop site, registered to June 2027). ambaron.ai, .co, .io and .app were unregistered on 2026-11-27. Do not write ambaron.com into a page. The name has had a web search only, not a trademark clearance; Amaron, a car-battery brand, is one letter away (from memory, not checked).

## Repository

The project is in the private GitHub repository `CameronIzadi/Ambaron` (created 2026-11-27; branch `main`). The local folder is still named CARAGENT.

- Keep the repository lean. The first push held all sixteen builds and Cameron had it cleaned up the same day (2026-11-27: "I dont know why you pushed a 155k+ LOC to the repo"). It holds the write-up, the current build, the tools and these notes. Not committed: earlier builds, what the scripts generate (the `ambaron.html` fragment, `source/preview/`, the tools' screenshots and recordings) and the full-size image originals (`assets/original/*.png`). `.gitignore` carries those rules. Before a first push of anything large, say what is going in and how big it is.
- `.gitattributes` turns off line-ending conversion for every file, so a build can still be checked by rebuilding it and comparing bytes.
- The picture at the top of `README.md` is `docs/ambaron-home.jpg`, the opening of the newest build. Retake it with `python prototypes/tools/readme_picture.py` whenever the hero changes.
- Commit and push only when Cameron asks.
- Commits and pushes go out as Cameron, and only as Cameron (his rule, 2026-11-27: "whenever you commit you use my account to commit and push and no Co-Authored-By"). The author and committer are his own git identity (`CameronIzadi`, from his global git config) and pushes use his GitHub CLI sign-in. Never set another author or committer, and never add a `Co-Authored-By: Claude ...` line to a commit message. This overrides the attribution line a session adds by default.

## The agent (`app/`)

The agent behind the website is being built in `app/` (started 2026-11-27). It is a fork of Tirwen's always-on texting runtime (`C:\Users\Cameron\Agent_Projects\Tirwen\tirwen-app`, main at `8ba9b55`: TypeScript on Node, Hono, Drizzle, Postgres or PGlite, Linq for texting, the OpenAI Responses API), with its booking domain cut out. The approved plan is `C:\Users\Cameron\.claude\plans\cuddly-snuggling-jellyfish-of-881d0104-e304-46b1-af41-2d71b9439cbf.md`. `app/AGENTS.md` holds the rules the runtime must keep, each with tests; `npm run check` in `app/` (typecheck, lint, tests) must pass before a piece is called done.

Cameron's decisions of 2026-11-27, which the code and any copy about the agent follow:

- **First build is the watch.** A buyer texts the car they want; the agent saves a search, texts matches as photo cards, checks for new cars on a schedule, and sells Plus. Dealer quotes, negotiation and the purchase fee are the next build.
- **Listings come from Visor** (visor.vin's public API, `https://api.visor.vin/v1`). Its licence bars keeping a market archive, training on its data and bulk-storing photos, so only cars shown to or considered for a buyer are stored, with an expiry.
- **Plans.** Free: one listing check a day, 30 texts a month with a soft limit (alerts never stop, a fixed message offers Plus). Plus: $20 a month, two checks a day, about 150 texts. The purchase fee is $199 a car, not the write-up's $399.
- **Models.** GPT-6.1 Terra talks to buyers and writes alerts. GPT-6.2 Sol takes whole hard jobs (dealer threads, negotiation, contracts) and is not swapped in turn by turn, because a switch mid-conversation re-reads the context at full price. No Luna. Model tests stay under $10 of API spend.
- **Alerts.** Code runs the check on schedule, enforces the caps and quiet hours, and fills each car's facts and photo from the stored listing. Terra decides which cars are worth a text and writes the message; "send nothing" is an allowed answer. Not a fixed template fired on every match.
- **No company-side human review** of the agent's work. Cameron: "We are an AI agentic first company."
- **Business numbers rest on evidence, not on the write-up's ratios.** Plan on 2 to 5% of users paying. The consolidated figures are in `finance/Ambaron-Costs-and-Margins.pdf`, built by `python finance/build_margins.py`; the `finance/` folder is git-ignored.

Working rules for `app/`:

- Nothing in `app/` is pushed, and `main` is committed only when Cameron asks. Parallel slices run in git worktrees and may commit on local working branches, as Cameron and with no co-author line.
- Commit regularly on the working branch, in small logical commits (Cameron, 2026-11-27, after each of the first five slices had landed as a single commit of up to 7,686 lines: "Please also commit regularly too. Making this one big commit is not how professional coding work is done"). One commit does one thing a reviewer can read on its own: a fix with its test, one tool, a schema change with its migration, one document. Typecheck and lint pass at each commit where that is practical, and `npm run check` passes at the last. Every worker brief says so, and a worker lists its commits in its report. Merging a working branch keeps its commits: no squash. (My reading: this is about how often and how small, on working branches. Pushing, and committing to `main`, still wait for him to ask.)
- Never open or print an `.env` file, in `app/` or in Tirwen. Cameron copies keys across by hand.
- Tirwen's lessons hold: prepare the shared files before parallel work starts, give each slice its migration numbers up front, prefer a small fix with a test to a rewrite, reach for a maintained library before writing a parser, and say plainly what has not met a live service.

## Orchestration (Cameron's setup, 2026-11-23)

Applies to every session in this project, including nested sessions that take a slice of the task.

- **Lead: Claude Fable 5.2 at high effort.** The lead plans, writes briefs, integrates and decides. It does not hand planning or review verdicts to workers.
- **Workers: Claude Opus 5.5 at high effort.** Spawn them with the `caragent-worker` agent type (`.claude/agents/caragent-worker.md`). If that type is not loaded in the session, use the Agent tool with `model: "opus"` and `effort: "high"`.
- **Nested sessions follow the same shape.** A session started to own a slice runs Fable 5.2 high as its own lead and delegates to Opus 5.5 high workers. Say so in the brief when starting one, and set its model and effort accordingly.
- **Code review: Sol 6.2 at xhigh, headless through the Codex CLI.** Review code before calling a piece done. The producer does not review its own work.

## Design work

- The lead loads the design skill (`artifact-design`) before any visual work, and designs from it.
- A website mock shows where every picture, video and logo goes (a labelled slot with format, aspect ratio and what the shot shows) and carries real motion: a product demo that plays itself, scroll reveals, hover states. No scrolljacking or WebGL showpieces.
- Publish site mocks as a plain page artifact that scrolls like a website. The current mock is https://claude.ai/artifact/7NDmE7mbJDE9Megr2TpbNi.
- Only the current build is kept, in this folder and in the repository (Cameron, 2026-11-27: "only keep the current build in the repo ... There is no point in having previous builds there"). It is `prototypes/build-16/`. A new build is made as `prototypes/build-N+1/` and saved there before it is published; the build before it is removed once the new one is committed, and from then on the earlier version is in git history. So before replacing a build, check that it is committed, and ask Cameron to commit it if it is not (build 2 was lost by overwriting it unsaved). Builds 1 to 15 were removed that day and are not in git history: `prototypes/README.md` says what each one was, and a zip of the folder as it stood is `C:\Users\Cameron\Agent_Projects\CARAGENT-before-cleanup-2026-11-27.zip`, until he deletes it.
- The way in is ONE EMAIL FIELD, not a prompt box. Cameron on build 15 (2026-11-24): "its a texting based ai agent so why do we have a prompt box like it will search through web app? should be like decagon where you type your email to get started." The field is `.kt-signup` in `base.css`, after Decagon's (measured: a pill of about 528 x 73, white at 35% over a 25px blur, an 18px placeholder, a dark 133 x 43 button inside), in the opening and again in the closing under the repeated headline. Nothing sits under either field: he removed "Free to start. No app to install." from the opening and "Free to start. $399 only when you buy a car." from the closing, so the page no longer states the price (the nav's Pricing link has nothing to land on until there is a pricing page; the parked section is `prototypes/build-16/source/parked/70-pricing.html`). Do not bring back a search box, a typewriter placeholder or any control that suggests the page itself searches.
- Borrow the signature IDEA of each reference site (Baseten's isometric diagram, Clay's colour-blocked cards, Modal's terminal, Cursor's diff, Sierra's dotted grid and bento), from all fourteen sites, not just measured values from two or three. Screenshots of the reference sections are in `prototypes/build-16/source/refs/` and the shared brief is `BRIEF.md` beside them. The downloaded reference pages were not kept; measure a live page with the tools when a real number is needed.
- Every part of the page must trace to a part of a reference site that can be shown in a screenshot. Cameron asked for that proof on 2026-11-24 and had a box removed that had none. The checked map for the current build's changes, with before and after pictures, is `prototypes/build-16/sources/` (published at https://claude.ai/artifact/2AEhr6s4782ckwNohMujHK; each new build's page replaces the one at that link). The wording study from build 14 is published at https://claude.ai/artifact/1unWFWBpLdH3PmreE8FZNG. The maps for builds 11 to 15 went with those builds. Update the map when a part is added, and do not credit a site in a code comment without looking at the live page.
- Run an "unslop" pass before publishing (Cameron's reference: x.com/heydamir/status/2115063463063998736). Sentence-case labels, not upper-case mono eyebrows. No status dots or badges that carry no information, no icon tiles on feature rows, no numbering on things that are not a sequence, no made-up precision (video durations, hype figures), no generic taglines. One spacing scale.
- Page copy stays inside what `Always-On-Car-Buying-Agent.pdf` says: plan limits, sourced figures with their "about" and "roughly", who pays whom.
- Wording is studied from the reference sites the same way design is (Cameron, 2026-11-24: "It doesnt say ai agent, they say ai concierge, notetaker ... I shouldnt have to tell you the words, actually examine these company websites to understand this"). Read their copy before writing ours: `python -I prototypes/tools/extract_copy.py <folder of downloaded home pages> <out folder>` writes each page's visible text. What they do, with the lines, is in `prototypes/build-16/source/COPY.md`:
  - The product is named as a familiar thing and who it is for, never "an AI agent". Ambaron is "the AI advocate for car buyers". A dealer's own software is "an AI assistant".
  - The line under the headline is what you get, in three, with the objection removed. Headings state the customer's outcome ("Hosting, handled"), not the feature. Body sentences are a capability, then "so" and what it gives the customer. The pain is named in a run of three and moved past.
  - Quality words (always-on, transparent, consistent, verified, trust) sit on a concrete noun and on something the write-up says the product does. No "trusted by": there are no customers.
  - Use the quality words. Cameron on build 14: "It seems you are adverse to using words like intelligent, reliable". After a review flagged over-claiming I had stripped them out; the fix for an over-claim is to tie the word to a fact, not to drop it. Decagon's channel lines are the shape for a feature line: two adjectives, the thing, what it does, how well ("Fast, intelligent voice AI agents built for natural dialog..."). A feature line never tells the reader how to use the product and never describes what the other side runs (he called the "dealers answer with an AI assistant" line "terrible").
  - Nav words are the reference navs' words: one-word categories, then "Log in" and a short call to action (ours: Product, Channels, Ownership, Pricing / Log in / Get started).
  - Figures say what the customer gets back, as every reference site's figures do ("95% cost reduction", "30 min/day saved"). "~14 hrs to buy a car" read as a cost ("makes it seem like it takes forever"). No grey source or note lines under the figures (Cameron on build 15: "get rid of the grey text below the figures"). He set the third figure's label himself: "$1,153 ... should say below it average saved". That number is the page's worked example, not a measured average: it is a placeholder in a mock, covered only by the footer's "illustrative examples" line, and has to be replaced with a real figure before anything goes live. Do not add further invented results on my own initiative.
  - Then count the repeats ("every", "verified", "in writing") and check each claim against the plan limits. Sol 6.2 caught "alerts within minutes" (a Plus feature), "until the total is inside your limit" (a promised result) and lines that promised how fast dealers answer.
- The hero's colour world is Dawn (Cameron's choice, 2026-11-23). Blue hour and Racing green were dropped.
- `ambaron.html` is a fragment for the artifact host. To open a build locally or send it as a file, use the complete page `ambaron-standalone.html` that `assemble.py` writes beside it. Only the standalone page is committed; run `assemble.py` to write the fragment before publishing.
- The Text, Email, Chat words change on hover, as Decagon's Voice, Chat, Email do (Cameron, 2026-11-24: "on hover changes not click"). Click, tap and keyboard still select.
- The product thread is always shown as an iPhone with an iMessage layout (blue and grey bubbles, contact header, compose bar). Cameron's reference for it (2026-11-23): a light translucent frame with no notch, round header buttons, a large avatar with the name in a pill, 14 to 15px type, a short thread that starts at the top with room below, read receipts, and a photo card with its caption over the image. Not a black bezel with small, packed text.
- A build's sections are edited directly in `prototypes/build-N/source/sections/`. Images are `@@name@@` tokens filled by `assemble.py` from `../assets/`; `python preview.py <section>.html` previews and screenshots one section alone (so several workers can work at once; what it writes to `source/preview/` is not committed); `BRIEF.md` there is the shared worker brief; reference screenshots are in `refs/`.
- Each section is built against ONE named reference section, studied at full size (proportions, what each item carries, type size, the ground it sits on), and compared side by side before it is called done.
- Workers build sections in parallel from a shared `base.css` and brief; the lead builds the hero, integrates, and checks the page with headless Chromium (Python Playwright is installed) at 1440px and 390px before publishing.
- Phones are checked as phones (Cameron on build 15: "make sure the mobile website works properly too"): a touch context (`is_mobile=True, has_touch=True`) at 320, 360, 390 and 430 wide and once in landscape, tapping every control, reading the screenshots at full size, not thumbnails. Below 960px the nav's links live in a menu under the bar (`.kt-nav__sheet`); a percentage width inside an auto-sized grid track is not a constraint (the email field overflowed the phone's column until the hero's column became `minmax(0, 1fr)`).

## Checking motion and load behaviour

Cameron asked for this on 2026-11-24 after spotting a jump in the hero about a second after load ("look at that either through code or ffmpeg ... you can use ffmpeg to break down frames in design animations of other websites"). ffmpeg 8 is installed.

- `prototypes/tools/load_probe.py <page> <width> <height> [font delay ms]` samples the hero's geometry every frame for the first 4.5 seconds with web fonts delayed, and prints every layout shift the browser reports. Run it on any change to the hero. The 2026-11-24 jump was a grid item with `max-width` and auto side margins (the hero's `.wrap`): it was sized by its text, so it moved when the fonts arrived and when the prompt box's example changed. Give such an item `width: 100%`. A second jump, on phones only, came from the prompt box: a textarea with `field-sizing: content` takes its height from its placeholder, so it changed height each time the example text rotated. `prototypes/tools/prompt_box_probe.py <page> [widths]` samples the box and the phone for 16 seconds; one state per width is the pass. A third came from a `max-width` in `ch` on the line under the headline: a `ch` is the width of the font's zero, so the box was narrower until the web font arrived and the line wrapped differently. Use `em` for measures in the hero, and rerun `load_probe.py` at 1440, 1366x650, 1024 and 390 after any change to its words.
- `prototypes/tools/record_frames.py <name> <url or file> <seconds> x,y,w,h ...` records a page load as video with Playwright, splits it into frames with ffmpeg and prints the colour of the given regions over time. Use it to time our fades, and on a reference site to see how its animation is paced before copying the idea.
- `prototypes/tools/record_region.py <out dir> <url or file> <seconds> [selector]` records one part of a page, splits it into frames with ffmpeg at 20 fps, saves a contact sheet and samples the text of the first input every 50 ms. Use it on the reference before building anything that moves, and on ours afterwards to compare. Cameron on build 14: the prompt box "doesnt match other companies either in animation (which was something i mentioned you to do, use ffmpeg to frame by frame understand the company website animations)". Measured 2026-11-24: Lovable's box keeps its opening words and types and deletes the ending at about 30 ms a character, holding each 1.55 s; Perplexity swaps its placeholder every 5 s with a 0.37 s blur crossfade. Both boxes have a toolbar (a choice on the left, a quiet menu and a round icon button on the right) and no labelled send button. Build 15 followed that; build 16 dropped the prompt box altogether (see "ONE EMAIL FIELD" above).
- `prototypes/tools/record_interaction.py <out dir> <url or file> <region selector> <steps>` records how a part responds to hover and focus (it never types or submits), splits the video into frames with ffmpeg and prints the measured styles. Used on Decagon's email field before building ours.
- `prototypes/tools/phone_tour.py <page> <out dir> [width] [height]` walks a page in a touch context, saves every screen at a readable size and taps the steps and the channel words. Run it at 390, 320 and 430 before publishing.
- `prototypes/tools/capture_site_tiles.py` and `capture_site_sections.py` capture a reference site's home page as tiles, or specific sections found by a phrase of their text.

## Generating images (GPT image generation through Codex)

Cameron asked for placeholder images to be generated with GPT images (2026-11-23). On 2026-11-24 he widened it: "You are free to use gpt images if youd like in any capacity for the website." The Codex CLI has `image_generation` enabled, so no API key is needed. Run it from an empty output folder with a writable sandbox and name the files in the prompt:

```bash
cd <empty output folder> && cat <prompt file> | codex exec -m gpt-6.2-sol -c model_reasoning_effort=low -s workspace-write --skip-git-repo-check
```

- Ask for landscape 1536x1024 and crop to the slot's ratio afterwards (Pillow is installed). Two batches of three or four images can run in parallel; each image takes about a minute.
- Put the shared art direction at the top of the prompt, then one paragraph per file. Say "no text, no watermarks, no signage, license plate areas blank". Car badges still come through on recognisable models.
- Photographs of people follow Decagon's (its Voice, Chat and Email pictures; `prototypes/build-16/source/refs/decagon-three.jpg`). Cameron rejected three sets on 2026-11-24 before one passed:
  - "editorial lifestyle photography" with a "warm dawn palette" was "way too fake": glowing sunrises and posed people.
  - The over-correction, "candid documentary, overcast daylight, ordinary clutter", was "terrible. No one is happy, colors are dark."
  - What passed: one person per picture, calm and content with a slight real smile, face visible in side or three-quarter profile and not looking at the camera, bright soft airy high-key light, a clean plain setting in one pale colour with a lot of empty space, simple solid muted clothes, the only prop a phone or laptop. Prompt: `prototypes/build-16/assets/original/prompt.txt`.
  - A front-on, close face came out "a bit fake". The fix: a true side profile seen from further back (framed from the knees up), and the prompt says outright no airbrushed skin, no beauty filter, no perfect symmetry, visible pores and smile lines, "a pleasant, normal-looking person you might know". Generate three candidates with different people and pick one. Prompt: `prototypes/build-16/assets/original/prompt-email.txt`.
  - Nothing goes over a photograph of a person: no product card, no text ("Dont put the text over the 3 people images"). A soft colour wash from one corner is fine; Decagon's has only that.
- The built-in image tool neither lets you choose the image model nor reports which one it used (asked for "gpt images 2.6" on 2026-11-24; the file metadata says only "gpt-image"). Pinning a model means the skill's CLI path, which needs `OPENAI_API_KEY` set in the environment.
- Car photographs vary. Cameron on build 14: "lets get different car photos you keep using the same mazda car in every one". The example search is for a compact SUV, so the three matches are three different cars (grey Honda CR-V, blue Toyota RAV4, red Mazda CX-5), in plain daylight, not sunset. Prompt: `prototypes/build-16/assets/original/prompt-cars.txt`.
- Keep the user's name and project details out of the prompts.
- Save the cropped JPEG as `prototypes/build-N/assets/<name>.jpg`; `assemble.py` embeds it in the page as a data URI wherever a section says `@@name@@`. Keep the full-size original and its prompt in `assets/original/`. The prompts are committed; the PNG originals are git-ignored and stay on this machine, and rejected attempts are not kept.

## Codex review recipe (Windows host)

Needs codex-cli 0.171.0 or newer; 0.160.0 rejects the model with `model_not_found`. Check with `codex --version`; update with `npm install -g @openai/codex@latest`.

Write the prompt to a file, pipe it through stdin, and pass model and effort explicitly (the default in `~/.codex/config.toml` is a different model):

```bash
cd <dir to review> && cat <prompt file> | codex exec -m gpt-6.2-sol -c model_reasoning_effort=xhigh -s read-only --skip-git-repo-check 2>&1 | grep -v rmcp
```

- `-s read-only` is enforced by the sandbox: Codex can read files and run read-only commands, and writes are blocked.
- The final answer follows the `tokens used` line. Warnings about `codex_preferences` and `network_access` being ignored are harmless.
- Allow at least 10 minutes per call at xhigh; run long reviews in the background.
- In the prompt, give absolute paths, tell Codex not to trust the producer's claims, and ask for findings with file and line plus a one-line verdict. Treat its findings as a second opinion to check against the code.
