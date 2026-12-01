# Capability, privacy and cost router

> **Status, 2026-11-23, main 16d2175:** a proposal; the router still offers no network route, but generation can reach the network through the Kaggle route, which the router does not govern. Kept as written for history. Current state: [current-state index](CURRENT_STATE_INDEX.md).

Final proposal: [master plan](IMPLEMENTATION_PLAN.md) and [operational contracts](OPERATIONAL_CONTRACTS.md) own current scope and exact protocols. Earlier evidence remains bounded; no final implementation or founder approval is implied.

Apply hard filters first: actual operation/conditioning support, rights/entitlement, user credentials, asset/region egress consent, output limits, hardware/readiness, quota and remaining budget. Rank eligible routes by measured quality, estimated total cost and latency; never trade away a required capability for price/popularity.

Return eligible/rejected routes with reason codes, evidence freshness, selected adapter and quote. Quality scores bind fixtures, model/version/hardware and human rubrics. Missing scores remain unknown; marketing claims do not become quality rankings. Offline mode permits no cloud route.

Quote v1: currency, integer minor units or decimal-string formula, duration/resolution, output/input/reference charges, minimums, retries, expiry and official price source/date. Include documented storage/upload fees; expose unknown taxes/FX. A reliable upper bound is required for a hard spending promise. Seedance's per-million-token pricing cannot be converted to per-second cost without model token rules.

Atomically reserve the authorized worst-case amount before submission. Settle actual receipts, release reservations only after reconciled outcomes, preserve ambiguous reservations across restart, enforce user/project/day caps, parallelism and retry budgets. A local ceiling cannot undo charges already accepted externally. Never use binary floating point as money authority.

Fallback uses only preapproved providers/regions/assets plus a fresh quote within remaining budget. No silent local-to-cloud switch, hidden reference upload or automatic retry of ambiguous paid submission. Resale/white-label rights and discounts are unknown without an actual agreement. Commercial credits wrap this same receipt/quota contract later and do not fund MVP by default.

## Write-ahead submission protocol (independent review H7)

1. Persist the attempt as `submitting` with a client reference, frozen quote, reservation and request digest **before** any network send.
2. Send with the provider's documented idempotency key if one exists. Otherwise mark the adapter `nonIdempotentSubmit`.
3. On response, persist the external task ID and set the attempt to `submitted`.
4. A crash, timeout or transport error between steps 1 and 3 sets `reconciliationRequired`. Only a provider lookup by client reference (where supported) or an explicit user decision can clear it, and a fresh paid attempt never starts automatically.
5. A poll timeout never fails a paid job locally. It moves the attempt to `reconciliationRequired`, because the remote job may still be running and billing (as a donor source's `pollForResult` pattern shows).

Spending caps are labeled **hard** only when the quote formula has a documented upper bound and the reservation covers it at the concurrency limit. Otherwise the cap is **soft** and requires explicit acknowledgment. Money uses integer micro-units. Price tables carry their source URL, fetch time and expiry, and a stale table disables the route until it is refreshed. Aggregators (fal.ai, Replicate, MuAPI) are separate routes with their own terms, retention and pricing; they are never a silent substitute for a direct provider.

## Final reservation scope

Intent/reservation/reconciliation uses the same workspace DB, with shared workspace/user/project/day caps checked atomically across processes. Timeout/cancel does not establish stopped billing; ambiguous reservations remain held. A non-idempotent route never automatically retries an ambiguous submit. The offline MVP has no network-eligible route. Quotes/entitlement/runtime quality are qualified per exact operation, not provider name.

## What `yamakan.router.explain` does today (MPR-305)

The command answers, for one operation (and, if asked, an output size, input roles and controls), which routes this service could use and in what order, with a plain reason for every route it leaves out. It is a pure function of the request and the capability report (`yamakan.engines.capabilities`, MPR-202): it starts nothing, reads no store, sends nothing and spends nothing, and the same request against the same report gives the same bytes. Its answer is `yamakan.router-explain/v2`.

Filters, in this order, each giving one rejection per cell of the operation:

1. The operation: if no cell has it, one rejection for every route, `OPERATION_UNSUPPORTED`.
2. A cell the report calls unsupported: its first reason (for example `OFFER_RETIRED`, `RIGHTS_UNQUALIFIED`, `OPERATION_NOT_OFFERED`).
3. A route this service was not set up for: the route's reason (`ROUTE_NOT_CONFIGURED`, or `ENGINE_DISABLED` for the local route of a build without engines).
4. A cell the report calls unverified: `NOT_QUALIFIED`.
5. A request that does not fit the cell's limits: `CONTROL_UNSUPPORTED`, `INPUT_UNSUPPORTED` or `OUTPUT_UNSUPPORTED`, by the same comparisons an engine's refusal makes (`constraintMismatch` in `core/engines/contract-v2.ts`). The `output` is what an engine would be asked for: at most its size, within its length, at its rate. Two things it does not decide: the generation service may move a request onto a recipe's own rate and length when it is within one project frame, and a Kaggle recipe makes only its own size; so `fitChecked` says the output was compared, not that a run will take it as asked.

While `ROUTER_PROVIDERS_ENABLED` is false the answer also carries `PROVIDERS_DISABLED` for every route: paid and hosted provider routes are off, and a route that is not one of this service's own (`kaggle`, `comfyui`, `local`) is rejected with it.

The survivors are ordered by where they run (`local` before `remote`, from a fixed table: Kaggle is remote, ComfyUI and the local engine are local), then by measured seconds to make one (lower first, none last), then by route and recipe. The order is returned as `order`. Quality and price are not in it: no route has a measured quality score or a price yet. The catalog records when and how often an offer was measured, not how long it took, so `expectedSeconds` is null for every route today.

What it does not check: `region` and `remainingBudgetMinor` are accepted and listed in `notApplied`; Kaggle's quota, an account's entitlement and whether a run will succeed are not known to it (MPR-203 preflight and MPR-505 budgets own those). An eligible route is one this service could use, not a promise that a run will work. Each entry names its catalog model (`catalogId`), since two models' cells on one route can share an empty recipe; the report holds no licence, so `model.licence` is null and generation options and the licence gate say it. At most 256 routes are listed; past that `truncated` is true and rejections are dropped first.
