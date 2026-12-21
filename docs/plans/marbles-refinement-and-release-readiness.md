# Marbles — Product Refinement & Release Readiness Plan & Integration Report

**Status:** Complete — Ready for Review / PRs (Nothing Pushed or Published)
**Baseline Commit:** `18029817e` (`origin/main`, `@foundry.sh/marbles@0.0.9`)
**Integrated Branch / Worktree:** `marbles-refinement-integration` (`.worktrees/marbles-refinement-integration`, built on `a0cc8d8f0` + this planning record)
**Orchestrator:** Gemini Neon (High)
**Track Implementers:** Claude Opus 5.5 (`claudeAgent` / `claude-opus-5-5`, effort: `high`)
**Adversarial Reviewers:** Sol 6.1 (`codex` / `gpt-6.1-sol`, `reasoningEffort: high`) + Gemini Neon (`antigravity` / `gemini-4-neon`, `thought_level: high`) using `$thermo-nuclear-code-quality-review`

---

## 1. Phase 0 — Baseline Reconnaissance Assessment

- Fast-forwarded local `main` to `origin/main` (`18029817e`, `@foundry.sh/marbles@0.0.9`), which already included `#342` (tightened Marbles page + `<ReleaseRun>`), `#343` (simplified authoring API), `#345`/`#347` (12-note ranch Field Notes handbook), and `#346` (`marbles@0.0.9`).
- Open PR `#344` (`marbles-run-retry`) touches `packages/queue` and run-retry internals, so all tracks avoided `packages/queue` and preserved public API compatibility.
- Identified concrete baseline gaps across all five surfaces:
  1. **TUI**: 20 flat pages in `PAGE_ORDER`; empty Command K dumped all 20 pages with no active runs or attention ranking; `Diagnostics` exposed only logs without routes to Infrastructure/Agent coverage.
  2. **Website & Field Notes**: `#dashboard` only had a 4-item static `<dl>` (no TUI demo), and all 12 Field Notes focused exclusively on the ranch / software-factory story.
  3. **Docs**: No top-level Primitives mental-model map; Solutions/Use Cases uneven in depth and missing several archetypes; cross-doc API inaccuracies (`host` session `profile`, `modelId`, `docs-drift` monitor return).
  4. **Wizard**: Deterministic `apps/marbles/src/setup/` and flat 4-tab `SetupHubView` existed, but no guided zero-provider first-run Wizard or contextual error/failure assistant.
  5. **npm Distribution**: `@foundry.sh/marbles` shipped zero skills, `llms.txt`, `API.md`, or offline references; `skills.ts` relied on floating network `npx skills add`.

---

## 2. Workstream Delivery Summary

