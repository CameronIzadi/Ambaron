"""The words of the examination page. Read by sitepages3-index.py. Plain text; a blank line starts a new paragraph.
Each reference's facts were read from refs/<folder>/facts.txt (which names the capture or the fetched file each
fact came from); the judgement after "By looking" is the session lead's own, from the pictures at full size."""

FONTS_CSS = "fonts.2a8d203363.css"
PAGES = [("signup", "Sign-up"), ("signin", "Sign-in"), ("code", "The emailed code"), ("asked", "Check your texts"), ("step", "One step left"), ("dead", "The notice")]

INTRO = """Round two gave the sign-up and sign-in pages a strong background each: rings of a sunrise on one, three sun discs on indigo on the other. Asked which company had something like it, the answer was none: the role came from Cursor, the layout from Clay, and the drawing from no one. This page does the two things asked for after that. First it looks at what successful companies put behind their product and says why it appeals. Then it offers six different backgrounds, each one carried across all five panels and the notice, to choose between.

Every picture opens at full size when clicked. Nothing here is merged or built into the app: the option pages are round two's pages with one extra stylesheet."""

PART1_INTRO = """Twenty-nine backgrounds from twenty-nine companies, AI companies first. For each, the facts were read from the page's own code and from the picture's own file, fetched once: what the file is, how large, how it is set on the page, whether it moves, where else it appears, and what stands on it. Then each was looked at, at full size.

They fall into five kinds. The kinds are what matter: each has a different source of appeal, and a different way of going wrong. Numbers appear where they explain something that can be seen (how light the picture is under a card, how much colour it has); the judgement is by eye.

A note on two measures used below. Lightness runs from 0 (black) to 100 (white). Colourfulness is how far a colour is from grey: a pale painted sky is about 7, a saturated gradient 40 to 60."""

