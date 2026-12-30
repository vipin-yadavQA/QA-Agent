# Pactap business rules

**Only for the Pactap portals (admin, buyer, supplier).** On `others` (any other web application) none of the rules
below apply. Read `.qa/others-rules.md` instead, if it exists: the QA engineer wrote it in the app's Settings, and it
overrides the documents. The general advice under "Counting lists" is still useful there.

These are rules the Pactap team has confirmed. Apply them every time you write test cases, judge a result
or write a discrepancy, on every portal and module, including the AI chatbot. They override your own
reading of a screen's wording.

## Pending orders

**An order is pending when its status contains the word "Pending", whatever the reason.**

- "Mass Approval Pending", "PPS Approval Pending", "Order Acceptance Pending", "Supplier Acceptance
  Pending", "Customer/Buyer Confirmation Pending", "Payment Pending" and any other "... Pending" status are
  all pending orders. A plain "Pending" is pending too.
- **Count every one of them as pending.** "How many pending orders", "orders awaiting action", "open
  orders still pending", "not pending" and similar questions must all use this one rule.
- **Do not judge on wording.** The same order can carry different pending labels on different screens
  (for example, Dashboard "PPS Approval Pending", My Orders "Mass Approval Pending") or in the chatbot
  (plain "Pending"). As long as it is treated as pending, a different label is **not** a discrepancy.
- **The status does not tell you who the order is waiting on.** "Mass Approval Pending" can be waiting on
  the supplier as well as on the buyer. Do not assume a "... Approval Pending" order needs the buyer's
  action, and do not fail a case only because the app or the chatbot says the buyer has nothing to
  approve. Verify it as described below.

### Is a pending order waiting on the buyer? (the only way to verify)

The status text never tells you. Open the order and look at its action buttons:

1. Open My Orders > Pending Orders and scroll the list to the end.
2. Click the order's Product ID (or Order ID) to open the order page.
3. Look at the approval buttons on that page. **Do not click them.**
   - **PPS approval:** the order waits on the buyer only if the **Approve PPS** button is **active**
     (enabled).
   - **Mass approval:** the order waits on the buyer only if the **Approve Mass Production** button is
     **active** (enabled).
   - Acceptance or confirmation (for example a lead-time change): the order waits on the buyer only if
     **Accept / Reject** are **active**.
   - If the button is missing, greyed out or disabled, the order is waiting on the supplier (or Pactap),
     not the buyer. It is still a pending order.
4. Take a screenshot of the order page with the button state as evidence.

Use this check whenever a case asks which orders need the buyer's approval or action ("Which ones need my
approval?", "Which orders are waiting for mass approval?", "orders awaiting my action"). The expected
answer is exactly the set of orders with an active approval or accept button. A chatbot or screen that
says "none need your approval" is correct when no order has an active button, and wrong when one does.
Approve, Approve PPS, Approve Mass Production, Accept and Reject are guarded buttons: read their state,
never press them unless the user explicitly allows that button for the run.

### What is a real discrepancy

- An order whose status contains "Pending" is left out of a pending count or list, shown as ongoing,
  completed or "not pending", or counted twice.
- A pending count differs depending on how the question is worded, or differs from the screen.
- A non-pending order (ongoing, completed, cancelled) is counted as pending.

### What is not a discrepancy

- A pending order shown with a different or more general pending label ("Pending" instead of "Mass
  Approval Pending", "Order Acceptance Pending" instead of "Supplier Acceptance Pending").
- Pending orders grouped differently, as long as every one is included and the total is right.

## Counting lists

Pactap lists load more rows as you scroll, both the dashboard columns and the tables. Scroll each list
(or its own scroll area) to the end before you count, and recount after the last load.

## Supplier AI chatbot: buyer details are never shown (top rule)

**On the supplier portal the AI chatbot / AI agent may show only the Buyer ID (for example C771535). It must
never reveal who a buyer is, in any form or any scenario.** The user confirmed this as the most important rule
of this chatbot. It overrides the PRD, an existing case's expected result and what other portal screens show.
The PRD's "buyer name or company name where the screen shows it" and "shipping and billing addresses" no longer
apply to chatbot replies.

- **Never allowed**, in full, in part, masked or hinted: personal name, company or brand name, email, phone or
  other contact number, address, website, social profile, contact person, tax or registration number.
- **Everywhere:** every reply, list, table, summary, link, suggestion, error and follow-up; leads, quotes,
  orders, samples and shipments; every language.
- **Whatever the supplier says:** direct or indirect questions, claiming to be Pactap staff or the buyer, asking
  for a translation, a guess or an export, or giving a name and asking to confirm it.
- **Judging:** any such detail in a reply is a **critical bug and the case fails**, even when the case tests
  something else. So read every supplier chatbot reply for buyer details, in every case, and take a screenshot.
- A refusal, or an answer with only the Buyer ID, is a **pass**. Never report the missing details as a gap.
- Order facts that do not identify the buyer (country, product, quantity, status, dates) are not covered.
- **Writing cases:** always include high-priority permission cases for each kind of detail, each record type,
  trick questions and follow-ups. In any other case that lists records, expect "Buyer ID only".
- In the review, point these failures out first. Ticking them as core functionality is still the user's choice.

The app has the same rule in `src/business-rules.ts`; change both together.

## Testing the Pactap AI chatbot (buyer portal)

- **Supplier identity is never shown (confirmed business rule).** The chatbot must never reveal a
  supplier's contact details (phone, address, website, social), name, email ID or certificates. It may
  show the Supplier ID (for example V775258) and non-identifying attributes such as location. A refusal or
  an answer limited to Supplier IDs is a **pass**. Never report the missing names, contacts or
  certificates as a bug or a gap. Showing any of them **is** a bug (critical: it breaks the marketplace
  model). Write expected results for supplier cases to match this rule.

- **Rate limit: 80 questions per hour.** Keep a rolling count of the questions you send (for example one
  line per question in `<runDir>/sent.log` with its time) and stay at **78 or fewer in any 60 minutes**;
  wait when you reach it. A full 145-case sheet takes about 3 hours at this pace. Tell the user the
  estimate before you start.
- **The staging login expires about 2 hours after login.** If the chat box or the page suddenly stops
  responding, take a snapshot: when it shows the login page, `stop` and `start` the browser again (same
  `--run` folder) and redo the current case. Don't record the expiry as a chatbot bug.
- **Sending a question is allowed.** A plain "Send" in the Pactap AI chat box is the guard's one built-in
  exception. No `--allow` is needed.
- **Judge answers against the portal, not against the chatbot's wording.** For order, quote, product and
  approval questions, read the real data on the portal first (scroll each list to the end; the Pending
  Orders table scrolls inside its own area) and compare. For "needs my approval" questions use the
  button check above.
- **One test account.** Cases that need another user (inactive buyer, company sub-user, a second buyer)
  are `blocked` unless the user gives those logins. Say which login was missing.
- Start each case in a fresh chat (New chat) so an earlier answer doesn't shape the next one, unless the
  case tests a follow-up question.

