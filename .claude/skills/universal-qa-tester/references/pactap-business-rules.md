# Pactap business rules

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
