# Technical spikes

Use a technical spike to test feasibility, behavior, performance, compatibility, or an
integration assumption before fixing architecture or contracts.

Isolate the spike from production code when practical. Use the smallest realistic path
through the uncertain seam. Fake unrelated systems, but do not fake the behavior being
tested.

State the environment, dependency versions, inputs, and constraints that affect the
result. Exercise success and the failures relevant to the hypothesis. Prefer an
observable result over a large scaffold.

A successful spike proves only what ran under its recorded conditions. It does not make
its framework, JSON shape, module boundary, retry policy, or workaround authoritative.
A failed spike may disprove one construction without disproving the underlying outcome.

Keep only the code needed to reproduce or inspect the result. Do not add production
hardening, generalized abstractions, migration plans, or unrelated tests.
