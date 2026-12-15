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

**Supplier note:** `.env.supplier` currently has `LOGIN_PATH=/https://stage.supplier.pactap.com/auth/login`,
which is a full URL pasted after a slash. The helper's login may then open a wrong address. If supplier
login fails, ask the user to set the login path to `/auth/login` in the QA Agent UI (Settings > Supplier).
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

## Adding a portal later

The QA Agent app knows only `admin`, `buyer` and `supplier` (the `PANELS` list in `src/config.ts`), and its
UI shows only those. Adding a portal there means changing the app, which is out of scope for this skill.
The skill itself supports extra portals without any app change:

1. The user copies `.env.panel.example` to `.env.<name>` (lower-case letters, digits and dashes), for
   example `.env.logistics`, and fills in `BASE_URL`, `ALLOWED_HOSTS`, `LOGIN_PATH`, `QA_USER` and
   `QA_PASS`. Files matching `.env.*` are already git-ignored.
2. Run `browser.ts start --panel logistics`.
3. Add a row to the table above when the user asks to make the portal permanent.

## Permission testing across portals

Permission cases check what *this* portal's user can and cannot do. To compare roles (for example
"a supplier cannot see another supplier's quote"), run the case on each portal separately, one session at
a time, and reference both results in the discrepancy.
