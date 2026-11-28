# The website and the buyer's account

This is the contract for the pages a customer sees in a browser: where the buyer starts, how the buyer signs in, and their settings. It was written before the code. Where the code and this file disagree, one of them is wrong: fix it and say which.

Decided by the user on 2026-11-15:

- The setting that stops the buyer's conversations being used to improve Ambaron lives on a website the buyer signs in to, not in the chat.
- The buyer signs in with their phone number and a one-time link that Ambaron texts them. There is no password.
- The buyer signs up on the website and gives their name there, before their first text. The buyer can tell Ambaron later to call them something else. (Replaced on 2026-11-27, when the marketing page's one field became the way in: sign-up now asks for an email address and nothing else, and Ambaron learns a name only if the buyer gives one in the chat. See rules 13 to 15.)
- Ambaron serves only people who have signed up. A text from a number that has not is turned away.
- The buyer's first text is answered with a welcome, and Ambaron sends its contact card for them to save, as OpenAI's Dots does. The picture for the card comes later.

Everything else here is the lead's design and is listed again at the end as choices the user has not reviewed.

## The pages

The same server that takes the webhooks serves them. There is no separate site and no script on any page. The one picture, the QR code after sign-up, is drawn by the server as an inline `<svg>` element, so nothing is loaded for it.

| Path                        | What it is                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /`                     | The start page: one line on what Ambaron is ("Ambaron is the AI advocate for car buyers."), the one email field with a button that posts to `/signup`, and a link to sign in.                                                                                                                                                                                                      |
| `GET /signup`               | A form with one field, the buyer's email address.                                                                                                                                                                                                                                                                                                                                  |
| `POST /signup`              | Takes the email address and answers with the page that starts the conversation: a QR code that the buyer's phone's camera reads, a button that opens their messages app, each with a text to Ambaron ready to send, and the number and the text written out below them for a phone that will open neither. A wide screen gets the QR code first and a phone gets the button first. |
| `GET /signin`               | A form with one field, the buyer's phone number.                                                                                                                                                                                                                                                                                                                                   |
| `POST /signin`              | Takes the number. Always answers with the same page.                                                                                                                                                                                                                                                                                                                               |
| `GET /sign-in-link/:token`  | The page a texted link opens. It shows one button, "Sign in". Opening it changes nothing.                                                                                                                                                                                                                                                                                          |
| `POST /sign-in-link/:token` | The tap. It uses the link up and starts a session.                                                                                                                                                                                                                                                                                                                                 |
| `GET /account`              | The buyer's settings. Needs a session.                                                                                                                                                                                                                                                                                                                                             |
| `POST /account/improve`     | Turns the use of the buyer's conversations to improve Ambaron off or on. Needs a session.                                                                                                                                                                                                                                                                                          |
| `POST /signout`             | Ends the session.                                                                                                                                                                                                                                                                                                                                                                  |

## Rules

1. **A sign-in link goes only to a number that is already a customer's.** The buyer's first text to Ambaron is what made them a customer and is their agreement to be texted. Ambaron never texts a number that has not texted it, so the form cannot be used to make Ambaron text a stranger.
2. **The form never says whether a number is a customer's.** Whatever is typed, the answer is one fixed page: if that number has texted Ambaron, a link is on its way. The answer takes the same path through the code either way, and nothing about the number is logged.
3. **The link is made and sent the way an approval link is.** A random token of at least 32 bytes. Only its hash is stored. The text that carries it is fixed wording written by code, recorded once as an outgoing action before it is sent (rule 3 of `AGENTS.md`), and the link is sealed and put into the text by code at send time, so it never reaches the model, the message history, the run trace or a stored error (rule 6 of `AGENTS.md`). No model run is started by asking for a link, and no tool can make one.
4. **The link works once and for ten minutes.** Opening it (`GET`) uses nothing up: messaging apps and scanners fetch a link to draw its preview. Only the button's `POST` signs the buyer in. A used, expired or unknown link gets one fixed page that does not say which it was.
5. **Limits.** At most three links for one customer in an hour and ten in a day, counted in the database. Asking again inside the limit sends nothing and shows the same page. A link is not sent while the buyer's line is paused by an opt-out, or when the texting provider reported their last text as not delivered: those sends would fail, and the page still says the same thing.
6. **A session is a random id in a cookie.** Only its hash is stored. The cookie is `HttpOnly`, `SameSite=Lax`, `Path=/`, and `Secure` whenever the public address is `https`. A session ends after thirty days, or fourteen days without use, or when the buyer signs out. Signing in does not end the buyer's other sessions. Signing out ends this one.
7. **Every form that changes something carries a token tied to the session,** checked on the server, as well as the cookie. A `POST` without it changes nothing.
8. **The settings page shows only the buyer's own things:** their number with all but the last four digits hidden, the email address from their sign-up marked as not verified (there is no way to change it there yet), the switch with a plain sentence on what it does, and a sign-out button. The sentence says that the buyer's messages are still kept either way, because they are their conversation and Ambaron's memory, and that turning the switch off stops the record of how Ambaron worked on them from being written and keeps their conversations out of anything read to improve Ambaron.
9. **The switch is changed by one function, as the owner.** The run role has no right to change that column, so nothing a model does can change it. The page calls the function with the customer id taken from the session and from nowhere else.
10. **None of the tables behind this can be read or written by a run.** Sign-in tokens and sessions are not customer data a model needs. The run role gets no grant on them, and a test fails if it is ever given one.
11. **Every page sends:** `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and, on any page behind a link or a session, `Cache-Control: no-store`. Every value written into a page is escaped.
12. **Errors here follow the house rule:** fixed words, no token, no phone number, no provider's words.

## Signing up, and the buyer's first text

13. **Signing up asks for the buyer's email address and nothing else.** No phone number is typed into a form: their number is the one their first text comes from. So the form cannot be used to make Ambaron text anyone. The address is checked only for its shape: trimmed, at most 254 characters, one `@`, a domain with a dot, no space or control character, and zod's email check. The domain is kept in lower case and the part before the `@` as typed.
14. **A sign-up is an email address and a short code, kept for a day.** The code is random, written in letters and digits that cannot be mistaken for one another, in one fixed shape (two groups of four). Only its hash is stored. The text the button prepares is fixed wording that ends with the code.
15. **The buyer's first text that holds a live code makes them a customer with the email address on their card.** Code looks in an incoming text for that one fixed shape and nothing looser, looks the code up by its hash, and if it is live and unused, marks the code used and, in the same transaction that makes the buyer a customer, puts the address on their card as `email`, with `email_verified` set to `false`. A text from someone who is already a customer is not looked at for a code, so nothing on their card is replaced this way. A text from a number that is not a customer's, with no code, a wrong one or a stale one, is turned away under rule 20. The address is data wherever it is shown: to the model, on a page.

    **The email address is not verified, and it is not an identity.** Nothing proves that the address belongs to the person who typed it: anyone can type anyone's address into the form. So it is never written to `customer_identities`, which holds the identities that were proved (the phone number a text came from) and has a unique index on kind and value. Two pending sign-ups may hold the same address, and two customers may have the same unverified address on their cards. Neither case fails, and no page or text says that an address is already known: the sign-up form answers every well-formed address the same way. Nothing is sent to the address, and nothing signs in with it. The model cannot set or change it: `update_card` refuses the fields `email` and `email_verified`, in any spelling, in fixed words that say the email is set on the Ambaron website.

    **What the code does with the email, in one place.** The sign-up row (`signups`) keeps the address as cleaned, a hash of the code and a keyed hash of the visitor's network address, and is deleted once its day is over, used or not. When the buyer's first text claims the code, `claimSignUp` marks the row used and the router writes the address on the new customer's card as `email`, with `email_verified: false`, in the same transaction that makes the customer. From then on the address is read in two places only: the settings page shows it, escaped and followed by "(not verified)", and every run's state note shows the card to the model, whose rules say it was typed on the website, has not been checked and is never proof of who the buyer is. Nothing is sent to it, nothing signs in with it, no identity is made from it, and the model cannot change it: `update_card` refuses it.
16. **A code never signs a browser in.** The browser that filled in the form gets nothing when the text arrives. If it did, someone could fill in the form, talk another person into sending the code, and be handed that person's account. Signing in is always the texted link.
17. **The buyer tells Ambaron what to call them in the chat,** and the tool that already writes their card keeps it. Signing up gives no name, so the model knows one only if the buyer gives it.
18. **Sign-ups are limited** for one address on the network and in all, counted in the database, and old ones are swept away. Over the limit the form answers with one fixed page.
19. **The welcome.** On a customer's first text, the model is told that it is the buyer's first, and that signing up gave it no name to use. It answers what the buyer said and says in a line who it is. Then code shares the line's contact card into the chat and sends one fixed line after it. The card goes out once for a customer, only over iMessage, only when a card has been set up for the line, and only after the reply has been sent, because the provider lets a card be shared only into a chat the line has already written in. It is an outgoing action like any other: recorded once before it is sent, and never retried when the outcome is unknown (rule 3 of `AGENTS.md`). If the card cannot be shared, the fixed line is not sent.

20. **A number that has not signed up is turned away.** A text from a number that is not a customer's and holds no live code makes no customer, starts no model run and is not kept: its words are not stored. Code answers it with one fixed text that says Ambaron talks only with people who have signed up on its website. That text holds no web address, because the texting provider refuses a link in the first message of a chat. The same number is answered at most once in a day, however often it writes, and the answer is recorded with its key before it is sent, as any send is. What is kept about such a number is the number, when it was last answered and a count, for thirty days. Someone who is already a customer is never turned away, whether or not the buyer signed up on the website: customers from before this rule keep their accounts.
21. **The rule can be switched off for development and for tests** with one setting, off only when it is set so. In production it cannot be switched off.

22. **The QR code holds only what the page already shows the buyer:** the line's number and the prepared text with their code, as `SMSTO:number:message`. The server draws it into the page as an inline `<svg>` of plain shapes: no image address, no data address, no canvas and no script, so the headers of rule 11 stay as they are. It is black on white whatever the page's colours, with a blank border four modules wide, and its text alternative says what it is for and does not repeat the code. The buyer's email address is not in it. Nothing new is stored and nothing new leaves the server. When texting is a stand-in there is no number, and no QR code is drawn.

The fixed text to a number that has not signed up:

> Hi, this is Ambaron. I can only chat with people who have signed up. Sign up on the Ambaron website, then text me from the button there.

The fixed line after the card:

> I sent you my contact card too. Save it and you can text me here anytime.

The text the sign-up button prepares, with the code put in by code:

> Hi Ambaron! My sign-up code is {{code}}

## The text

One fixed wording, with the link put in by code:

> Your Ambaron sign-in link: {{link}} It works once and expires in 10 minutes. If you did not ask for it, ignore this text.

## The look

The pages use the colours of the product brief: off-white `#faf9f5`, ink `#141413`, clay `#c15f3c`. Light only. Styles are inline in a `<style>` element, with no outside font or file.

## How the code differs from this file, and what it chose

Written by the implementer of the pages (rules 1 to 14, 16 and 18), 2026-11-15. The texting side (rules 15, 17 and 19 to 21) was built the same day, and its differences are at the end of this list.

- **Rule 5, the opt-out.** Nothing in the code pauses a line. The opt-out words (`docs/alerts.md`, rule 11) turn off only the texts Ambaron sends first, so a sign-in link still goes to a buyer who texted STOP, and the texting provider may refuse it. The other half is built in part: no link goes out when the provider reported the buyer's last ordinary text as not delivered. When the text reported was itself a sign-in text, the report is not recorded against it and the next request sends another link. A review reproduced it, and it is listed in the README.
- **Rule 4, a late text.** The two-minute deadline is checked before the buyer's number and thread are read, so a database that stalls between the check and the send can let a text out with a link that has already run out. A review reproduced it.
- **Rule 6, fourteen days without use.** A session's last use is written at most every five minutes, so a session can end up to five minutes before fourteen days of no use.
- **Rule 4, the ten minutes.** They run from when the link was asked for, not from when its text was sent. An approval link's clock is restarted at send time by the run role, and the run role has no right on the sign-in tables (rule 10), so that could not be copied. To keep "expires in 10 minutes" close to true, a text that has not gone out within two minutes is not sent.
- **Rule 3, the message history.** The text is kept in the buyer's thread as an approval text is: the fixed wording with a placeholder where the link went. A later run can see that a link was sent and never the link.
- **Rule 2, the same path.** The answer is sent before any work is done, and the lookup and the send run behind it. A request is lost if the process dies in that moment.
- **Rule 7, forms before a session.** The three forms that have no session yet (sign up, ask for a link, the tap) cannot carry a token tied to one. Every `POST` to these pages is refused when the browser marks it as coming from another site (`Sec-Fetch-Site`, and `Origin` where that header is missing). A browser that sends neither is let through. The two forms that need no session at all, `/signup` and `/signin`, are open to anyone on purpose, so a request from another site can do nothing a person could not do by typing into the form: at worst one sign-in text to a customer's own phone, inside the limits. That is why they carry no token of their own.
- **Rule 11, `no-store`.** Sent on every page but the start page, which is more than the rule asks.
- **Rule 6, the cookie's name.** `__Host-ambaron_session` when the address is `https`, which makes the browser hold it to `Secure`, `Path=/` and no domain. `ambaron_session` on plain `http`.
- **Rule 10 and the architecture test.** `signups` has no customer id, and the test's one list for such a table demands that runs may read it. So the test has a second, stricter list for it: row security on, no policy, no grant. `signin_links` and `web_sessions` have the usual policy and no grant.
- **Rule 14.** The code is eight characters from 31 letters and digits (no I, L, O, 0 or 1), such as `K7QM-2XHD`.
- **Rule 18.** Ten sign-ups a day from one address and 2,000 from all. The address is the connection's, or the last entry of the header named by `CLIENT_ADDRESS_HEADER`, and is kept for a day as a keyed hash (HMAC-SHA256 under a key derived from the vault key), because an address has so few possible values that a plain hash could be reversed by trying them all. When no address can be read, only the limit on all applies. Over a limit the answer is one fixed page with status 429.
- **Rule 22, what the QR code holds.** No single form is documented to carry a message on both phones. Apple's page for the `sms:` scheme says the address must hold no message text and says nothing of what the Camera does with a QR code. RFC 5724 defines `sms:number?body=`, which is the form Android takes in a link, and iPhone wants `&body=` there, so one address cannot be written for both. `SMSTO:number:message` is the form QR readers share: ZXing's reader parses `smsto:number(:body)` and takes the body as written, and Google's ML Kit reads "a 'SMS:' or similar" code into a number and a message. So the code holds `SMSTO:`, the number, a colon and the text, not percent-encoded. It has not been scanned with a real phone.
- **Rule 22, how it is drawn.** The modules come from the `qr` package (no dependencies of its own), at medium error correction: a screen is not damaged the way print is, and a higher level would make the modules smaller at the same size. It is drawn 232 CSS pixels wide, which for the prepared text is 41 modules a side with the border, between 5 and 6 pixels a module. A test paints the drawn code onto a bitmap and reads it back with the same package's decoder.
- **Rule 22, the order.** A visitor whose user agent names Android, iPhone, iPod or a mobile browser gets the button first and the QR code last. Everyone else gets the QR code first. All three ways are on the page either way, so a wrong guess, such as an iPad that calls itself a Mac, costs only the order.
- **The button.** `sms:number&body=` for iPhone and Mac and `sms:number?body=` for Android, chosen from the user agent. Apple's own page for the `sms:` scheme documents no body at all, so the prepared text rests on behaviour that Apple does not promise.
- **A typed number** must be laid out as one US number, by one strict pattern, and is then asked of `libphonenumber-js` (`src/account/phone.ts`): a +1 number in Canada, the Caribbean or a US territory, and a number no US line can have, are refused. A number read wrongly, or refused, costs only that no link is sent.
- **An email address** that fails the check of rule 13 is asked for again, with status 400 and the form, and nothing is stored. The page after a good one does not write the address back. The check takes printable ASCII only, so an address with letters outside it (an internationalised address) is refused: that is narrower than mail allows, and was chosen so that no address can pass for another when it is shown.
- **A sign-in link pasted into the chat** is removed before the text is stored, as an approval link is. The link's path is `/sign-in-link/`, which no shop uses, where the first version used `/s/`: a review showed that an ordinary shop slug of 43 characters after `/s/` was taken for a token. Only `/sign-in-link/` followed by exactly the 43 characters of a token, with no address-safe character after them, is taken for a sign-in link, and an address with `/s/` in it is never touched.
- **Production refuses to start** unless `PUBLIC_BASE_URL` is `https`.
- **Rule 14, only the hash.** The buyer's text would otherwise hold the code in plain words, so the router puts the fixed marker `[removed]` where each code stood before the event is stored, for a new customer and for one who already exists. A word is taken for a code when a sign-up is on record for it, live, used or stale. Other words of the same shape are left alone.
- **Rule 11, a form that is too large** (over 8 KB) is answered 413 in fixed words with the same headers.
- **Rule 15, finding the code.** The one fixed shape is looked for in the text as the buyer wrote it, standing alone, with no letter or digit of any script against it, in either case of letter, and only the first three things of that shape in a text are tried. A text from someone who is already a customer is not looked at for a code, so the email on the buyer's card is never replaced this way and the code stays unused. With rule 21 switched off, a code in a first text still puts the email on the card.
- **Rule 17.** The card tool keeps what the buyer is called under the one key `name`, cleaned and cut to 40 characters. A name with nothing usable in it is refused.
- **Rule 15, the card tool and the email.** `update_card` refuses any field that reads as the email once lower-cased, with spaces and dashes read as underscores: `email`, `Email`, `e-mail`, `email address`, `email_verified` and the like. The fixed words are: "the buyer's email address is set on the Ambaron website and cannot be set or changed in the chat. Do not store it here. If the buyer asks, tell them it is set on the Ambaron website." The refusal is wider than the two keys so that a near spelling cannot put a second, model-written address beside the one from the sign-up.
- **Rule 8, the email on the settings page.** It is read from the card in the buyer's own scope and shown escaped, followed by "(not verified)". A customer with no email on their card (one made by a first text with rule 21 off) is shown "(no email on file)".
- **Rule 19, "after the reply has been sent".** The card is shared when the run the buyer's text started has ended, and only if a text of ours is recorded as sent in that thread. It is not tied to the buyer's first text: it is offered after each of their texts until one share has been recorded for them. So a customer whose first reply failed gets it after the next reply that goes out, and a customer from before a card was set up gets it at the buyer's next text. It needs Linq's id for the chat, which arrives with the buyer's text. A thread with no such id gets no card.
- **Rule 19, a failed share.** Failed or unknown, the share is never tried again for the buyer, the fixed line is not sent, and the buyer is told nothing: it is nothing the buyer asked for. A share that was recorded and left unsent by a crash is sent after the restart even if `CONTACT_CARD` was switched off in between.
- **Rule 19, the model learns the buyer's name** from their card, which every run is shown, once the buyer has told it and the card tool has kept it. The first-text note says that signing up gave no name and tells the model not to guess one. The model's rules say that the card's `email` was typed on the website, has not been checked, is never proof of who the buyer is, and is set on the website.
- **Rule 20, what is kept.** Beside the number, when it was last answered and a count, the row holds the key and the outcome of that answer and the time of the last text. Thirty days run from when the number was last answered, so a number that keeps writing is kept.
- **Rule 20, a refused answer.** An answer the provider clearly refused (a number that asked the line to stop, say) is not tried again inside the day, the same as one whose outcome is unknown.
- **Rule 20, the answer is not an outgoing action.** An action belongs to a customer, and this number is nobody's. The answer is recorded in the number's own row, with its key, before it is sent.
- **Rule 21.** The setting is `SIGNUP_REQUIRED`, `on` unless it is set to `off`. A second setting, `CONTACT_CARD`, says whether a card is set up for the line, and is `off` unless it is set to `on`.

## What is not in this version

- An account before the buyer's first text. Signing up only prepares the buyer's email address: the buyer becomes a customer when the buyer sends the first text, and until then nothing of theirs can be signed in to.
- The picture on the contact card. The card is set up for the line once, outside this code, when the picture exists.
- A real share of the contact card. The call to Linq is written from its documentation and has never run.
- The buyer's searches, their preferences, or deleting their data from the page.
- A sign-in for the owner of Ambaron to read conversations in production.
- Verifying the email address, sending anything to it, and changing it on the settings page.
- A privacy policy and terms. The start page links to neither until they are written.
- Asking for the link in the chat.

## What cannot be tried on a developer's machine

The link is built from `PUBLIC_BASE_URL`. While that is `http://localhost:3000`, a texted link opens only on the machine the server runs on, not on the buyer's phone. A phone test needs the server at a public `https` address.

## Choices the user has not reviewed

- The pages are served by the application's own server, not a separate site.
- The link is texted only to a number that has already texted Ambaron, and the form does not say whether it has.
- Ten minutes for a link, thirty days for a session and fourteen days without use.
- Three links an hour and ten a day for one customer.
- A confirm button on the page the link opens, so that a link preview cannot sign anyone in.
- Signing in does not end the buyer's other sessions.
- The wording of the text and of the sentence beside the switch.
- The buyer cannot ask for the link in the chat.
- Signing up asks for an email address and no phone number, and the address reaches the buyer's card, unverified, through a code in their first text. (The one email field is the user's choice, from the marketing page; the rest is the lead's design.)
- The browser that signed up is not signed in when the buyer's text arrives.
- A sign-up lasts a day.
- The fixed text to a number that has not signed up names no web address, and such a number is answered once a day.
- The words of a text from a number that has not signed up are not kept, and the number is kept for thirty days.
- Customers who existed before sign-up was required keep their accounts.
- The model writes the welcome, and code writes only the line after the contact card.
- The wording of the prepared text and of the line after the card.
