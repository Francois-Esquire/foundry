# Works phase two: local-first collaborative workspaces

Status: product stance and architectural direction captured; phase one's local harness has landed on `main`, while finite phase-two features and technical specifications remain to be defined.

- Domain vocabulary: [Works context](CONTEXT.md) and [Context Map](../../../docs/CONTEXT-MAP.md)
- Foundation: [Phase one](PHASE-ONE.md)
- Downstream library: [Phase three](PHASE-THREE.md)

## Product stance

Works remains a free, open-source, local-first desktop shell with an optional set of preexisting Modules available alongside it. The client and its private working data stay local. Remote workspaces add explicitly shared organization resources and collaboration; they do not replace the local client or require private Artifacts and drafts to be uploaded.

Support secure server deployment for remote workspaces in both an on-premises mode and an operator-hosted mode. A hosted offering is a potential monetization path whose service implementation may live outside this repository; do not infer a final licensing or repository split from that possibility.

SQLite on durable storage is the intended data-store direction. Local client stores and remote shared organization stores remain cleanly separated; synchronization, blob storage, backup, and deployment topology will be decided in their owning features.

## Organization catalog and Module variants

An organization curates a catalog of approved Modules that authorized members can discover, download, and run locally.

- **Variants with lineage**: A person can adapt an available Module with an authoring agent to fit personal or team needs, producing a variant. Preserve provenance linking every variant to its upstream Module and base `Version`; copying or customizing an app must not erase lineage.
- **Sharing vs. promotion**: Sharing a variant with collaborators and promoting a candidate `Version` to the organization catalog are separate actions. Promotion requires administrator review.
- **Smart reviews**: Automated review checks support administrator review without implicitly granting publishing authority.

Variant identity, concurrent variant edits, upstream update paths, and promotion mechanics each require finite specifications. Phase two does not yet promise real-time co-editing or automatic merging of Module code.

## Shared File Artifacts and collaboration

Collaboration is a shared Works Artifact/Module capability inherited through the Works API rather than reimplemented per editor. It covers both single-file `File Artifact`s and compound outputs:

- Committed changes to a shared Artifact propagate to authorized connected participants and reconcile against their local state and unsaved `Draft`s.
- People and their agents (including other participants' agents) are concurrent writers. Preserve base revisions, `Save origin` attribution, and recoverable conflicts across offline edits, reconnects, duplicate updates, and revoked access. A remote update must never silently replace unsaved local work.
- **Reconciliation mechanism (open)**: Evaluate Git and type-appropriate alternatives against code, Markdown, structured documents, spreadsheets, and drawing data before selecting one or more protocols. Remote storage or version history alone does not establish a collaboration protocol.

## Users, roles, and secure communication

- **Identity and RBAC**: Introduce users, organization membership, and administrator roles so the workspace knows who may access, share, collaborate on, review, and promote resources. The server enforces authorization (extending the `@foundry/authorization` `Principal`, `Grant`, quorum, and `Restriction` model); client UI state or a Module's request cannot confer authority.
- **Transport and boundary security**: Require authenticated, encrypted connections with explicit authorization scope and revocation semantics. On-premises deployments enforce the same contract rather than relying on network location as trust.
- **User-context `System slice`**: Expose only an authorized, versioned user-context slice to Modules that need it—following the phase-one `System slice` convention—without exposing raw session objects or provider credentials. Sensitive calls resolve credentials at their authorized execution host.

## Auditing and distributed execution

Extend the phase-one **Modules** audit views with trustworthy user, organization, and execution-host attribution:

- Preserve correlation across `Call observation`s, workflow runs, `Execution run`s, and committed `Artifact save`s across local and remote hosts.
- Record sharing, review, and promotion activity so organizations can audit which `Version` was submitted, reviewed, and published, and by whom.
- Define local vs. remote execution placement, durable audit ownership, and disconnected-client visibility explicitly. Remote collaboration does not force all Module execution off the user's machine.

## Bounded Module resource autoscaling

Phase two owns host-controlled resource monitoring, bounded autoscaling, and safe standby as shared runtime infrastructure (consumed by phase-three Modules rather than reimplemented inside them):

- **Bounds and measurement**: Each Module has minimum and maximum CPU/memory settings capped by host capacity. The host measures utilization and memory-pressure signals (memory usage alone is not proof of pressure) and enforces allocations. Modules may emit demand signals such as backlog or latency, but cannot raise their own limits. Distinguish idle, interactive, agent, and build workloads so bursty builds do not inflate permanent allocations.
- **Hysteresis and coordination**: Scale within bounds only after sustained demand, with cooldowns and hysteresis. Coordinate across machine-wide capacity; report constrained demand and keep requests queued when capacity is unavailable.
- **Availability contract & safe standby**: An idle Module whose `Module power` is on stays available, including when other Modules depend on it—never evict or suspend it merely to reclaim capacity. Standby reduces resource use while preserving availability: CPU reductions must still meet latency targets, memory reductions must never OOM-kill an active working set, and unsupported live resizing must be reported honestly rather than silently restarting an available Module. Automatic suspension is accepted only when wake-up buffering, dependency handling, and crash recovery are proven end to end.

## Decisions for the next discussion

Break each item into a small feature with explicit acceptance boundaries before implementation:

- Define the first on-premises deployment and its hosted equivalent, including organization ownership and administrator bootstrap.
- Define local/private vs. shared/remote boundaries, explicit sharing actions, and synchronization/conflict recovery behavior.
- Prove propagation and human/agent reconciliation on a shared Markdown `File Artifact` before requiring phase-three editors to adopt the shared collaboration contract.
- Define Module variant identity, lineage, collaboration scope, and organization catalog selection.
- Define the administrator review/promotion flow and initial smart-review checks, including invalidation when a candidate changes after review.
- Define the smallest role/action matrix, user-context `System slice` fields, and connection invalidation on identity or access revocation.
- Define SQLite ownership, durable storage, backups, and Artifact blob/session transcript retention per deployment mode.
- Define sampling/pressure signals, scaling thresholds, cooldowns, driver live-resize support, and standby feasibility.
- Define how preexisting Modules are distributed without requiring every Module to be preinstalled in every shell.