KINDS = [
 dict(id="hand", short="A hand", title="Kind 1. A picture with a hand in it",
  what="""A painting, or a photograph worked on until it reads as one: brushed, smeared, blurred with grain, dragged dry across a surface, or cut from an old print. Seven companies, and among AI companies it is the kind used most by the ones whose sites are admired.""",
  appeal="""The appeal is irregularity that a person made. In a brushed sky no two inches are alike, so the eye keeps finding something, and it reads as chosen, where a gradient reads as computed. That is the whole difference between Cursor's painting and a soft blur of the same colours.

What the strong ones share. They are low in colour (Cursor about 7, Devin 9, Harvey 2 on a scale where a saturated gradient is 40 to 60) and middling in lightness (50 to 78), so a near-white window stands 20 to 25 points lighter than the picture and needs only an ordinary shadow to separate. The part of the picture that stays visible is its calm part: sky and water at Cursor, a flat sky above the phone at Linq. And they come as a family: five paintings at Cursor, eight landscapes at Linq, about ten blurred photographs at Devin, one for each product view, so the idea runs through the site.

None of these pictures shows the company's product or mark. Cursor's lake could hang on anyone's site. What makes it Cursor's is that every window on the site stands on a painting and nobody else in software does that: the ownership is in the consistent treatment, repeated. Linq owns a smear, not a mountain. That matters for us: a motif of our own is a bonus, and a consistent treatment is the requirement.

Where it goes wrong: a single illustration with nothing standing on it and a stock idea in it (Retool's paper plane) is decoration; and a picture that is busy and saturated everywhere (Notion's meadow) only works because a pure white window covers two thirds of it.""",
  refs=[
   dict(company="Cursor", where="cursor.com, home page: the painting behind the two demo windows",
    pics=[("01-cursor/shot.jpg", "As seen at 1440: two windows on the painting."), ("01-cursor/bg.jpg", "The painting's own file."), ("01-cursor/bg-2.jpg", "A second of the family, behind another section.")],
    what="An oil sketch of a lake, a wooded spit and pale mountains under a hazy sky, with visible brush strokes. A second section has a painted shore.",
    made="One JPEG for each, 3840 by 2560 and 669 KB at its largest, set as an ordinary image that covers its box. It does not move; only the windows' contents do.",
    own="A family: five painted grounds on the home page and more on the product page, each behind one or two product windows. Nothing in the painting names Cursor.",
    on="Two app windows in near-white (242, 241, 237), corner radius 10, with a deep soft shadow. They cover about three quarters of the painting, which shows as a frame 50 to 110 px wide.",
    verdict="By looking: the strongest of the kind. The painting is quiet enough (lightness about 70, very little colour) that the windows read at once, and the frame of sky and water that stays visible is the calm part of the picture. What you remember is that software is standing in front of a painting."),
   dict(company="Linq", where="linqapp.com, home page: the landscape behind the phone thread",
    pics=[("02-linq/shot.jpg", "As seen at 1440."), ("02-linq/bg.jpg", "One frame of the video file; the phone is part of it.")],
    what="A photograph of a mountain ridge lit by low sun, with rows of pixels dragged sideways along the ridge, like a scan that slipped. The phone is drawn into the same file.",
    made="One video, 1440 by 1214, 10.4 seconds, looped, 250 KB. Only the thread moves; the landscape is still.",
    own="A family of about eight on the home page, each a landscape with the same sideways smear behind a product view. The smear is the signature; the brand on the phone is a customer's.",
    on="A white phone screen covering about half the picture. The sky above it is almost flat; the detail of the ridge is left visible at both sides.",
    verdict="By looking: a photograph made theirs by one treatment applied everywhere. Without the smear it would be a stock mountain. The lit ridge beside the phone gives one warm accent on a grey-blue picture, which is all the colour it needs."),
   dict(company="Devin", where="devin.ai, home page: the blurred ground behind the model picker",
    pics=[("04-devin/shot.jpg", "As seen at 1440."), ("04-devin/bg.png", "The top layer's file."), ("04-devin/bg-layer1.jpg", "Another of the family.")],
    what="Photographs made blurry on purpose, out of focus and moved during the exposure, in pale teal and grey-blue, with strong fine grain.",
    made="Image files of about 1024 by 821, 400 KB each, three stacked in this card. One carries a Photoshop tag. Not found to move.",
    own="A family of about ten behind most product cards on the home page. Nothing in them is the company's; the pale blue sits with the page's ground.",
    on="Two product panels covering half the card, one at 70 percent white with the ground blurred through it.",
    verdict="By looking: the quietest way to have a hand. It is a blur, but a photographed one: the grain and the streaks keep it from reading as a gradient. Calm enough that panels need almost no shadow. It gives little to look at on its own, which suits small cards and would be thin on a large panel."),
   dict(company="Harvey", where="harvey.ai, home page: the ground under the opening's product window",
    pics=[("05-harvey/shot.jpg", "As seen at 1440; the window is part of the file.")],
    what="A dark slate field with one broad pale stroke, dragged dry so its edge breaks into a rough print texture.",
    made="One PNG, 3296 by 1796, 1.07 MB, holding the ground and the product window together. It does not move.",
    own="A family of textured grounds, one made for each product picture. Almost colourless, which sits with the site's black and cream.",
    on="The product window, covering about two thirds. The stroke's broken edge runs above and below it; the sides are plain dark slate.",
    verdict="By looking: the proof that a hand does not need colour. One stroke, no hue, and it reads as expensive and deliberate. The texture frames the window and never runs under its edge where it would fight the text."),
   dict(company="Notion", where="notion.com/product: the picture behind the app window",
    pics=[("06-notion/shot.jpg", "As seen at 1440."), ("06-notion/bg.webp", "The picture's own file.")],
    what="A photograph of a flower meadow taken with the camera moving, so grass and poppies smear into strokes.",
    made="One WebP, 1920 by 1080, 66 KB, named desktop-wallpaper: it plays the part of a computer's desktop behind the app. It does not move; the window arrives in about half a second.",
    own="A related cover picture appears lower on the page. Nothing in it is Notion's; it stands for the user's own desktop.",
    on="A pure white app window covering 69 percent, and a glass dock at 75 percent white with a 30 px blur.",
    verdict="By looking: lively, and close to too much. It is saturated and busy edge to edge. It works because the window is very large and pure white, so the picture is only ever a frame. Under several small cards it would fight every one of them."),
   dict(company="Retool", where="login.retool.com, sign-up: the illustration at the top of the right column",
    pics=[("11-retool/shot.jpg", "As seen at 1440.")],
    what="An airbrushed illustration with grain: a glowing paper plane leaving a hand, in a night sky above pink clouds, with lens flares.",
    made="One JPEG, 3000 by 1872. It does not move.",
    own="A single picture, as far as was read. Nothing in it names Retool.",
    on="Nothing. It fills the top of the column and customer logos sit on plain ground below it.",
    verdict="By looking: the weak one of this kind. It is well painted, but it is a picture beside the product and not a ground for it, and a paper plane leaving a hand could announce any company. A hand without an idea of the company's own, used once, is decoration."),
   dict(company="Anthropic", where="anthropic.com, home page: the picture on a card in the Learn more row",
    pics=[("38-anthropic/shot.jpg", "The card as seen at 1440."), ("38-anthropic/shot-row.jpg", "The row of four: one family.")],
    what="A collage in a printmaker's manner: half of an old engraved compass rose across two grounds, cream dotted paper on the left and a flat butter yellow on the right.",
    made="One picture file, 642 by 803, about 1 MB as a PNG and served as WebP. It does not move.",
    own="One of four in the row, all made the same way: an engraving or a drawing or a painting, cut against a flat band of colour. The cream and yellow are close to Anthropic's page.",
    on="Nothing. The picture sits above a title, on the page's off-white.",
    verdict="By looking: a hand borrowed from old prints, made current by the flat band cut through it. The flat half is what turns a found engraving into a designed picture, the same move Superhuman makes with a photograph. It shows a family can vary its subject completely and still be one family, if the cut is the same."),
  ]),
 dict(id="object", short="A made object", title="Kind 2. A made object with real material",
  what="""One rendered or photographed thing with weight, light on it and a surface: clay, stones, a glossy form, a glass ribbon, a rock. Six companies.""",
  appeal="""The appeal is that the eye believes the thing exists. Soft shadow, a sheen, specks on the clay, facets on a stone: material does what brushwork does in a painting, and it adds depth, because an object sits in front of its ground.

The strong ones do three things. The object is the company's own: Clay's is clay, Cohere's stones are in the colours of its logo's dots. It sits on a flat, plain ground (Clay's navy is one flat colour; Cohere's grey is flat), so the object carries all the detail and the cards get calm ground. And it is placed at the edges, cut by the frame, never under a card: Cohere's nearest stone ends 70 px short of the form.

This is the kind with the strongest claim to being a company's own, because a name can be made physical. It is also the kind most copied badly. A glass ribbon or glossy blob with no tie to the company (Glean's is a beautiful render) is today's stock picture: a visitor has seen it on ten AI sites.""",
  refs=[
   dict(company="Clay", where="app.clay.com, sign-in: the right half; and clay.com's opening",
    pics=[("07-clay/shot.jpg", "The sign-in panel as seen at 1440."), ("07-clay/shot-home.jpg", "The home page's opening, a looping video of a clay scene.")],
    what="Rendered clay shapes, a blue blob with sprinkles and a cyan mound, on flat navy, with notification cards and a product table.",
    made="One PNG, 1440 by 1720, 187 KB, with the cards and the table painted into it. It does not move. The home page's opening is a 17 second looping video of a clay landscape.",
    own="The name made physical. The home page uses clay renders throughout; the sign-in banner shares the shapes and the blues.",
    on="A white table covering half the picture and four cards. The navy between the shapes is a single flat colour.",
    verdict="By looking: the model of the kind. Two large soft shapes enter from the edges, the ground is flat, and the product is shown large and cut by the frame. Nothing else in software looks like it, because nobody else is called Clay."),
   dict(company="Cohere", where="dashboard.cohere.com, log-in: the stones around the card", ground=(238, 240, 239),
    pics=[("08-cohere/shot.jpg", "The page as seen at 1440."), ("08-cohere/bg.png", "The stones' own file, laid on the page's grey.")],
    what="Seven rendered pebbles, smooth and faceted, in orange-red, pink-violet with teal edges, and warm grey.",
    made="One PNG with a see-through ground, 2306 by 1783, 336 KB, set as a CSS background over a flat light grey. Still on this page; later sign-up steps use a video of the same stones.",
    own="The stones are in the colours of the dots in Cohere's logo. The same background serves all the welcome pages.",
    on="One opaque card, about 30 percent of the window. The stones sit only at the corners and edges and never pass under it.",
    verdict="By looking: the lightest touch that still has material. Ninety-five percent of the picture is empty; three small clusters at the edges are enough to make the page Cohere's. It shows a light page can have depth without a strong ground."),
   dict(company="Fin", where="app.intercom.com, sign-in: the announcement card's picture",
    pics=[("09-fin/shot.jpg", "The card as seen at 1440.")],
    what="A glossy green rounded form with a pearly sheen, on a blue-to-green gradient, behind the top of a dark phone showing a call bar.",
    made="One PNG, 856 by 482, 560 KB, exported from Figma, holding the ground, the form and the phone. It does not move.",
    own="A single picture announcing one release. The home page's renders are a different family: orange glossy ribbons.",
    on="The phone, about 40 percent of the picture, cut by the bottom edge.",
    verdict="By looking: pleasant and well lit, and the least its company's own of the objects here. The form could be anyone's; what ties it to Fin is the product on the phone. It works as an announcement, not as an identity."),
   dict(company="Glean", where="glean.com, home page: the ribbon behind the search card",
    pics=[("10-glean/shot.jpg", "As seen at 1440."), ("10-glean/bg.webp", "The ribbon's own file.")],
    what="A thick wavy ribbon of glass, cobalt turning violet and pink-orange, its rim covered in tiny bubbles, on a pink ground.",
    made="One WebP, 2064 by 747, 97 KB. It does not move.",
    own="A family of glass ribbons across the home page in blue, violet and pink, each with one product element. Nothing in them names Glean beyond the blue of its mark.",
    on="A frosted glass frame (a 20 px blur, white at 12 to 28 percent) holding one white card, a quarter of the picture.",
    verdict="By looking: a fine render and a generic idea. It is very saturated and busy outside the middle, and the frosted frame is there because a white card alone would sit hard against it. Take away the logo and it could be any of a dozen AI companies' ribbons. This is the object kind without ownership."),
   dict(company="Stripe", where="stripe.com, home page: the ribbon behind the headline", ground=(255, 255, 255),
    pics=[("22-stripe/shot.jpg", "As seen at 1440 (the still version)."), ("22-stripe/bg.webp", "The still file, on white.")],
    what="A broad folded ribbon sweeping from the top centre to the bottom right, pale blue and lilac to orange and coral, with fine streaks.",
    made="Drawn live with three.js on a canvas where the browser allows, coloured from a small palette picture, with grain; otherwise a still WebP, 2784 by 1949, 94 KB. The live one moves slowly; the still does not.",
    own="The same ribbon returns in the payments card. Stripe has used a flowing colour form for years, so it is theirs by long use.",
    on="No card. The headline stands on white and only its last words cross the ribbon.",
    verdict="By looking: stronger than Glean's for two reasons a ground can borrow. Two thirds of the frame is plain white, and the dense colour is beside the text, not behind it. The ribbon itself is still an abstract any company could commission."),
   dict(company="Deepgram", where="console.deepgram.com, sign-up: the rock across the foot of the page", ground=(252, 250, 248),
    pics=[("24-deepgram/shot.jpg", "The foot of the first screen at 1440."), ("24-deepgram/bg.webp", "The rock's own file, on the page's ground.")],
    what="A photograph of the top of a boulder, cut out and turned into a fine halftone, so it reads like a print. Almost colourless.",
    made="One WebP with a see-through ground, 1410 by 303, 90 KB, placed at the foot of the shared sign-in layout. It does not move.",
    own="Nothing ties a rock to the name. The print look agrees with the page's monospaced labels.",
    on="The lower part of the form card and a logo strip, both glass (white at 70 percent, an 8 px blur), so the rock shows through softly.",
    verdict="By looking: memorable because it is unexpected and has no colour at all. The halftone is the hand. It occupies only the bottom third and leaves the page light. It would be stronger still if the object meant something to the company."),
  ]),
 dict(id="field", short="A field of colour", title="Kind 3. A field of colour",
  what="""A gradient, a glow, a blur of colours with nothing drawn in it. The cheapest kind to make and the easiest to make generic. Seven companies, strong and weak.""",
  appeal="""A field appeals when its shape and its colours have a reason. Lovable's is its heart logo, drawn enormous and blurred, in the logo's four colours: you see a pale notch at the top and a run from blue through pink to orange, and it could not be another company's. Attio's is so pale it is nearly absent, a blue wash with hairlines every 8 px, and the same wash returns on its sign-in page.

Synthesia's is a blue fade, and what rescues it is two faint outlines of its mark drawn across it.

The weak ones are shapeless and could be exchanged between companies unchanged: a violet glow on near-black behind floating cards (Fireflies), an electric blue haze fogged into dark (Bolt), a pale lilac wash under a collage (monday.com). They are the brand colour, turned into light. Nothing is wrong with them and nothing is remembered.

Three things separate the good from the stock. A shape that comes from the company's mark. A short run of colours from the brand, not a rainbow. And grain or dither, which keeps a smooth field from banding and gives it a surface. A fourth is a limit: a field holds one small thing well (Lovable's card covers 5 percent of its panel). Under several large cards most of it is hidden and what is left is a coloured border.""",
  refs=[
   dict(company="Lovable", where="lovable.dev, sign-in: the right-hand panel",
    pics=[("21-lovable/shot.jpg", "The panel as seen at 1440.")],
    what="Lovable's heart mark drawn very large and blurred: a pale notch at the top, blue lobes, then pink, red and orange.",
    made="No picture file. An SVG of the heart's shapes in four colours under a 10 px blur, redrawn once through WebGL with a fine dither so it does not band. Still at rest; it fades in over 0.4 seconds.",
    own="The logo's own form and colours. The same code serves two more colour themes and the footer.",
    on="One small card, 450 by 72, at about 85 percent white: 5 percent of the panel.",
    verdict="By looking: the best field here, because it is not a gradient someone chose but the logo, enlarged. It is very colourful and gets away with it because almost nothing stands on it."),
   dict(company="Sierra", where="sierra.ai, home page: the first card of the bento",
    pics=[("23-sierra/shot.jpg", "The card as seen at 1440."), ("23-sierra/bg.png", "The ground's own file.")],
    what="A smooth, heavily blurred field of greens with a sea-blue band, like foliage and sky far out of focus.",
    made="One PNG, 2224 by 1000, 1.5 MB. It does not move; the product views drawn over it do.",
    own="One of four bento cards named for their colours. The green is Sierra's mark's green.",
    on="White text set straight on it, a frosted chat window and a panel, and very faint product screens across the whole card.",
    verdict="By looking: calm and pleasant, and anonymous. There is no shape in it to remember. It does one thing well: white text reads on it without a card. Heavy for what it is, at 1.5 MB for a blur."),
   dict(company="Attio", where="attio.com, the hero; and app.attio.com, the sign-in panel",
    pics=[("29-attio/shot.jpg", "The home page's first screen at 1440."), ("29-attio/shot-signin.jpg", "The sign-in page: the same pale blue and fine lines.")],
    what="A very faint blue-lilac glow rising from the bottom of the screen, crossed by hairline vertical lines every 8 px, with white over the top half.",
    made="Code only: a radial gradient at 40 percent opacity, a repeating line gradient, and a white cap. The sign-in panel is a flat pale blue with the same lines.",
    own="The blue is Attio's accent. The same ground runs from the home page into the sign-in page.",
    on="The headline on white, then a large product window with a translucent frame.",
    verdict="By looking: restraint as a choice. There is almost nothing to see, and the lines are what stop it being a plain tint. What it shows us is the continuity: a visitor who goes from the home page to sign in stays in the same room."),
   dict(company="Bolt", where="bolt.new, the hero behind the sign-in dialog",
    pics=[("30-bolt/shot.jpg", "The first screen with the dialog open, at 1440."), ("30-bolt/bg.webp", "The colour picture under the fog.")],
    what="An out-of-focus picture of electric blues, mostly hidden under a fog of the page's near-black, with a grain layer.",
    made="Three layers: a WebP of blues, a dark fog cut by a mask picture, and grain drawn on a canvas.",
    own="The blue is Bolt's button blue. The same glow returns down the page.",
    on="A dark dialog over the darkest part, the blue showing round its top corners.",
    verdict="By looking: a weak one, well executed. A brand-coloured glow in the dark is what most AI tools have. The grain and the fog are careful; the idea is nobody's."),
   dict(company="Fireflies", where="app.fireflies.ai, sign-in: the right-hand panel",
    pics=[("32-fireflies/shot.jpg", "The panel as seen at 1440.")],
    what="A soft violet light on near-black behind two floating product cards, so they look lit from behind.",
    made="Not found in the files that were read. The cards drift up and down on 6 second loops.",
    own="The violet is Fireflies' accent. Nothing else.",
    on="Two dark translucent cards and a customer quote.",
    verdict="By looking: the stock version of the kind. A glow has no edge, no surface and no shape, so there is nothing to look at but the cards. It is included to show what to avoid: colour standing in for a picture."),
   dict(company="Synthesia", where="login.synthesia.io, sign-in: the right-hand panel",
    pics=[("16-synthesia/shot.jpg", "The panel as seen at 1440."), ("16-synthesia/bg-render.png", "The ground alone, drawn here from their CSS.")],
    what="A run from periwinkle through pale lavender to deep navy, crossed by two large faint outlines of a slanted rounded rectangle, with a fan of portrait cards in the middle.",
    made="Code: five stacked radial gradients in three colours, and two outline SVGs laid over in soft light at low opacity. The ground is still; the portraits are a 10 second looping video.",
    own="The outlines are the shape of Synthesia's mark, and the blue is its button's blue.",
    on="Only the fan of portraits, under a fifth of the panel. No text.",
    verdict="By looking: a gradient given a reason. Without the outlines it would be a stock blue fade; with them, the logo's shape passes across the whole panel and it is theirs. Like Lovable's, it holds one small thing and leaves the rest empty."),
   dict(company="monday.com", where="auth.monday.com, sign-up: the right-hand panel",
    pics=[("33-monday/shot.jpg", "The panel as seen at 1440.")],
    what="A very pale gradient, lilac to grey-blue, with a collage of product cards and a photograph of a smiling woman with a laptop painted into the same picture.",
    made="One PNG, 1539 by 1845, chosen by the sign-up step. It does not move; a different picture is shown at each step.",
    own="The lilac echoes the product's colours. The ground itself has no shape, texture or mark.",
    on="Nothing separate: the cards and the photograph are in the file, covering about half of it.",
    verdict="By looking: the pale version of the stock field. It is tidy and it offends nobody, and with the logo covered it could belong to any work tool. The ground contributes nothing; all the interest is in the cards."),
  ]),
 dict(id="geometry", short="Own geometry", title="Kind 4. The company's own geometry",
  what="""Flat shapes drawn in code and cut from the company's mark: bands, blocks, pixels, dots, a cartoon. Five companies. No material, no depth, a few flat colours.""",
  appeal="""The appeal is wit and economy. Loops' logo is a set of concentric orange rings, so four flat orange bands run down the page edge and turn a corner behind the product. Baseten's logo is stepped blocks, so seven green blocks sit in one corner of its sign-up panel, in a file of 705 bytes. Abridge's is the letter A in its wordmark's red, built from squares and cut by the window's edge.

They work by the same rules every time. Two to four flat colours taken from the brand. Placed at one edge or corner, with most of the panel left plain (three quarters or more). Crisp at any size and nearly weightless. And they could not be moved to another company, because they are the logo.

Their limit is that there is not much to look at. They suit a panel whose content is words (Baseten's paragraph, Abridge's form) and they frame a product window well (Loops). They do not have the richness of a painting or an object, and they do not pretend to.

This is the kind round two's sun belongs to, which is why it is judged against these below.""",
  refs=[
   dict(company="Loops", where="loops.so, home page: the bands down the right edge and under the product window",
    pics=[("27-loops/shot.jpg", "The first section as seen at 1440.")],
    what="Four flat parallel bands, oxblood, orange, tangerine and amber, running down the right edge, round a large rounded corner and off to the left behind the product window.",
    made="Code, no file: boxes whose right and bottom borders are the bands, with a rounded corner. Not found to move.",
    own="The logo is concentric orange rings in the same orange. The bands return in the nav, the buttons' section and the footer.",
    on="A large white product window covering about half the section; the bands pass behind its lower half.",
    verdict="By looking: the best of this kind as a ground for a product. The colour is strong but confined to the edges, the window sits on plain ground, and the bands are the logo unrolled. One idea, used through the page."),
   dict(company="Baseten", where="login.baseten.co, sign-up: the right half",
    pics=[("26-baseten/shot.jpg", "The panel as seen at 1440."), ("26-baseten/shot-home.jpg", "The home page's diagram, drawn live in three dimensions.")],
    what="Seven solid rectangles in two greens, a sage and one pink strip, stepped like a staircase, with three dashed rules, in the top right corner of a pale panel.",
    made="One SVG of 705 bytes set as a CSS background at the top right. It does not move.",
    own="The logo is a stack of stepped blocks; the greens are the button's green. Blocks and dashed rules recur across the site.",
    on="Nothing overlaps it. A heading, a paragraph and customer logos stand on the plain ground below.",
    verdict="By looking: a whole identity in a corner. Eighty-five percent of the panel is one flat colour. It is the right amount for a panel of words and would be too little behind product cards."),
   dict(company="Abridge", where="notes.abridge.com, sign-in: the mark beside the form",
    pics=[("25-abridge/shot.jpg", "The card and the mark at 1440."), ("25-abridge/home-card.png", "A product card from the home page: a white panel on flat warm paper.")],
    what="A large letter A built from solid red-orange blocks, with a staircase of small squares stepping away from it like a pulse line, running off the right edge. The form's card is flat warm paper.",
    made="An inline SVG drawn by the page. It does not move.",
    own="The A of Abridge in the wordmark's red. A block A closes the home page as well.",
    on="Nothing stands on the mark; it stands beside the card.",
    verdict="By looking: one colour, one letter, cut by the edge, and the page is unmistakable. Also the clearest light page here: white, paper and one red."),
   dict(company="Vapi", where="dashboard.vapi.ai, sign-in: the right half",
    pics=[("31-vapi/shot.jpg", "The panel as seen at 1440."), ("31-vapi/bg-render.png", "The ground's own file, drawn alone.")],
    what="A near-black panel with a grid of tiny square dots, most of them faint, about one in fifteen a mint green, like lit pixels, over three very faint colour clouds.",
    made="One SVG of 245 KB holding 1,792 small squares and three blurred shapes, set as a CSS background. The ground is still; the customer quote on it changes every 8 seconds.",
    own="The mint is near Vapi's green. The same layout serves its sign-up page.",
    on="One dark quote card, a fifth of the panel.",
    verdict="By looking: a good idea kept too quiet. A field of marks with a few lit is a picture of something being listened to or watched, which suits the product. At this contrast it is nearly invisible: most visitors will see a dark panel."),
   dict(company="Wispr Flow", where="wisprflow.ai, Get started: the page ground and the character",
    pics=[("28-wispr/shot.jpg", "The page as seen at 1440.")],
    what="A flat cream page, and a cartoon figure with binoculars, in thick black outline and flat coral, peeking from behind the form card's corner.",
    made="The ground is a CSS colour. The figure is one AVIF of 12.5 KB with a see-through ground, tucked behind the card.",
    own="The cream is the home page's ground; the pink of the lenses is the button's lilac.",
    on="The form card, in a slightly lighter cream with a 32 px radius and no shadow.",
    verdict="By looking: charm from one small drawing and its placement. Half hidden behind the card, it gives the flat page a front and a back. A drawn character is a voice of its own, and a different one from ours."),
  ]),
 dict(id="photo", short="A photograph", title="Kind 5. A photograph of something real",
  what="""A photograph or a film of a real thing, used as it is. Four companies, used in four different ways.""",
  appeal="""A photograph brings what code cannot: real light. Its risk is that a photograph of a pleasant place is what stock libraries sell.

The four here show the range. Poke fades a photograph of sky and sea into the page's paper and puts its headline on the empty sky. Runway fills its sign-up panel with a close product shot, one object on a plain colour, and sets its words straight on the picture: the object is large, cut by the frame, and the ground around it is flat enough for text. Superhuman uses a photograph of sky as one block inside a composition of flat colour blocks, so the photograph is a material and not a wallpaper. Martin fills its panel with a sunrise over mountains and paints its logo and claims into the file.

What makes a photograph a company's own is closeness and subject. A wide view of mountains is anyone's. An object from the company's world, seen near enough to be almost abstract, with a plain area kept for what stands on it, is not.""",
  refs=[
   dict(company="Runway", where="app.runwayml.com, sign-up: the left half",
    pics=[("13-runway/shot.jpg", "The panel as seen at 1440.")],
    what="A full-height film of a product shot: a blue bottle hanging against a yellow-green wall above an orange ledge. Each of five tabs has its own clip.",
    made="A video for each tab, about 5 seconds, covering a 720 by 900 panel. It plays; it is not a still.",
    own="The clips are things made with Runway's own product, so the picture is the product's output.",
    on="A row of tabs and a caption set straight on the picture, about 6 percent of it. No card.",
    verdict="By looking: one object, close, on plain colour. The wall beside the bottle is nearly flat, so white text reads on it with no card. The strongest use of a photograph here, and it is strong because of what it leaves empty."),
   dict(company="Superhuman", where="superhuman.com, home page: the Auto Drafts card",
    pics=[("12-superhuman/shot.jpg", "The card as seen at 1440.")],
    what="A violet ground, a magenta-to-indigo block, a cropped photograph of pink and lavender clouds with a dashed arc across it, and a white email card in front.",
    made="One PNG, 3140 by 2096, 2.6 MB, holding every layer. It does not move.",
    own="One of a family: every feature card is built the same way, a colour block and a cropped photograph or pattern and a product panel.",
    on="The email card, a third of the picture, overlapping both the block and the photograph.",
    verdict="By looking: the photograph is used as a swatch. Cropped to a rectangle and set among flat blocks, it reads as designed, and the composition carries from card to card. Round two's emailed-code picture already follows this."),
   dict(company="Martin", where="app.trymartin.com, sign-in: the right half",
    pics=[("03-martin/shot.jpg", "The panel as seen at 1440.")],
    what="A photograph of mountain ridges at sunrise fading into a cream sky, black at the foot, with the logo, a grid of app icons and two lines of text painted into it.",
    made="One JPEG, 1152 by 1307, 41 KB, named SunriseComplete60. It does not move.",
    own="A single picture; the home page has nothing like it. What makes it Martin's is the logo printed on it.",
    on="Nothing separate: everything is in the file, covering about 12 percent of it.",
    verdict="By looking: the weak one. Calm and warm, and a stock sunrise. It is the nearest thing here to our own subject, and the lesson is plain: a sunrise by itself, as a wide view, belongs to nobody."),
   dict(company="Poke", where="poke.com, home page: the picture behind the headline and the phone",
    pics=[("37-poke/shot.jpg", "The first screen as seen at 1440."), ("37-poke/bg.webp", "The photograph's own file.")],
    what="A photograph of a pale hazy sky over a calm sea, with hills and palm trees at the lower right, faded at its top into a warm paper texture.",
    made="One WebP, 2896 by 2172, 162 KB, softened by a 1 px blur and masked so it dissolves upward into a second, paper-textured picture. It fades in on load.",
    own="Poke's logo is a palm tree, and the palms in the photograph echo it. The paper texture runs behind the whole top of the page.",
    on="The headline on the faded sky, and the phone on the sea; the dark, detailed part, the hills and palms, is beside the phone.",
    verdict="By looking: a photograph made part of the page by fading it into paper. Two thirds of it is empty sky, which is where the words go. Our own opening follows this, with a sky and no coast. What makes Poke's theirs is the palms; what makes ours ours has to be something else, which is the question part 2 is about."),
  ]),
]

