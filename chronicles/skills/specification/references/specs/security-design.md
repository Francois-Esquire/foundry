# Security contracts

Use when accepted trust boundaries and control responsibilities need precise behavior
and proof.

- Confirm accepted assets, actors, trust boundaries, and control owners, then identify
  threats, abuse cases, and regulated data obligations.
- Define authentication, authorization, delegation, consent, audit, privacy, and
  isolation semantics where relevant.
- Trace sensitive data and privileged control through architecture and interfaces.
- Establish secure failure behavior, revocation, retention, deletion, and recovery.
- Separate required controls from implementation mechanisms that remain open.

If a required trust boundary, control owner, privileged surface, or sensitive-data
direction is missing, report the conflict rather than resolving it here.

Apply this lens inside each numbered Spec whose contract crosses a trust boundary. Do
not create a security artifact merely because this lens was used.

Complete the specification when every trust crossing has an owner and control, sensitive
lifecycles are explicit, and remaining risks or decisions are visible rather than
hidden in implementation detail.
