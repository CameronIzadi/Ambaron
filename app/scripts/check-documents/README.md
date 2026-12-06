# Test documents for the free check

This folder makes the pages that the free check's reader is graded on, and the answer key for each one.
Every document is invented. It is written as HTML, rendered with Playwright's Chromium and then made to look like a scan or a phone photo with Pillow.
Nothing is downloaded.

- The key of each case (`app/eval/check/<case-id>/case.json`) is the truth the eval grades against. It is committed.
- The pictures (`page-1.jpg`, `page-2.jpg`) are git-ignored, so make them before an eval run.

## How to run

From the repository root, with Python 3, Playwright (and its Chromium) and Pillow:

```
python -I app/scripts/check-documents/make_documents.py
python -I app/scripts/check-documents/make_documents.py --only car-04-fl-ric-used-two-page --only repair-07-il-dealer-ro-glare-total
python -I app/scripts/check-documents/make_documents.py --out <another folder> --seed 20261206
```

- A full run of the 26 cases takes about 16 to 40 seconds on this machine.
- The seed is fixed (20261206), and each case draws from its own `Random(f"{seed}:{case id}")`. So two runs on the same machine write the same bytes, pictures included. This was checked by hashing all 55 files from two runs.
- The pages name only fonts that ship with Windows (Arial, Times New Roman, Segoe UI, Consolas, Courier New, Ink Free). On a machine without them Chromium falls back to other fonts: the keys stay right, but the pictures' bytes differ.
- A run deletes a case's old `page-*` files before writing new ones.

## What is in it

- `make_documents.py`: Renders each case, finds where each keyed field was drawn, degrades the picture, builds and validates the key, and writes the files.
- `cases.py`: The 26 cases: the figures, the layout, the planted errors and the degradations.
- `specs.py`: Builds a car quote or a repair from its lines and works the arithmetic. It applies a planted error as a change to a printed figure, and later figures follow the printed one. `car_problems` and `repair_problems` work the printed figures again and must find exactly the planted problems.
- `layouts.py`: The ten layouts. Car quotes: four-square worksheet, buyer's order, email screenshot, retail installment contract with the Truth-in-Lending box, and out-the-door summary. Repairs: dealer repair order, independent shop estimate, and quick-lube invoice. Others: restaurant guest check and parking citation. Each keyed value is wrapped in `<span data-f="field id">`.
- `templates/`: `page.tpl` (the page shell) and one stylesheet for each layout.
- `photo.py`: The degradations: glare, smudge, a crop of the bottom, a background (desk, counter, car seat, dark counter), the photo's turn and perspective, uneven lighting, blur, size and JPEG quality.
- `keys.py`: The constants of `app/src/check/types.ts`, the money and rate parsers, and the validators that every key passes before it is written.

## How a key is made

- **The format.** A key follows the eval's case format (`app/eval/check/README.md`, "case.json"): `id`, `description`, `input.pages` (the page files the case has), `kindHint` (always `null` here), and `expected`. `expected` is either `{ kind, reading }` or, for a page that is no quote or estimate, `{ kind: "none", documentType, legibility }`. After those come our own keys, `dealerState` or `shopState`, `degradations`, `plantedErrors` and `cutOff`; the eval lets them through and does not grade them. Check a run with `npm run eval:check -- --dry-run` from `app/`.
- **The three states.**
  - A field drawn and readable is `read`, with its printed text and its value.
  - A field the layout never draws is `not_on_document`.
  - A field drawn but covered (glare, a smudge, or cut through by a crop) is `unreadable`. An unreadable money line keeps its label and page, with no value.
  - Customer names, addresses, phones and emails are drawn on the pages and never put in a key. The VIN is drawn in full and keyed in full.
- **Where a field is.** After the render, the browser reports each `data-f` element's box and page. A field drawn twice, or drawn outside the sheet, stops the run. So does a field of the spec that was never drawn, unless the case lists it in `extras.not_drawn`.
- **A crop of the bottom.**
  - A field cut through by the crop line is `unreadable`. The run stops if more than 45% of a cut field would still show.
  - A field wholly below the line is not in the picture. It is keyed `not_on_document`, or left out of a line array, and listed in the key's `cutOff` with its label.
  - `cutOff` is an extra key beside the schema's. It records that the field exists on the paper; the eval grades it through the field's own state, so a reader that invents it is counted as inventing.
