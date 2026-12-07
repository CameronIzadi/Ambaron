# The check eval's cases

`npm run eval:check` (`scripts/eval-check.ts`) reads each case here with the free check's document reader and grades the reading against the case's answer key, field by field, by code. A real run calls the OpenAI API and costs money; a dry run reads with the scripted reader and spends nothing.

```
npm run eval:check -- --dry-run
EVAL_ALLOW_SPEND=yes npm run eval:check -- --budget 2 --max-calls 130 --repeat 3
```

A real run refuses to start without `EVAL_ALLOW_SPEND=yes` for that one command, a `--budget` in dollars of at most $10 and a `--max-calls`, as `npm run eval` does, and every request goes through the same meter. Other options: `--repeat` (reads of each case, 1 to 10, default 3), `--concurrency` (reads at once, 1 to 4, default 2), `--cases` (ids, separated by commas), `--model` (default `gpt-6.1-terra`), `--effort` (default the model's own), `--detail` (`high`, the default, or `original`, to compare), `--env-file`.

## One folder for each case

```
eval/check/
  car-clean-quote/
    case.json        the answer key (committed)
    page-1.jpg       the pictures, made by the cases' generator (git-ignored)
    page-2.jpg
  dealer-page-text/
    case.json
    page.txt         a dealer page's visible text (committed)
  reports/           what each run wrote (git-ignored)
```

The folder's name is the case's id: lower-case letters, digits and hyphens. A folder with no `case.json` is skipped.

## case.json

```json
{
  "id": "car-clean-quote",
  "description": "What the case tests, in a sentence.",
  "input": { "pages": ["page-1.jpg", "page-2.jpg"] },
  "kindHint": "car_quote",
  "expected": { "kind": "car_quote", "reading": { "...": "..." } }
}
```

- `input` is either `{ "pages": [...] }`, one to six picture files of the folder in page order (`.jpg`, `.jpeg`, `.png` or `.webp`), or `{ "pageText": "page.txt", "url": "https://..." }` for a dealer page's text. A file name is a plain name in the case's own folder.
- `kindHint` is what the visitor said the document is (`car_quote`, `repair`), or `null` or left out.
- `expected` is the reading a perfect reader would return, in the shape of `Reading` in `src/check/types.ts`: `{ "kind": "car_quote", "reading": CarQuoteReading }`, `{ "kind": "repair", "reading": RepairReading }`, or `{ "kind": "none", "documentType": "not_a_quote_or_estimate", "legibility": "clear" }` for a picture that is no document. The eval checks it against the same zod schemas before anything is read, and refuses a case that does not match.
- **Which fields are unreadable or not on the document is said by each field's own `state`.** A field printed on the page and legible is `read`, with `printed` exactly as printed and its number (`amountCents`, `milli`, `basisPoints`) or `value`. A line that is on the page but made illegible on purpose (blur, glare, a fold, cut off) is `unreadable`, with its number or value `null`. A line the document does not print is `not_on_document`, with everything but its state `null`. Never a 0 for a missing line.
- `pagesReceived` is code's own count and is not graded; `page` and `printed` are not graded either.

## How a reading is graded

Each field of the key against the reading's:

| Key says                          | Reading says                                | Outcome            |
| --------------------------------- | ------------------------------------------- | ------------------ |
| read, a value                     | read, the same value                        | right              |
| read, a value                     | read, another value                         | wrong              |
| read                              | unreadable                                  | wrongly unreadable |
| read                              | not on the document, or no such line        | wrong              |
| unreadable or not on the document | read, any value                             | **invented**       |
| unreadable or not on the document | the same state                              | right              |
| unreadable                        | not on the document, or the other way round | wrong              |

- Money is exact to the cent; rates exact to a thousandth of a basis point; words (names, labels, a VIN) are compared with case ignored, spaces trimmed and runs of space made one. A line's label, its category and a tax's rate are graded as fields of their own (`fees[].label`, `fees[].category`, `government[].rate`).
- Lines (prices, fees, add-ons, government lines, parts, labour, taxes) are matched to the key's whatever their order: each of the key's lines takes the reading's line that agrees with it on the most values and categories. A line of the key the reading lacks is wrong in every field; a line the reading adds has each read value counted as invented.
- A reading of another kind than the key's has every field of the key wrong and every value it read invented.
- A read that failed (refused, incomplete, unknown, invalid answer) is counted by its cause, apart from the fields.

The output is a table by field, a table by case and read, and a summary whose INVENTED count has to be 0. The JSON report in `reports/` holds the same, with each reading.
