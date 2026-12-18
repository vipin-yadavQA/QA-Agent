# Pass-rate benchmarks by module type

Every report compares the run's pass percentage with two figures:

1. **The team pass mark: 95%.** This decides the PASSED or FAILED stamp and release readiness.
2. **A typical industry benchmark for the module type.** This is shown for comparison only. It does not
   change the stamp or readiness.

**Core business functions come first.** If any case marked `core` fails, the stamp is FAILED even when the
percentage meets both the team mark and the benchmark: a percentage never makes up for a basic business
question the module gets wrong.

Pass percentage = passed ÷ (passed + failed). Blocked cases and cases marked "not a bug" count as neither.

## Benchmarks

| Key | Module type | Benchmark | Why | Matched when the module or feature name contains |
|---|---|---|---|---|
| `security` | Security, login and permissions | 100% | One failure can expose data or accounts | security, auth, login, sign in, permission, role, access control, password, OTP |
| `payments` | Payments, pricing and billing | 98% | Money and legal records | payment, checkout, invoice, billing, wallet, refund, pricing, price, tax |
| `ai` | AI chatbot and assistant features | 90% | Answers are non-deterministic, so some variation is accepted | AI, chatbot, assistant, LLM, copilot, GenAI, recommend |
| `transactional` | Core business flows (orders, quotes, approvals) | 95% | The main revenue path for users | order, approval, quote, RFQ, shipment, cart, onboarding, registration, catalog, product, supplier, buyer, admin |
| `ui` | UI, content and reporting | 90% | Cosmetic issues rarely block a release | UI, layout, design, dashboard, report, content, accessibility, look |
| `general` | General functional module (default) | 95% | The common default exit target | anything else |

The first row that matches wins, in the order above. A "Pactap AI Buyer Chatbot" therefore counts as `ai`,
not `transactional`.

**If the name gives the wrong type**, set it in results.json: `"exitCriteria": {"category": "payments"}`.
The team pass mark can be changed the same way, but only when the user asks:
`"exitCriteria": {"minPassPercent": 90}`.

## Be honest about what these are

No body publishes one official pass percentage. ISTQB and IEEE 829 (ISO/IEC/IEEE 29119) say exit criteria
must be defined, and leave the number to each team. The figures above are targets commonly used in
practice for each kind of module. The report says so in a note under the comparison, and you must say so
too if the user asks where they come from. Never present them as a formal standard.

## In chat

With the final report, give three things: the pass percentage, the team pass mark result (PASSED or
FAILED), and the industry benchmark with its module type and whether the run meets it. Example: "93.4%
(57/61). FAILED against the 95% team mark. Meets the 90% AI-chatbot benchmark (+3.4 points)."