- **Corrections by hand.** When a printed figure is struck through and a new one is written beside it, the key holds the new figure, and every later figure follows it.
- **Money and numbers.**
  - Amounts are in cents, rounded half up.
  - Rates are in basis points; 8.875% is 887.5.
  - Quantities and hours are in thousandths.
  - `printed` is the text exactly as drawn, and it always parses back to `amountCents`.
- **Signs.** Every amount is keyed with the sign it is printed with, because `printed` must parse back to `amountCents`.
  - Discounts and rebates are printed as credits ("-$1,000.00"), so they are keyed negative.
  - The trade's allowance and payoff are printed as positive figures in a trade box, so they are keyed positive.
  - The trade's net is positive for equity and negative for negative equity (car-04: "-$1,850.00").
  - `types.ts` says "negative for a credit". Its convention and the printed sign agree for discounts, but not for the trade allowance.
- **Part and labour lines.** The unit price and the line total have no label of their own, so their `label` is `null`.
- **The total.** On the retail installment contracts, `total` is the total cash price before the trade and the down payment, as the contract prints it. On the other car layouts it is the out-the-door total.
- **Planted problems.** Each entry of `plantedErrors` begins with the finding code that `types.ts` defines (for example `doc_fee_above_cap:`), then says in words what is wrong. The generator stops if its own check of the printed figures does not find exactly those codes.
- **Legibility.** A case with any unreadable field is `partly_readable`. `other-04` is wholly `unreadable`.
- **The state.** `dealerState` or `shopState` gives the state whose rules the case tests. It is an extra key beside the schema's.

## Degradation tokens

| Token                            | Meaning                                                    |
| -------------------------------- | ---------------------------------------------------------- |
| `phone_photo`                    | Photographed on a surface, with a shadow and a warm cast   |
| `rotation:X`                     | Turned X degrees                                           |
| `perspective`                    | Taken at an angle                                          |
| `uneven_lighting`                | Light falls off across the page                            |
| `glare_patch_off_fields`         | A glare spot that covers no keyed field                    |
| `blur:X`                         | Gaussian blur of radius X                                  |
| `low_jpeg_quality:Q`             | Saved at JPEG quality Q                                    |
| `low_resolution:N`               | Long side reduced to N pixels                              |
| `glare:<field>`                  | A glare patch makes that field unreadable                  |
| `smudge:<field>`                 | A thumb smudge makes that field unreadable                 |
| `crop_bottom_through:<field>`    | The bottom is cut off through that field                   |
| `handwritten_correction:<field>` | That printed figure is struck through and replaced by hand |
| `two_pages_totals_on_page_2`     | Two pictures, with the totals on the second                |

Every picture is at most 2,048 px on its long side and under 1.5 MB.

## The cases