| Track | Workstream | Branch / Worktree | Final Track Commit | Adversarial Reviews | Key Outcomes |
|---|---|---|---|---|---|
| **A** | TUI: Operator Experience | `marbles-tui-refinement` (`.worktrees/marbles-tui-refinement`) | `01df1b446` | Round 1 (Sol 6.1 + Gemini Neon) → fixed; Phase 3 integrated review → fixed | 5 primary destinations (`Dashboard`, `Runs`, `Library`, `Usage`, `Diagnostics`) with clickable header tabs at 110+ cols; unified triage (`attention.ts`) across Runs, In progress, summary (`need you / failed / running / queued`), and Command K; calm viewport-budgeted Command K; Diagnostics → Infrastructure → Agent coverage `Tab` loop; canonical `signal()` paused `◆` mark; workspace-qualified `WizardOpener` seam. |
| **B** | Website & Field Notes | `marbles-website-field-notes` (`.worktrees/marbles-website-field-notes`) | `408910ae1` | Round 1 (Sol 6.1 + Gemini Neon) → fixed + Phase 2 synced | Broadened Marbles positioning ("One set of parts, many kinds of work" linking all 7 Solutions + `/marbles/primitives`); lightweight Astro simulated TUI walkthrough (no React/xterm bloat, accessible highlight styling, numbered step pills, drift-checked line ranges via shared `source-range.ts`, typed single-source `scenario.ts` synced to Track A); audited all 12 Field Notes (5 accuracy fixes) + added 2 non-ranch Field Notes (`13 One variable.`, `14 Same cases.`) under `Elsewhere` ("Other work"). |
| **C** | Docs, Primitives & Solutions | `marbles-docs-primitives-solutions` (`.worktrees/marbles-docs-primitives-solutions`) | `ae0932568` | Round 1 (Sol 6.1 + Gemini Neon) → fixed; Phase 3 doc alignment → fixed | Top-level `/marbles/primitives` mapping 22 primitives across 7 families; preserved all existing slugs; 7 complete Solutions (`software-factory`, `component-factory`, `evaluations/pipeline`, `skill-evolution`, `codebase-stewardship`, `research-pipeline`, `knowledge-maintenance`) with real virtual sibling-module TypeScript typechecking (`examples.test.ts`); fixed cross-doc inaccuracies (`security.md`, `troubleshooting.md`, `agent-sessions.md`, `api.md`, `contributing.md`, `dashboard/*`, `reference/cli.md`). |
| **D** | The Marbles Wizard | `marbles-wizard` (`.worktrees/marbles-wizard`) | `2cbc8e695` | Round 1 (Sol 6.1 + Gemini Neon) → fixed; Phase 3 integrated review → fixed | Pure deterministic `apps/marbles/src/wizard/` (zero Node imports in `diagnose.ts`); zero-provider portable `readdir` `inventory` starter + first-run handoff focusing the run; `OnboardingWizardView` (configured users untouched via `needsAutoSetup`); dismissible `WizardOverlay` wired into Command K, Help (`Shift+W`), failed/blocked runs, and daemon `failed` workspaces; enforced `readOnly: true` assistant with `<observed-data>`/`<marbles-docs>` fencing and `cancelRun`; canonical `redactHarnessDetail` + recursive `sanitizeValue`; frozen single-use approvals + exact provider ID filtering; modifier-key guard (`Ctrl+Y`/`Ctrl+K`) and strict foreign-workspace isolation (`ownedElsewhere`). |
| **E** | Agent-Native npm Distribution | `marbles-npm-distribution` (`.worktrees/marbles-npm-distribution`) | `0c09f1a09` | Round 1 (Sol 6.1 + Gemini Neon) → fixed; Phase 3 integrated review → fixed | Bundled version-stamped `llms.txt`, `skills/marbles/SKILL.md`, and 13 offline references (`API.md`, `primitives.md`, `configuration.md`, `operations.md`, `troubleshooting.md`, `patterns.md`, and all 7 `recipes/*`) via single-source-of-truth `scripts/knowledge/*` (with `<include>` expansion, multi-page section anchors, TS AST import validation, export-index coverage); offline `marbles docs [topic]` and `marbles skill [show\|path\|install]`; atomic staged offline skill install with symlink containment & rollback (no silent network `npx`, no npm lifecycle scripts); single-pass `~/knowledge` reader shared with Wizard; `test/package-knowledge.test.ts` release gates. |

---

## 3. Cross-Track Integration Seams Wired (`marbles-refinement-integration`)

All five track branches merged with **zero merge conflicts** (`88e61f4fc`, `eb192d65d`), followed by 9 focused integration & Phase 3 hardening commits through `a0cc8d8f0`:
1. **TUI ↔ Wizard (`guided-dashboard.tsx`, `wizard-host.ts`, `setup-host.ts`, `state/wizard.ts`)**: `WizardOverlay` layered over `DashboardView` with keyboard pause isolation (`paused` flag), selected `stepId` forwarded into `runContext`, live setup refresh on opening and provider mutations, strict foreign-workspace isolation via `ownedElsewhere(run)`, first-run `terminal.showRun(runId)` focus handoff, and `interactive.ts` kept compact at 568 lines.
2. **Wizard ↔ Distribution (`wizard/bundled-knowledge.ts`, `knowledge/index.ts`)**: Wizard reads bundled docs through canonical `~/knowledge` in a single `llms.txt` pass (`readDocs`), retrying on transient failure and falling back only on `MissingKnowledgeError`.
3. **Docs ↔ Distribution (`scripts/knowledge/manifest.ts`, `skills/marbles/`)**: Bundled `primitives.md` and all 7 recipe files derive directly from Track C's canonical docs; `dashboard/*`, `reference/cli.md`, `README.md`, and `AGENTS.md` align on 5 destinations, Activity vs Feed, `marbles docs`/`skill`, and Wizard.
4. **Website ↔ TUI & Docs (`apps/website/`)**: `scenario.ts`, `marbles.astro`, and Field Notes verified against merged TUI source and docs tree with zero broken links.

---

## 4. Phase 4 — Validation & Release Readiness Results

