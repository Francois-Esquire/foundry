# Live experience

Use these tests only for a running, rendered, installed, or otherwise directly
observable product. A design document cannot substitute for field evidence.

## Establish the field

Record the build, environment, account or role, data state, viewport or device,
accessibility setup, and entry route. Verify that the harness itself works before
classifying application behavior. Environment failures remain evidence boundaries.

## Flow study

For a bounded journey or reported behavior:

1. State the user goal and expected path.
2. Capture the starting state.
3. Exercise every interaction in the bounded flow, including a relevant failure or
   recovery path.
4. Record actual transitions, friction, dead ends, and system feedback.
5. Give every finding reproduction steps, expected and actual behavior, consequence,
   and evidence pointers.

## Broad experience audit

Map the application's regions before walking deeply. Build a coverage ledger of
interactive elements and mark each exercised, unreachable, blocked, or pending. Use
the ledger as the frontier so a partial audit cannot masquerade as whole-product
coverage.

Deepen regions based on risk, state richness, and findings. Capture screenshots,
logs, accessibility output, or recordings appropriate to the claim. Keep observations
connected to their evidence.

## Repeat study

Use the prior map, ledger, and findings as the baseline. Reproduce every earlier
finding, classify its disposition, inspect the changed journey around it, and record
structural or behavioral changes separately from newly discovered defects.

Never fix or redesign the product during the field audit. The observed experience is
the evidence; correction belongs to the work that owns it.
