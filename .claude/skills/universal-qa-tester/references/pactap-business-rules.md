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
  approve. If it matters, check the order's detail page.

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
