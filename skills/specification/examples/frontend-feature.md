# Example — a frontend feature or page

_This is a worked design shape, not a scaffold. Adapt it to the workspace's framework, routing,
styling, story, and testing conventions._

## 1. Domain and when to load

Load this when the work is a frontend **feature, view, or page** that composes several components,
receives application data, represents meaningful states, and needs an independent proof surface.

The worked example is a review queue: someone selects a submitted item, inspects its details, and
accepts or returns it. The specific domain is disposable; the reusable shape is the separation among
page integration, live data, render composition, state examples, and behavioral proof.

**Out of scope:**

- A reusable leaf in a design system—use the
  [UI component example](ui-component-design-system.md).
- A static page with no application state or integration seam.
- Framework selection, visual styling, implementation Tasks, or a mandated file tree.

## 2. Principles embedded

- **Start from the user's job.** “Create a `ReviewQueuePage`” is only a proposed component name. The
  design begins with locating work, understanding it, and acting without losing place.
- **Composition owns the experience.** Data queries, route loaders, and transport payloads do not
  determine component boundaries.
- **Page, container, and presenter have different responsibilities.** The page integrates with the
  host; the container adapts live application state; the presenter renders the domain contract.
- **State is part of the surface.** Loading, empty, ready, partial, failure, denied, and recovery are
  designed rather than left as implementation cleanup.
- **Fixtures are the base proof surface.** The render side can be exercised without routing, network,
  storage, authentication services, or the application runtime.
- **Stories and tests answer different questions.** Examples make states inspectable; behavioral
  checks prove interaction, semantics, accessibility, and transitions.
- **Workspace conventions govern mechanics.** React, Suspense, Storybook, Testing Library, file
  naming, refs, styling, analytics, and SEO are selected only when the workspace or requirements
  earn them.

## 3. Designed surfaces

### Experience anatomy

```text
ReviewQueuePage                 host integration
└── ReviewQueueContainer        live data and command adaptation
    └── ReviewQueueView         transport-free composition
        ├── QueueRegion         selectable work
        ├── DetailRegion        selected item and evidence
        ├── ActionRegion        accept / return intents
        └── StateSurface        loading / empty / failure / denied
```

The joints are responsibility changes, not arbitrary folders:

- **Page** owns route parameters, layout placement, page metadata, permission entry, and any
  framework-specific loading or error boundary.
- **Container** translates query or transport representations into domain-shaped view data and maps
  emitted intents back to application commands.
- **View** owns composition, selection presentation, focus movement, responsive structure, and the
  complete visible state grammar.
- **Regions** earn separate seams only when they vary, repeat, or require independent control.

### Presenter contract

```ts
type ReviewQueueState =
  | { kind: "loading" }
  | { kind: "empty" }
  | { kind: "denied"; reason: string }
  | { kind: "failed"; message: string; canRetry: boolean }
  | {
      kind: "ready";
      items: ReviewSummary[];
      selected: ReviewDetail | null;
      pendingAction: ReviewAction | null;
    };

interface ReviewQueueViewProps {
  state: ReviewQueueState;
  onSelect(id: ReviewId): void;
  onAccept(id: ReviewId): void;
  onReturn(id: ReviewId, reason: ReturnReason): void;
  onRetry(): void;
}
```

The union makes visible states deliberate and prevents loose combinations such as `loading + data +
error`. Callbacks emit domain intent. They do not expose router methods, mutation clients, query
keys, analytics calls, or storage payloads.

### Clean usage

```tsx
<ReviewQueueView
  state={readyQueue}
  onSelect={selectReview}
  onAccept={acceptReview}
  onReturn={returnReview}
  onRetry={retryQueue}
/>
```

The same call renders from a literal fixture in isolation and from adapted live data in the
application. That fixture/live pair earns the render/data seam.

## 4. Worked shape

### State example matrix

Use Storybook when it is already the workspace's component laboratory; otherwise use the equivalent
fixture or preview harness. The design cares about inspectable states, not the product name.

| Example             | What it exposes                                                    |
| ------------------- | ------------------------------------------------------------------ |
| Loading             | Stable layout, announced progress, no premature empty state        |
| Empty               | Completed load with no available work and a meaningful next action |
| Ready               | Normal selection, detail, and action composition                   |
| Long content        | Wrapping, truncation, scrolling, and responsive pressure           |
| Partial evidence    | Missing optional media or metadata without collapsing the item     |
| Action pending      | Disabled or guarded repeated actions and visible progress          |
| Recoverable failure | Preserved context plus retry behavior                              |
| Permission denied   | Clear boundary without leaking protected content                   |

Controls or args should manipulate domain-level inputs such as selection and state. Do not reproduce
the transport client's option surface as story controls.

### Behavioral proof matrix