R2_TEXT = """Round two's backgrounds, shown below, belong to kind 4: flat shapes in code, large, entering from an edge.

What they have. They do the composition right: big shapes at the edges, flat ground where the cards stand, strong colour that sets off white cards without any help. The paper-cut shadow between the rings gives a little depth, and there is grain. They weigh 5 KB.

What they lack is the thing that makes kind 4 work. Loops' bands are its logo; Baseten's blocks are its logo; Abridge's A is its name. Ambaron has no disc or ring anywhere: the mark is a wordmark and a letter in a green circle, and the home page's dawn is a photographed sky in pale blue and peach. So the rings are cut from nothing. Their violet, magenta and orange are also far from the home page's colours, so the panel reads as another brand's. And a sun as concentric circles is the first picture anyone draws for "sunrise": on sign-in, three plain discs on indigo say neither sunrise nor cars.

They have no hand and no material either, so they cannot lean on what kinds 1 and 2 lean on. They are well composed and they are nobody's: the look of kind 4 without its reason."""

DO = [
 "Make it a family: one treatment, a different picture for each panel. Every strong example is one of five or ten, and the repetition is what makes it the company's.",
 "Keep the ground calm where the cards stand and put what there is to look at in the open areas and at the edges, cut by the frame.",
 "Choose the lightness first. A mid-light, low-colour picture lets white cards stand 20 points lighter with an ordinary shadow; a deep ground does the same from the other side. In between, cards need a border or glass.",
 "Give it a surface: brushwork, grain, a material with light on it. A smooth computed gradient has none.",
 "Tie it to something that is already ours. The home page already has a family, skies at different hours, and a colour world. A ground that continues them is ours without a logo on it.",
 "If the motif is the product's (a car), bring it close or make it a made thing. Near and cropped is ours; wide and whole is stock.",
 "Leave it still. Of twenty-nine, the ground itself moves in three: two films (Clay's opening, Runway's panel) and Stripe's ribbon where it is drawn live. Everywhere else, what moves is the product standing on it.",
]
AVOID = [
 "A shape that comes from no mark of ours. That is what was wrong with the discs and rings.",
 "A glow or blur with no shape in it: the brand colour turned into light. It is what most AI tools have.",
 "A glossy ribbon or blob with no tie to the company. Well rendered, seen everywhere.",
 "A wide sunrise landscape. Our own name makes this the obvious picture, and Martin's panel shows it belongs to nobody.",
 "Saturated colour edge to edge under several small cards. It works only under one very large white window.",
 "A palette far from the home page's, so that signing in feels like leaving the site.",
 "One picture reused on every panel, or a single illustration with nothing standing on it.",
]

