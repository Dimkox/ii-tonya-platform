# OpenGrep observation review update — 2026-11-05

Agent security review on PR #148 (branch `codex/scrum-518-pilot-checkout`).
This is not human approval and not a finding-free scanner result. It extends
`2026-11-04-opengrep-observation-review.md`. Unchanged records keep their prior
rationale and evidence pointers.

## Inputs

- Head commit before this review: `cbf83a770d1ca254786f31c516f1bd7835ad4841`.
- Engine: Getzilla 2.3.1, `opengrep` binary SHA256
  `d3195b9d8d5ae93179f6aa5f5daaba6a920a5a09d38c5d5ae5e60924050210c4`.
- Raw scan: return code 1, empty stderr, 128 unique findings (was 126 on main).
- Manifest: `engineering/opengrep-reviewed-observations.json`, 128 entries.

## Why the manifest was stale

PR #148 registers the payments-pilot routes in `apps/api/src/app.ts`. That
shifted the three already-reviewed admin JSON proxy sinks and changed the file
hash, so classify failed with `stale source` before matching findings. The PR
also adds two new Fastify JSON response sinks in `payments-pilot.ts`.

## Reviewed changes

| Path:line                            | Rule suffix     | Category             | Reviewed behavior                                                                                                                                                                                                                                                |
| ------------------------------------ | --------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/src/app.ts:877,899,921`    | `reflected-xss` | `json-or-cli-output` | Same admin JSON proxy sinks as the 2026-11-04 records at 859/881/903 (`reply.send(response.rawPayload)` with copied JSON headers). Line shift only; no new taint path.                                                                                           |
| `apps/api/src/payments-pilot.ts:168` | `reflected-xss` | `json-or-cli-output` | `reply.code(201).send({ paymentId, confirmationUrl, amountRub })`. Fastify serializes a plain object as JSON, not HTML. Fields are provider UUID, provider confirmation URL, and `formatRubMinor` of the capped pilot amount after `assertPaymentsPilotAllowed`. |
| `apps/api/src/payments-pilot.ts:195` | `reflected-xss` | `json-or-cli-output` | `reply.send({ paymentId, status, amountRub })` on the owner-only refresh route. JSON body from the ledger/provider refresh; not an HTML sink.                                                                                                                    |

## Decision and limits

No exploitable HTML reflection was found in these five records. No code change
was required for the sinks themselves; only the reviewed-observation manifest
and this evidence note. Local verification: sha-pinned engine plus `classify()`
returns `128 reviewed observations; raw scanner status=fail; 0 unresolved`.
Any new finding, changed file hash, or changed rule/path/line stays failing
until separately reviewed. No rules, ignores, or inline suppressions changed.

## 2026-11-05 follow-up: merged line shift (waitlist #160)

After #148 merged, the two `payments-pilot.ts` sinks moved by six lines (162 to 168, 189 to 195) and the file digest changed. The code at each line is the same Fastify JSON reply reviewed above. Line numbers and source sha256 were refreshed so classify no longer raises `stale source` on `feat/waitlist-v4-channel`.

## 2026-11-14 hash refresh (`apps/api/src/app.ts`)

Selarti response ingress widened a status union earlier in `apps/api/src/app.ts`.
The three reviewed sinks stayed `reply.send(response.rawPayload)` at lines
877, 899, and 921. Only the file sha256 changed. No rule, ignore, or
suppression changed.

## 2026-12-01 guest release

Registering the optional lead-manager staff plugin added four lines above the
three reviewed admin proxy responses in `apps/api/src/app.ts`. The inventory,
late-payment and admin-action responses now call `reply.send(response.rawPayload)`
at lines 881, 903 and 925. Each forwards the status, headers and payload from
the same inner Fastify handler. The inner JSON response producers in
`routes/admin.ts` and `expert-referral-admin.ts` are unchanged. The review
manifest pins the updated source digest and these three locations.

## 2026-12-02 guest notification worker

Registering the guest notification worker moved three admin JSON proxy
responses in `apps/api/src/app.ts` by nine lines. OpenGrep reported the
inventory response at line 890, the late-payment response at 912 and the
admin-action response at 934. Each still forwards the status, headers
and raw JSON response from the same internal Fastify handler. The three
response paths and their producers are unchanged. The full scan reported
128 observations and these were the only locations that moved.

## 2026-12-02 payout destination registration

The payout destination plugin moved the same three admin responses to lines
894, 916 and 938 of `apps/api/src/app.ts`. All three still forward the JSON
payload and headers from the existing admin handlers. The four added lines
import and register the destination plugin and declare its dependency.
The inventory records the observed locations and the digest of this file.

The scan also reported the staff command's regular expression and the
destination service method. The former now uses `String.match` with the
same anchored command pattern. The route calls `cards.handleRequest` with
the submitted launch data, ticket and body. Its database operations
use parameterized Drizzle SQL. Neither observation adds a reviewed entry.

## Focus Group release review, 2026-12-04

On PR #186, the pinned scanner located the two existing pilot responses at
lines 179 and 206. The authenticated checkout returns a Fastify JSON object
containing the payment ID, confirmation URL and formatted amount. The second
route resolves the authenticated owner before returning the payment ID,
status and amount as JSON. Both sites retain their previous classification.

In `scripts/assert-ci-db-results.mjs`, lines 84 and 90 still write the
successful test count and documented skip details to CLI stdout. Changes to
the database-test inventory changed the source fingerprint. The review
inventory keeps both original CLI dispositions and the two pilot dispositions.

The scan also reported six staff command parsers as command execution. Those
handlers parse text using fixed regular expressions, including a fixed UUID
pattern. They now use the same non-global expressions through `String.match`
as the other commands in the route. The capture groups, manager checks and
service calls are preserved.