| Altitude          | Prove                                                                                    |
| ----------------- | ---------------------------------------------------------------------------------------- |
| Leaf component    | Semantic role, keyboard behavior, focus, visible states, and accessibility               |
| Composite region  | Coordination among children, controlled state, intent emission, and degenerate inputs    |
| Feature presenter | State grammar, selection flow, action availability, recovery, and fixture-only rendering |
| Page integration  | Routing, permissions, live-data mapping, host error behavior, and navigation outcomes    |

Use semantic observations—roles, names, visible state, emitted intent, and navigation outcome—rather
than private component state or implementation selectors. Automated accessibility checks are useful
but do not replace keyboard, focus-order, announcement, contrast, and responsive inspection.

### Illustrative workspace placement

Placement follows the architecture and existing repository conventions. Colocation is one option,
not the default. A workspace may keep source together while placing stories, fixtures, visual cases,
unit tests, integration tests, or end-to-end tests in dedicated trees owned by their respective
harnesses. Preserve those separations when they make discovery, tooling, or ownership clearer.

When the workspace colocates a feature bundle, this is one possible map:

```text
ReviewQueue/
├── ReviewQueuePage.tsx
├── ReviewQueueContainer.tsx
├── ReviewQueueView.tsx
├── ReviewQueueView.stories.tsx
├── ReviewQueueView.test.tsx
├── components/
└── index.ts
```

An equally valid workspace may keep `ReviewQueuePage.tsx` and its components under a route or feature
source tree, stories under `stories/` or a component laboratory, unit and integration checks under
`tests/`, and browser journeys under an end-to-end suite. These files do not need to be siblings to
prove the same design.

The example therefore prescribes **responsibility and traceability, not proximity**. Keep an existing
colocated, route-based, package-based, test-tree, story-tree, or framework-generated convention when
it preserves ownership and testability. Add companion style, hook, story, fixture, or test files only
when the workspace actually uses them.

## 5. Framework decisions remain conditional

The source patterns that informed this example mention common React tooling. Each is a design choice
only under a real pressure:

| Candidate convention           | Use when                                                                            | Do not assume                                   |
| ------------------------------ | ----------------------------------------------------------------------------------- | ----------------------------------------------- |
| `forwardRef` or ref forwarding | A real focus, measurement, positioning, or host-integration consumer needs the node | Every DOM wrapper needs a ref                   |
| Suspense or route loaders      | The chosen framework and data lifecycle use them coherently                         | Every page fetches through Suspense             |
| Error boundaries               | The runtime provides a meaningful recovery boundary at that placement               | Every local error becomes a boundary            |
| SEO metadata                   | The surface is externally addressable and discoverability matters                   | Internal application views need social metadata |
| Analytics hooks                | A governing requirement names an observation                                        | Every component emits tracking                  |
| Storybook                      | It is an accepted component laboratory                                              | The design requires one brand of harness        |
| Testing Library and axe        | They match the workspace's behavioral and accessibility stack                       | Tool choice is part of the component contract   |

## 6. Example comparison

When comparing a draft frontend design with this example, ask:

- Can the render side exercise every meaningful state from fixtures?
- Did composition follow the user's job and anatomical joints rather than query boundaries?
- Are route, permission, transport, and analytics concerns outside the presenter contract?
- Does each separate component or region earn its seam through variation, reuse, or control?
- Are stories or fixtures representative rather than a gallery of cosmetic permutations?
- Do behavioral checks cover intent, transitions, semantics, keyboard, focus, and recovery at the
  correct altitude?
- Which differences are justified by the domain or workspace, and which are accidental drift?

## 7. Rationale and anti-patterns

| Tempting wrong turn                                            | Why it fails                                                             | Corrective direction                                                |
| -------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| One page component fetches, maps, renders, tracks, and mutates | The render surface cannot stand alone and every concern changes together | Separate host integration, live adaptation, and presentation        |
| Component boundaries mirror API responses                      | A serving representation authors the experience                          | Let the job and anatomy own composition; translate data at the seam |
| Boolean props encode every visible state                       | Illegal combinations multiply                                            | Use a state model or tagged union that matches the experience       |
| Only the happy story exists                                    | Empty, failure, permission, and recovery behavior remain imaginary       | Build a deliberate state-example matrix                             |
| Tests inspect private state or CSS selectors                   | Refactors break proof without behavior changing                          | Observe semantic behavior through the public surface                |
| Generic setup rules override the repository                    | The example becomes a foreign template                                   | Bind mechanics to current workspace conventions                     |

## 8. scope note

This example establishes frontend responsibility boundaries and proof surfaces. It deliberately does
not choose a visual language, router, state library, data client, CSS system, story harness, test
runner, directory convention, or implementation sequence. Those choices come from accepted design
decisions and workspace evidence.
