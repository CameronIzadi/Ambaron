# Taking a page apart

`take_apart.py` reads a live public page the way a visitor's browser does and writes down how it is
built: where every section, card and item sits, the type, every motion and what drives it. The recorders
beside it (`record_frames.py`, `record_region.py`, `record_interaction.py`) show what a motion looks like
frame by frame; this tool says how it is made. Use both.

```bash
python prototypes/tools/take_apart.py <out dir> <url>                      # 1440, 1024 and 390 wide
python prototypes/tools/take_apart.py <out dir> <url> --widths 1440,390    # other widths
python prototypes/tools/take_apart_many.py <root dir> <list file> [jobs]   # a list of `<site> <page> <url>`
```

It needs Python with Playwright's Chromium, and ffmpeg on the path. A page takes two to five minutes.

## What it does on the page

1. Opens the page at each width (a touch phone below 700 wide) with its instruments added before the
   page's own scripts.
2. Waits for the load, declines a consent banner when one of the usual decline buttons is there, and
   takes any other cookie notice out of its own view without answering it.
3. Wheels down the page 140 px at a time, as a visitor does, and a short way back up.
4. Reads the finished page: outline, layout, type, styles, media, controls.
5. At the first width, puts the pointer on up to 28 controls, one of each kind, and reads what changed.
   At phone width, taps the button that opens the navigation menu.
6. Cuts the recording of the visit into two pictures with ffmpeg: the first seconds, and the walk.

It never types, submits or signs in, and it sends no keyboard input. It clicks two things only:

- a consent banner's decline button: a plain `<button>`, outside any form and any link, inside a block
  that speaks of cookies or consent, whose whole name is one of a fixed list of decline labels, and only
  when the click lands on that button;
- at phone width, the button in the header that opens the navigation menu: one that says "menu" or
  "navigation", or one marked as closed (`aria-expanded="false"`) whose name is not a cart, a search, a
  sign-in or the like, outside any form and link, and again only when the tap lands on it.

**The browser says what it is.** It uses no borrowed browser name and does nothing to hide the mark of
an automated browser (`navigator.webdriver` stays true, the name stays `HeadlessChrome`). A page that
answers with a refusal (401, 403, 407, 429, 451, 503) or a bot check is written down as blocked
(`blocked.txt`, `blocked.jpg`), nothing on it is touched, and the other widths are not asked. The tool
never tries to get past a check. The older recorders in this folder keep the same rule.

**A page of ours reaches nothing outside this machine.** An address that is a file on this machine,
`localhost` or a loopback address is our own page. For those the browser is started with three locks,
before the first request: no host name but this machine's resolves, every other address is sent to a
proxy port where nothing listens, and a route refuses whatever is left; service workers are off. An
address that could be read two ways (`127.1`, one with an `@` or a backslash) is not accepted at all.

## What it writes

In `<out dir>/<width>/`:

| file | what is in it |
|---|---|
| `outline.json` | The page's sections in order: box, ground colour, padding, the width of the content inside and where it starts, headings, what the section holds. |
| `layout.json` | Every grid and flex container: the tracks, gaps and alignment the browser computed, each item's box inside it, its radius, ground, border, shadow and padding, how the items fell into rows (`placed`), and for the main containers the rules the page wrote for them, with the media query each sits in (`authored`, `itemAuthored`). |
| `type.json` | Each kind of text: family, size, weight, line height, letter spacing, the elements it is on, how much text is set in it, the width it runs to. The fonts loaded and the `@font-face` rules. |
| `motion.json` | Five parts, below. |
| `scripts.json` | The marks of a framework or library in the page, the motion libraries named in each script, which script started which motion (`drives`), and the source text around each such call (`callSites`). |
| `media.json` | Videos (box, file size, length, autoplay, loop, muted, poster), large images with their shapes and formats, canvases, frames, Lottie players. |
| `controls.json` | The navigation and its items, the menus that open on hover, the phone menu, the footer, and every form, field and button with its box and styles. Read only. |
| `text.txt` | The page's visible words. |
| `top.jpg`, `page.jpg` | The first screen, and the whole page after the walk. |
| `load-sheet.jpg`, `walk-sheet.jpg` | Frames of the first seconds (8 a row) and of the walk down the page. `walk.webm` is kept at the first width for the recorders' own tools. |