PART2_INTRO = """Six directions, one from each way of making a ground that part 1 found worth following, plus one that uses what the site already has. Four are light and two are deep. Each is carried across all five panels and the notice, and each names one company whose approach it follows: six different companies, none of them used for any part of the merged site.

What stands on the grounds is round two's, unchanged: the car card with its two smaller cards, the saved search with its notes, the code, the texts, the phone. One fix is the same in every direction: the two notes at the top of the sign-in picture were see-through and hard to read, and are now near-white with a soft blur behind them.

For each direction three things are stated separately, with where each comes from: the role the background plays, its composition, and its motif. None of the grounds moves, because none of the six references' grounds moves except Runway's, which is a film."""

DIRECTIONS = [
 dict(key="p", letter="A", name="A painted dawn", label="Generated picture", tone="light",
  what="""Five oil studies of a morning sky, as if by one painter on one morning: clear soft blue, cloud lit cream and peach from below, visible brushwork and canvas weave. Each is composed for its panel, so the cloud sits in the open areas and plain sky lies under the cards.""",
  role="A painting as the ground the product stands on, with near-white cards a clear step lighter than it.", role_src="From Cursor.",
  comp="The cloud masses are placed where each panel is open: up the right edge and along the foot on sign-up, across the top and down the left on sign-in.", comp_src="Ours, from no reference. (Cursor does the reverse: its detail is behind the window and its calm edges show.)",
  motif="Dawn skies and nothing else: no land, no sun disc, no place.", motif_src="Ours, from no reference. It is the home page's subject, a sky at first light, in another medium.",
  follows="""Cursor, kind 1. Every product window on Cursor's site stands on a quiet oil painting, one of a family, and the painting's hand is the appeal. Cursor has not been used for any part of the merged site; round two's unmerged sign-up picture took its role from Cursor, which is the same role taken here.""",
  made="""Generated pictures, because the whole appeal of this kind is the painter's hand and a sky drawn in code has none: round two's own test of a code-drawn sky "looked like a blur". Seven files at 1024 by 1221, about 200 KB each as JPEG. That is heavy; built for real they would be served at the panel's size in a modern format at roughly a third of that. The prompt is in the kit folder. An earlier, greyer set was made first and is under "passed over".""",
  suits="""It keeps the home page's sky and its colours, pale blue and peach, and adds the one thing a photograph does not have: the sense that someone made it. Car buying is a human worry; a painted morning is a calm, human thing to stand a price on. It is light, so going from the home page to sign up does not change the room.""",
  weaker="""Cursor's paintings read as real paintings, with the small accidents of one. These are generated, and although the weave and strokes hold at full size, five skies in one manner are more uniform than five paintings would be. Cursor's are also more muted, so its windows separate more easily; here the cards rely on their shadow against the lighter cloud. And the home page shows a photographed sky: sky as photograph on one page and sky as painting on the next is a small inconsistency that someone would have to decide to like."""),
 dict(key="c", letter="B", name="A car's surface at first light", label="Generated photograph", tone="deep",
  what="""Close photographs of a car's body at dawn, near enough to be almost abstract: the curve of a roof against the sky, a shoulder line catching the first orange light, a door reflecting the horizon. Dark paint, no badge, no wheel, no place.""",
  role="A close photograph of one real object fills the panel, and the interface stands on its plain areas.", role_src="From Runway.",
  comp="The line of light is placed in each panel's open area, and the dark paint, which is nearly flat, lies under the cards.", comp_src="Ours, from no reference; the cards' arrangement is round two's.",
  motif="The product and the name in one picture: a car, and sunrise on it.", motif_src="Ours, from no reference.",
  follows="""Runway, kind 5. Runway's sign-up panel is a close product shot, one object on plain colour, with words set straight on it. Runway has not been used for any part of our site. Its panel is a film and plays; ours is still, because a film cannot be made in CSS and nothing else about the direction needs motion.""",
  made="""Generated photographs: a car is a real thing, so by the code-first rule it is photographed, not drawn. Seven files, 35 to 76 KB each, 421 KB in all. Five source pictures of five different cars' surfaces; the prompt is in the kit folder.""",
  suits="""It is the only direction that joins what Ambaron is called to what it is for. It is deep, so white cards stand out with no help, as they did in round two, and its orange against midnight blue is a real dawn's colour, not a chosen palette. It could not go on another company's site unless that company also sold help with cars.""",
  weaker="""Runway shows a whole object you can name at a glance; ours is cropped so close that on the sign-up page, where the cards cover most of the panel, what remains is a dark field with one bright line, and it takes the sign-in page to see that it is a car. It is the furthest of the six from the home page's pale sky: the jump from the opening to this panel is large. And glossy dark bodywork is how car makers advertise; a buyer's advocate may not want to look like the seller."""),
 dict(key="o", letter="C", name="Studio models", label="Generated photograph", tone="light",
  what="""Small matte models of cars, the kind a design studio makes, photographed on a pale warm sweep: one in coral, one in indigo, one in apricot. One model stands in each panel's open corner, partly behind the cards; the rest of the ground is plain.""",
  role="A few made objects in the brand's colours give a light page depth, standing round the card and never under it.", role_src="From Cohere.",
  comp="One object for each panel, tucked into the open corner and cut by a card or the frame, on a flat pale ground.", comp_src="From Cohere in principle (objects at the edges, plain ground elsewhere); which corner and how it tucks behind the cards is ours.",
  motif="Three different cars as matte single-colour studio models, in the opening's coral and apricot and a blue-hour indigo.", motif_src="Ours, from no reference. Car makers model new cars in clay; Clay's blobs and Cohere's stones are not cars.",
  follows="""Cohere, kind 2. Cohere's log-in page is a plain light ground with a few rendered stones in its logo's colours at the corners; ninety-five percent of the picture is empty and the page is still unmistakably theirs. Cohere has not been used for any part of our site.""",
  made="""Generated photographs of made things: five source pictures, each model then moved and scaled by script so it lands in its panel's open area, with the paper continued around it. Seven files, 581 KB in all, most of that the two-times size they are kept at. The prompt and the placing script are in the kit folder.""",
  suits="""It is the most our own of the six: nobody else has a reason to put a small clay-coloured car on a page. It is light and quiet, so it continues the home page, and it gives the eye one charming thing in each panel without touching the cards. It also makes the three-different-cars rule visible: the models change from panel to panel.""",
  weaker="""Cohere's stones are designed objects with a finish no generator reaches, and they are exactly its logo's colours; our models are generated photographs, and each has small faults at full size (a soft wheel arch, a seam). Their shapes also come close to particular real cars. On the sign-in page the indigo model sits among the notes and is a little crowded. And the tone is playful: whether a toy-sized car suits a company that handles a five-figure purchase is a real question, though Clay answers it one way."""),
 dict(key="f", letter="D", name="One dawn, in slices", label="Drawn in code", tone="deep",
  what="""Upright bands of sky, each one the same dawn a little later than the one beside it: night at one side, sunrise at the other. Each band is a simple five-colour gradient with a hairline of light on its edge, and the whole has grain. The bands widen and narrow differently on each panel.""",
  role="Flat parallel bands in a short run of colours, drawn in code, frame the product and leave it plain ground.", role_src="From Loops.",
  comp="Upright bands across the whole panel, dark at the side where the cards are densest and brightest at the open side.", comp_src="Ours, from no reference. (Loops' bands run along the page's edge and turn a corner; these fill the panel.)",
  motif="The hours of one morning side by side, in the colours of the sky at each.", motif_src="Ours, from no reference. It is the name, sunrise, as a sequence of time and not as a sun.",
  follows="""Loops, kind 4. Loops unrolls its logo's rings into four flat bands drawn with nothing but CSS, and uses them through its page. Loops has not been used for any part of our site. Its bands do not move, so these do not.""",
  made="""Drawn in code: six SVG files, 3 to 6 KB each, 26 KB in all, written by a script in the kit folder from one table of sky colours. Sharp at any size.""",
  suits="""It keeps what was liked about round two, a deep, strong ground that sets off white cards, and gives it a reason: the bands are time passing, which is what an always-on watch is. It is by far the lightest to serve and it obeys the code-first rule completely.""",
  weaker="""Loops' bands are its logo, which is the whole point of kind 4, and Ambaron has no banded mark, so this is still a shape cut from nothing of ours: the same weakness as round two's rings, better hidden. It is also the direction with least to look at. The bands are orderly and handsome and there is no single thing in them to notice. Its violet and orange are as far from the home page's pale sky as round two's were."""),
 dict(key="m", letter="E", name="The lot, from above", label="Drawn in code", tone="light",
  what="""Rows of cars seen from straight above, drawn as simple shapes in pale stone on paper, turned at an angle, with a warm light from one corner. On each panel two or three of them are lit, in coral, indigo and green: the ones being watched.""",
  role="A field of small repeated marks with a few of them lit, as a picture of something being watched.", role_src="From Vapi.",
  comp="The rows run diagonally across the whole panel; the lit cars are placed in each panel's open areas.", comp_src="Ours, from no reference. (Vapi's dots are an upright grid, scattered at random.)",
  motif="A market of cars from above, and the few that fit your search picked out.", motif_src="Ours, from no reference.",
  follows="""Vapi, kind 4. Vapi's sign-in panel is a grid of 1,792 tiny squares, most faint and about one in fifteen lit in its green, in a single SVG. Vapi has not been used for any part of our site. Its ground is still, so this one is.""",
  made="""Drawn in code: six SVG files of about 50 KB each, 348 KB in all, written by a script in the kit folder. Each car is two rounded rectangles.""",
  suits="""It is the only direction that pictures what the product does: it watches a whole market and picks out a few cars. It is light and belongs to the site's paper, and its lit cars use the opening's coral and the site's green. It is in code, and a car seen from above carries no badge and no place.""",
  weaker="""Vapi's is nearly invisible and never competes with its card; ours is far more present, and under five white cards the rows become a busy wallpaper. It is the least calm of the six. The drawing is plain: next to a painting or a photographed model it looks like a diagram, and a visitor may read it as a car park and not as a market."""),
 dict(key="h", letter="F", name="The site's own skies", label="Generated photographs the site already has", tone="light",
  what="""The home page already has a family of pictures: the opening's sky at first light and the skies behind its four feature rows, each at a different hour. This direction puts those same photographs behind the panels, one for each: the opening's own sky on sign-up, the dappled pink one on sign-in, the clear blue behind the texts.""",
  role="The sign-in panel continues the home page's own ground, so the visitor stays in the same place.", role_src="From Attio.",
  comp="Each photograph is cut to the panel so that its cloud falls in the open areas; the cards' arrangement is round two's.", comp_src="Ours, from no reference.",
  motif="Skies at different hours of one morning, with no land in them.", motif_src="Ours: it is the merged site's own family, made for the home page in round four.",
  follows="""Attio, kind 3. Attio's sign-in panel repeats the pale blue and the fine lines of its home page's opening, and that continuity is the whole of its design. Attio has not been used for any part of our site.""",
  made="""No new picture: seven cuts from six photographs already in app/site/img (h-ground and g-01, g-02, g-03, g-05), 17 to 43 KB each, 174 KB in all. Those were generated photographs of sky made for the home page.""",
  suits="""It answers the question round two left open, whether a deep panel is right at all, by showing the opposite: the panel as a window onto the same morning as the opening. It is the one direction a visitor could not tell from the rest of the site, and it costs nothing to make.""",
  weaker="""Attio's continuity is carried by a pattern, its hairlines, that is recognisably its own; a photograph of sky is recognisable as ours only because the home page has just shown it. On a page reached directly, the panel is a pleasant sky and nothing more: of the six it has the least to look at and the least that is new. It is also the nearest relative of direction A, which is the same subject with a hand in it."""),
]