### Automated Checks (on `marbles-refinement-integration` @ `a0cc8d8f0`)
| Gate | Result |
|---|---|
| `bun run validate` (Ultracite/Biome across 2,856 files, Sherif `lint:deps`, Turbo `typecheck` 45/45 tasks, Knip `dead-code`, `test:boundaries` 69/69, `plugins:check`) | **PASS** |
| `apps/marbles` `build` & `knowledge:check` | **PASS** |
| `apps/marbles` unit suite (`test`) | **PASS** (250 files, 2,662 passed, 3 skipped) |
| `apps/marbles` stories (`test:stories`) | **PASS** (8/8) |
| `apps/marbles` tarball verification (`test:package`) | **PASS** (2 files, 4/4 — including `package-knowledge.test.ts` offline tarball test & packed workflow run) |
| Offline CLI smoke check (`marbles docs`, `marbles skill`) | **PASS** (all 13 version-stamped `0.0.9` topics & offline install instructions) |
| `apps/documentation` `test` (incl. `examples.test.ts` virtual sibling typecheck), `typecheck`, `docs:build` (5/5), `docs:check` | **PASS** (74/74 tests, zero broken links) |
| `apps/website` `astro check` & `build` | **PASS** (0 errors, 0 warnings, 0 hints) |

### End-to-End Journeys Verified
1. **Human adoption**: Website explains composable Marbles + simulated 6-beat TUI walkthrough + `/marbles/primitives` & 7 Solutions; first-run onboarding Wizard works with zero providers via `readdir` `inventory` starter and focuses the run on the dashboard (`cli-terminal.test.ts`, `wizard.test.ts`, `dashboard-wizard.test.tsx`).
2. **Agent adoption**: Installed tarball ships version-matched `llms.txt`, `skills/marbles/SKILL.md`, and 13 references; `marbles docs` and `marbles skill install` operate 100% offline with atomic rollback (`package-knowledge.test.ts`, `knowledge.test.ts`).
3. **Daily operation**: 5 primary destinations + clickable 110+ col header tabs, attention-first Runs triage & Command K (including heights 5/8/12), context-preserving intervention & return (`control-room-triage.test.ts`, `control-room-attention.test.tsx`).
4. **Failure & recovery**: Failed/blocked runs and daemon `failed` workspaces open contextual Wizard with Observed vs Inferred separation, secret redaction, modifier-key protection, single-use frozen approvals, and enforced `readOnly: true` agent assistance (`wizard-governance.test.ts`, `dashboard-wizard.test.tsx`, `background-runs.test.ts`).
5. **Advanced composition**: 7 complete multi-primitive Solutions typechecked together with real sibling resolution in `apps/documentation/test/marbles/examples.test.ts` and synced into bundled `skills/marbles/references/recipes/`.

---

## 5. Preserved Capabilities, Tradeoffs & Remaining Risks

- **Preserved**: All 20 Control Room specialized views, existing shortcuts (`Shift+D/C/F/U/L/S`, `3`, `m`, `u`, `d`, `w`, `/`, `Ctrl+K`, `s/p/i/k`), `needsAutoSetup` non-intrusion for configured users, `SetupHubView` & manual setup paths, public `@foundry.sh/marbles` API compatibility, existing 12-note Field Notes handbook, and Foundry visual identity.
- **Explicit safety tradeoff**: When a Wizard proposal disappears after approval, cursor falls back to row 0 visually but requires an explicit cursor movement before `y`/`Enter` activates row 0, preventing accidental approval of a sliding proposal.
- **Remaining non-blocking items**:
  1. **Website merge order**: `apps/website` deploys on push and links `/marbles/primitives`, all 7 Solutions, and the refined 5-destination TUI — merge `marbles-refinement-integration` (or merge Tracks A & C before Track B) rather than pushing Track B alone ahead of A/C.
  2. **Manual Setup from Dashboard Wizard**: Entering Setup Hub from the Dashboard Wizard unmounts Dashboard state (`Esc` returns to Dashboard home rather than previous scroll/selection).
  3. **Live provider execution of new docs/Field Notes workflows**: All Solution and Field Notes `.ts`/`.txt` modules are typechecked against `@foundry.sh/marbles`, not executed against live external providers/Playwright.
  4. **Pre-existing Software Factory asset delta**: Shared modules in `packages/assets/examples/marbles/` remain documented against the Field Notes ranch differences (out of scope for these tracks).
  5. **Optional website mention**: `marbles.astro` covers the 5 destinations, Command K, Primitives, and 7 Solutions; adding an explicit callout for the Marbles Wizard (`Shift+W`) and `marbles docs`/`skill` is an easy optional follow-up.
