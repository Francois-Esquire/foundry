# Works phase three: the Module library

Status: v1 foundation modules ([`@foundry/agentic-kit`](../../../modules/agentic-kit/README.md), [`@foundry/documents`](../../../modules/documents/README.md), and [`@foundry/sheets`](../../../modules/sheets/README.md)) have landed on `main` over the phase-one Artifacts / Editor binding and AI/Agents Gateway seams; broader library applications and collaborative releases remain future work requiring their own contracts and release plans. Keep every feature small and composable even as the library grows.

- Domain vocabulary: [Works context](CONTEXT.md)
- Harness & editor/Artifact prerequisites: [Phase one](PHASE-ONE.md)
- Collaboration, RBAC & autoscaling prerequisites: [Phase two](PHASE-TWO.md)

## Goal

Release full-featured micro-app Modules built on the harness, Artifacts / Editor binding API, AI/Agents Gateway capabilities, authorization model, and collaboration contracts established in phases one and two. Agentic creation and editing sit alongside direct human manipulation as a first-class workflow in every application.

Core Module source projects live under `modules/` and install through the standard `@foundry/modules` packaging flow. Shared editor plumbing lives in [`modules/agentic-kit`](../../../modules/agentic-kit/README.md) (`@foundry/agentic-kit`). The documents, decks, sheets, and designs people create are `File Artifact`s—strictly distinct from `Module Artifact`s and private Installation `data/`.

## Initial library

| Module family | Status / Direction |
| --- | --- |
| **Shared kit (`@foundry/agentic-kit`)** | **Landed (v1)**: shared Bun program relay, browser gateway client, `foundry.editor-state` dirty channel, artifact draft/conflict helpers, command store, and `AgenticPlane` UI under [`modules/agentic-kit`](../../../modules/agentic-kit/README.md). |
| **Docs/Markdown (`@foundry/documents`)** | **Landed (v1)** under [`modules/documents`](../../../modules/documents/README.md): Markdown (`text/markdown`) editor with block-level agentic inline/sweeping proposals (`works.ai.stream`, `works.agents.run`), companion artifact proposals, conflict banners, and host workflow execution. Richer Obsidian/Notion-style authoring and phase-two collaboration remain future iterations. |
| **Sheets (`@foundry/sheets`)** | **Landed (v1)** under [`modules/sheets`](../../../modules/sheets/README.md): workbook editor (`application/vnd.foundry.workbook+json`) with HyperFormula calculation, digest-fenced saves, formula error auditing, and scoped agentic edit proposals over `@foundry/agentic-kit`. |
| **Docs (richer)** | Planned: evolves document authoring toward a richer Docs-like application; explicitly defines its relationship to Markdown and any richer representation before implementation. |
| **Slides** | Planned: presentation authoring with integrated human and agentic creation and editing. |
| **Drawing / design** | Planned: a Figma-like drawing and design application with agentic creation and editing. |
| **Additional productivity apps** | Planned: further scoped Module releases following the same conventions. |

External products (Google Workspace, Figma, Obsidian, Notion) name product categories and UX references—not parity commitments, external integrations, or required file formats. Decide whether Docs/Markdown and richer Docs evolve as one Module or separate Modules before planning their releases.

## Shared requirements for library Modules

- **Use the core Works API**: Manage `File Artifact`s and invoke host-registered agentic workflows through approved Gateway capabilities; never build a private shared-file store per app.
- **Declare `Editor registration`s**: Register supported MIME types and read/write entry points in `foundry.module.json` so files open through the common Artifact resolver and host-owned `Editor binding`s.
- **Inherit shared collaboration**: Adopt the phase-two collaboration contract so committed updates to shared Artifacts propagate automatically to authorized participants while each Module owns type-appropriate rendering of updates, `Draft`s, and conflicts.
- **Reconcile human and agent edits**: Support concurrent edits from people and multiple participants' agents with preserved `Save origin` attribution; never assume an agent is the sole writer.
- **Respect host authority and credentials**: Keep provider credentials on the authorized host and enforce the same `@foundry/authorization` `Grant`s and `Restriction`s whether work starts from chat or direct UI interaction.
- **Participate in auditing**: Emit correlated activity to the existing **Modules** Dashboard, Calls, Workflow Runs, Execution Runs, and Artifact Saves views.
- **Consume host autoscaling**: Declare resource requirements and optional demand signals for the phase-two host autoscaling controller rather than building per-Module scaling logic.

Shared collaboration relies heavily on remote workspaces, while local-first private use and the free, open-source desktop shell remain intact.

## Foundation required before collaborative releases

- **[Phase one](PHASE-ONE.md)** (landed on `main`) supplies the headless control plane, unified `@foundry/authorization`, live approvals, `DesktopBridge`, portable `@foundry/sandbox`, reactive `System slice`s, auditing, `File Artifact` capabilities, typed explorer/resolver, `Editor binding`s, AI/Agents Gateway capabilities, and local human/agent conflict handling.
- **[Phase two](PHASE-TWO.md)** (planned) supplies secure remote workspaces, users/RBAC, shared Artifact propagation and reconciliation, organization catalogs, Module variants, administrator-reviewed promotion, and bounded resource autoscaling.

Do not build library Modules around an unselected synchronization protocol or claim automatic collaboration before the shared system proves concurrent human/agent edits and reconnects on a shared Markdown `File Artifact`.

## Specialized applications

After the productivity library is established, explore domain-specific Module families as separate planning efforts:

- **Medical software** (including an intuitive EHR built around healthcare data models; confirm FHIR scope, version, and integration boundaries in medical planning).
- **Legal applications**.
- **Finance applications**.
- **Other vertical applications** as clear needs emerge.

These represent future direction—not claims of clinical, legal, financial, or regulatory readiness. None is part of the initial Markdown release.

## Release approach and open decisions

Build on the v1 [`@foundry/documents`](../../../modules/documents/README.md) and [`@foundry/sheets`](../../../modules/sheets/README.md) foundations with bounded feature sets and explicit acceptance criteria for each iteration and each subsequent Module rather than treating "full-featured" as one monolithic milestone.

For each release, specify its Artifact representation, direct and agentic editing flows, persistence, collaboration behavior, and versioning/distribution, and verify local save/reopen, shared propagation, concurrent human/agent edits, Grant revocation, reconnect behavior, and audited execution. Release ordering after Markdown, richer document/sheet/drawing representations, and vertical scope remain decisions for their owning plans.