CHOOSE_TEXT = """Every direction's panel at one size, with round two's first. The sign-up panel is the hardest test, because its cards cover the most; the sign-in panel shows the most ground."""

ORDER_INTRO = """My own order, having looked at all six on every page at 1440 by 900 and at the panels at full size. It is one opinion; the six are different enough that taste decides."""
ORDER = [
 ("A. A painted dawn.", "The most beautiful of the six and the calmest, and it keeps the home page's colours. It has the thing part 1 found in the best examples, a hand, and the cards read on it without effort. Its cost is file weight and one decision: painted sky here, photographed sky on the home page."),
 ("C. Studio models.", "The most our own, and the only one with an object in it. One small car in each panel's corner gives the eye something to enjoy and leaves everything else plain. It comes second because the models' finish is not yet at the level of Clay's or Cohere's objects, and because its playfulness is a choice about tone that is yours."),
 ("B. A car's surface at first light.", "The best single page of all is its sign-in page. It comes third because on sign-up most of the picture is hidden, and because it is the furthest from the pale site as merged. If a deep panel is wanted, this is the deep one I would take."),
 ("F. The site's own skies.", "The one that fits best and shows least. If the wish is for the panels simply to belong, this does it today at no cost. It is fourth because it adds nothing a visitor has not already seen."),
 ("D. One dawn, in slices.", "Orderly and strong, and the lightest to serve. Fifth because it shares round two's weakness: the shape comes from no mark of ours, however good the reason given for it."),
 ("E. The lot, from above.", "The best idea and the weakest picture. It says what the product does, and it is busy under the cards. Sixth as it stands; with the rows fainter and the lit cars larger it could move up."),
]

