# Operational contracts

Use when an accepted operational surface needs precise behavior, controls, or proof.

- Preserve accepted deployment and runtime topology, ownership, and dependencies while
  defining configuration behavior precisely.
- Specify observability signals, health, auditability, capacity, and operational
  control surfaces.
- Model degradation, restart, retry, failover, disaster recovery, support, and manual
  intervention.
- State service, maintenance, compatibility, or physical-production obligations.
- Distinguish design requirements from later rollout steps and runbooks.

If operation requires a new topology, owner, dependency, or control surface, report the
conflict rather than resolving it here.

Apply this lens inside the numbered Spec that owns the operational contract. Do not
create an operations artifact merely because this lens was used.

Complete the specification when the solution can be operated, diagnosed, recovered, and
changed without inventing cross-boundary behavior after architecture.