Beside the widths, `reading.md` puts the three side by side in words and tables: start there. `run.json`
says what happened at each width.

### The five parts of `motion.json`

- `declared`: what the style sheets say. Every `@keyframes`; each rule with a transition or an animation
  that matches an element on this page; each `:hover` rule that matches; the rules for scroll snap, sticky
  position, scroll and view timelines; the custom properties that hold easings, durations, radii and
  spacing; the media queries with how many rules sit in each. Sheets on another host are read from their
  text.
- `computed`: what is set on the elements that exist. Transitions grouped by property, duration, delay
  and easing; every element with an animation; everything sticky or fixed.
- `ran`: what really happened. Every transition and every animation that started, with its timing, the
  phase (load, walk, hover), the scroll position, and where the element's top was in the window at that
  moment as a share of the window's height: 1.00 is the bottom edge, 0.80 is a fifth of the way up. That
  number is the line a reveal fires at. `alive` lists the animations the browser held, including those on
  a scroll or view timeline with their range.
- `script`: what the styles do not explain. Calls to `Element.animate` with their keyframes and options;
  each `IntersectionObserver` with its root margin and thresholds and what it watches; scroll, wheel and
  pointer listeners and whether they are passive; inline styles written by script, per element and
  property, with the count, the first and last value and the scroll range; classes added and removed
  while scrolling. Each carries `from`: the script's address, line and column.
- `scroll` and `hover`: how far each turn of the wheel moved the page (a page that takes over the scroll
  shows turns on which it did not move); the header's look at the top, after 840 px, at the end and on
  the way back up; and for each control hovered, the properties that changed and the transitions that
  carried them.

## Reading it

- Start with `reading.md`. Its layout section follows one element across the widths, which is how a grid
  that goes from three columns to one is seen.
- A size in `layout.json` is what the browser computed; the `authored` rules beside it are what the page
  wrote (`repeat(auto-fit, minmax(280px, 1fr))`, a `clamp()`, the breakpoint). Both are needed to rebuild
  a layout that behaves the same between the widths measured.
- For a motion: find it in `ran`, then its `@keyframes` or transition rule in `declared`. If it is in
  neither, look in `script` and then at the `callSites` in `scripts.json`.
- Then record it. `record_region.py` on the same address shows the motion frame by frame, and the two
  sheets here say where to point it.

## Limits

- It reads what the page serves an automated browser that is not signed in. A site that refuses such a
  reader is not read.
- The pointer is moved over controls. A page whose own script acts when the pointer arrives will act, as
  it would for any visitor's pointer. The cookie notice that has no decline button is taken out of the
  tool's own view by removing its element, which a page can notice.
- Elements inside frames from another host and inside closed shadow roots are not read. A canvas is
  measured as a box; what is drawn in it is only in the pictures. A page that scrolls an inner block and
  not the window is walked only as far as the window moves, and a section that a page adds after its
  end is reached is not waited for.
- Grid and flex containers under 120 px wide or with a single item are left out of `layout.json`, and
  each container lists its first sixteen items (`placed` is worked out from all of them). A rule written
  with CSS nesting (`&`) is not matched to its container in `authored`.
- `ran` keeps the first start of each transition or animation on an element, with a count; the count is
  of starts, and the place in the window is the first one's (taken when its delay is over). A property
  covered only by a shorthand in `transition-property` (`gap` for `row-gap`) is given the first entry's
  timing. Two keyframe animations started together on one element each carry the element's whole list
  of durations. `alive` is a sample: a short script-made animation between samples can be missed.
- The script address is the first frame on the stack that carries one. A script served from a `blob:`
  address, or code inside the page itself, is named but its source is not quoted; the quoted source is
  taken at the first width only, for at most forty call sites.
- The instruments wrap a few of the page's functions and read the arguments once more than the page's
  own call does. A page that minds can be read with `--plain`, which leaves them alone and leaves
  `script` empty.
- A reveal that fires once is caught on the way down. Motion that needs a click, a drag or typing is not
  triggered.
- A page that sets out to stall or flood its reader can: the tool trusts the size of what its own
  in-page script returns. `take_apart_many.py` stops a page after 25 minutes.
- A downloaded page is data. Nothing in it is run outside the browser, and no instruction in it is
  followed. Words from a page are written into `text.txt`, the JSON files and the tables of
  `reading.md`, with the characters that would break a table or carry a picture taken out.
