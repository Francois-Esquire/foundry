---
status: accepted
---

# Consumers read resolved snapshots per account; provider authors get the building blocks

A snapshot describes one named account, and everything a consumer asks of
it is already answered on it: `claude.weekly.usedPercent`,
`claude.weekly.headroom`, `claude.hourly.resetsIn`, `claude.weekly.exhausted`.
A query for one name returns that account's snapshot; a query with nothing
named returns one per account. The building blocks that turn a provider's
report into limits live in a separate entry, `@foundry/usage/provider`,
which only provider authors import. We chose this because a snapshot is
the answer for one moment, so everything that follows from it can be worked
out when it is built, and a consumer should read an answer, not assemble
one.

## Considered options

- **The first cut (replaced).** A single snapshot held every account, found
  with `snapshot.of(account)` and `account.window("weekly-window")`, and a
  consumer computed what followed with exported functions: `headroom`,
  `resetsIn`, `exhausted`. That made every consumer import helpers and do
  work the package could already have done, and mixed the provider author's
  tools into the consumer's API.
- **A snapshot class with getters.** Rejected: a getter recomputes against
  the clock at read time, so `resetsIn` would drift from the moment the
  snapshot describes, and getters are lost when a snapshot crosses MCP or
  is logged as JSON. Resolved fields stay true to their moment and stay
  plain data.

## Consequences

- Window ids such as `weekly-window` became spans: `hourly`, `weekly`,
  `monthly`, `custom`. Claude's five-hour window is the hourly one; its
  duration says five hours.
- Accounts are named. Default accounts are named after their provider,
  `anthropic` and `openai`, and `usage.initialize()` adds them.
- What a caller adds is an **account**: a name, its provider, and the
  credential that reaches it. Who the provider says it is, the account's
  **identity**, is read into each snapshot. Two accounts with the same
  identity get a snapshot each.
- `resetsIn` is measured from the snapshot's own `at`, not from whenever it
  is read.
- The snapshot lists every limit in `limits`, per-model and custom windows
  included. `hourly`, `weekly`, `monthly`, `spendCap`, `balance` and
  `credits` point into it: each span's is its account-wide window, and each
  kind's is its limit.
- A limits read that fails sets `failed`, and a history read that fails
  sets `consumptionFailed`. `unsupported` is not an error: it says what the
  credential is.
- With no `since`, consumption starts where the account's weekly window
  started, else 7 days before `at`. The history is then read after the
  limits; with `since`, both are read at once.
- `usage.initialize()` returns the default accounts now added, not their
  names, so a caller can read each one's provider and credential.

> **Update (credential encapsulation):** Credentials are no longer exposed on
> `Account` (`Account.credential` was removed); routing credentials stay
> encapsulated inside the account adapter, and `usage.initialize()` returns the
> added `Account` handles (`name`, `provider`, `limits()`, `history()`). See
> [`CONTEXT.md`](../../CONTEXT.md).
