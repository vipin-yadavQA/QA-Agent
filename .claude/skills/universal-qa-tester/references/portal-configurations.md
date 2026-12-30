# Portal configurations

The QA Agent keeps each portal (it calls them "panels") in its own git-ignored file, `.env.<panel>`, in the
project root. That way credentials for one portal can never leak into another (`src/config.ts`). This skill
reads the same files through the project's `config.ts`. **Never print, copy or edit these files, and
never ask the user to paste a password into chat.** Logins are set in the QA Agent UI (Settings) or in
the files by the user.

## Built-in portals

| Portal | `--panel` | Base URL (staging) | Login path | Who uses it |
|---|---|---|---|---|
| Admin Portal | `admin` | https://stage.admin.pactap.com | /auth/login | Pactap operations and admin users |
| Buyer Portal | `buyer` | https://stage.buyer.pactap.com | /auth/login | Buyers: products, RFQs, orders, the Pactap AI assistant |
| Supplier Portal | `supplier` | https://stage.supplier.pactap.com | see the note below | Suppliers: quotes, orders, POs |

These values are from the `.env.<panel>` files as of 2026-12-09. The files are the source of truth, and
`browser.ts start` and `status` print the URL actually in use.

Keys in each file: `BASE_URL` (site root), `ALLOWED_HOSTS` (comma-separated exact hosts or
`*.example.com`), `LOGIN_PATH`, `QA_USER`, `QA_PASS`.

**Login path:** a whole address pasted as `LOGIN_PATH` is cut down to its path when it is read, so
`/https://stage.supplier.pactap.com/auth/login` in `.env.supplier` works as `/auth/login`. If a login still finds
no form, ask the user to check the panel's address and login path in the QA Agent UI (Settings).
Don't edit the file yourself.

## How login works

`browser.ts start` calls the QA Agent's own `login()` (`src/explore.ts`), which:

1. opens `LOGIN_PATH`
2. fills the field labelled or placeholdered *email* or *username*, then the *password* field
3. clicks the button named *Log in* or *Sign in*
4. waits up to 20 s to leave the login page. If it doesn't, it reports "Login failed for the <panel>
   panel".

If login fails, check whether the credentials are missing (the error names the file), whether the URL is
wrong, or whether the login form has an OTP or captcha step. In the last case, ask the user. Never try to
bypass an OTP or captcha.

## Any other web application: `others`

The user sets the address, an optional login and optional business rules in the QA Agent UI (Settings > Applications
and logins > Others). They are kept in `.env.others` and `.qa/others-rules.md`, one site at a time.

1. Run `browser.ts start --panel others`. Without a saved login it opens the site as a visitor.
2. Check the address it prints is the site the user asked for. If not, ask the user to change it in Settings.
3. Judge by the user's documents and `.qa/others-rules.md`. Pactap's business rules do not apply.
4. It may be a live site. The safety guard does not stop "Submit", "Checkout" and similar buttons, so ask what must
   not be done, and never submit, buy or book anything unless the user allowed it for this run.

If "Sign in" is only a button on the page, login presses it and fills in the form that opens. Logins with an OTP, a
captcha or separate steps are not supported.

## Permission testing across portals

Permission cases check what *this* portal's user can and cannot do. To compare roles (for example
"a supplier cannot see another supplier's quote"), run the case on each portal separately, one session at
a time, and reference both results in the discrepancy.