PASSED_INTRO = """Looked at and not offered:"""
PASSED = [
 "A wide dawn landscape with a horizon. It is the picture the name suggests first; Martin's sign-in panel shows it belongs to nobody, and a horizon with land in it starts to name a place.",
 "A glow or blur in the Dawn colours (the kind Fireflies and Bolt have). Easy in code, and part 1 found it the weakest kind.",
 "A glossy ribbon or abstract rendered form (Glean, Stripe, Fin). No tie to cars or to the name.",
 "The first set of sky paintings, in muted pearl and grey after Cursor's own palette. They were quiet to the point of drab under the cards; the second, lighter set is direction A. The first set's files and prompt are kept in the kit folder.",
 "The first drawing of the lot, as scattered rounded marks. It read as confetti; redrawn as rows of cars with a glass house each.",
 "The price bar from the car card, enlarged into a ground of its own. It would repeat a part the panel already shows, and the lessons file rules out putting the same object on a page twice.",
 "A halftone or print treatment of a car photograph (after Deepgram's rock). Worth trying if direction B is liked but felt too glossy; not made, to keep the six different in kind.",
 "Eight companies on the first list were not written up (Leonardo, Cal.com, Decagon, Typeform, Mistral, Ramp, ElevenLabs and Modal): the list was shortened once twenty-nine had been read and the five kinds were clear.",
]

FOOT = """Made on 3 December 2026 for the owner to choose from. Nothing here is merged; the app's own grounds, pages and stylesheets are unchanged. The facts for each reference, with the file each was read from, are in the report beside this folder."""