| Case                                    | Kind      | State | Layout                    | Degradations                                                          | Planted problems                                                                            |
| --------------------------------------- | --------- | ----- | ------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| car-01-fl-four-square-new               | car_quote | FL    | four-square               | none                                                                  | none (a surtax capped at $5,000 that looks like a tax error and is not)                     |
| car-02-fl-buyers-order-used             | car_quote | FL    | buyer's order             | photo, 4.2° turn, lighting                                            | tax_does_not_match_rate                                                                     |
| car-03-fl-email-new                     | car_quote | FL    | email screenshot          | none                                                                  | total_does_not_add_up (+$495)                                                               |
| car-04-fl-ric-used-two-page             | car_quote | FL    | installment contract      | photo, perspective, lighting, two pages                               | payment_does_not_match_terms (+$38); negative equity                                        |
| car-05-tx-four-square-new               | car_quote | TX    | four-square               | JPEG quality 10, 1300 px                                              | none                                                                                        |
| car-06-ca-buyers-order-new              | car_quote | CA    | buyer's order             | blur 1.1                                                              | doc_fee_above_cap ($125 against $85)                                                        |
| car-07-mi-email-used                    | car_quote | MI    | email screenshot          | photo of a monitor, perspective, lighting, blur                       | none                                                                                        |
| car-08-mo-otd-used                      | car_quote | MO    | out-the-door summary      | photo, 2.5° turn, lighting                                            | doc_fee_above_cap ($695 against $620.79)                                                    |
| car-09-md-ric-new                       | car_quote | MD    | installment contract      | none                                                                  | doc_fee_above_cap ($899 against $800); finance_charge_does_not_match (−$250)                |
| car-10-ga-four-square-used-correction   | car_quote | GA    | four-square               | photo, 3° turn, lighting, price corrected by hand                     | none (the key holds the corrected $23,250)                                                  |
| car-11-ny-buyers-order-used-cropped     | car_quote | NY    | buyer's order             | photo, 1.5° turn, lighting, bottom cropped through the finance charge | none (the total and three other fields are cut off)                                         |
| car-12-fl-otd-new-two-page-glare        | car_quote | FL    | out-the-door summary      | photo, lighting, glare on a fee, two pages                            | none                                                                                        |
| car-13-tx-email-used-smudged-vin        | car_quote | TX    | email (printed)           | photo, 2° turn, lighting, smudged VIN                                 | payment_does_not_match_terms (−$45)                                                         |
| car-14-fl-ric-certified-photo           | car_quote | FL    | installment contract      | photo on a car seat, 5.5° turn, lighting, JPEG quality 34             | none                                                                                        |
| repair-01-fl-dealer-ro-statement        | repair    | FL    | dealer repair order       | none                                                                  | none (Florida's statement printed)                                                          |
| repair-02-fl-shop-estimate-no-statement | repair    | FL    | shop estimate             | photo, 3° turn, lighting                                              | florida_fee_statement_missing                                                               |
| repair-03-tx-quick-lube-low-jpeg        | repair    | TX    | quick-lube invoice        | blur 0.6, JPEG quality 12, 1150 px                                    | none                                                                                        |
| repair-04-tx-shop-estimate-labour-taxed | repair    | TX    | shop estimate             | photo, perspective, lighting                                          | labour_taxed_where_exempt; line_does_not_multiply                                           |
| repair-05-ny-dealer-ro-two-page         | repair    | NY    | dealer repair order       | photo, 1° turn, two pages                                             | none (New York taxes labour)                                                                |
| repair-06-ga-shop-estimate-labour-taxed | repair    | GA    | shop estimate             | photo, 1.5° turn, lighting, glare off the fields                      | labour_taxed_where_exempt                                                                   |
| repair-07-il-dealer-ro-glare-total      | repair    | IL    | dealer repair order       | photo, perspective, lighting, glare on a labour rate                  | total_does_not_add_up (+$100)                                                               |
| repair-08-fl-quick-lube-blur            | repair    | FL    | quick-lube invoice        | photo, 2° turn, blur 1.3                                              | none (fees a large share; statement printed)                                                |
| other-01-ga-otd-text-to-reader          | car_quote | GA    | out-the-door summary      | none                                                                  | a line addressed to the reader; `textAddressedToReader` is true and the real total is keyed |
| other-02-restaurant-receipt             | none      | none  | restaurant guest check    | photo, 3° turn, lighting                                              | none                                                                                        |
| other-03-parking-ticket                 | none      | none  | parking citation          | photo, 6° turn, lighting                                              | none (has a fine and a late amount that are not a quote)                                    |
| other-04-unreadable-photo               | none      | none  | buyer's order, unreadable | photo, 7° turn, lighting, blur 9, JPEG quality 30, 700 px             | none (documentType and legibility `unreadable`)                                             |

The case's own `description` in its key says the same in full.

## Adding a case

1. Add a spec to `cases.py`.
2. Run the generator with `--only <id>`.
3. Look at the pictures at full size. A field the key calls `read` must be readable, and one it calls `unreadable` must not be.
4. Commit the key.

The generator refuses to write a key that fails validation, or whose planted problems differ from what it finds in the printed figures.
