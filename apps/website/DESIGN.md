---
name: Foundry
description: An exploded-assembly drawing system on warm paper, with expressive headings, real code, WebGPU ink scenes, and plain part lists.
colors:
  workbench: "#f4f1ea"
  paper: "#fbf9f4"
  ink: "#1c1a17"
  muted: "#6b665d"
  line: "#d6d0c4"
  accent: "#3a3631"
  plate-left: "#e2ddd1"
  plate-right: "#cbc4b4"
  code-surface: "#1c1a17"
  code-raised: "#2a2722"
  code-text: "#d9d3c5"
  code-muted: "#8d867a"
typography:
  display:
    fontFamily: '"Bricolage Grotesque Variable", sans-serif'
    fontSize: "clamp(2.5rem, 4.2vw, 3.875rem)"
    fontWeight: 600
    lineHeight: 1.08
    letterSpacing: "-0.035em"
  headline:
    fontFamily: '"Bricolage Grotesque Variable", sans-serif'
    fontSize: "clamp(2rem, 3.4vw, 3rem)"
    fontWeight: 600
    lineHeight: 1.12
    letterSpacing: "-0.025em"
  body:
    fontFamily: "Inter, sans-serif"
    fontSize: "15px"
    fontWeight: 400
    lineHeight: 1.7
  label:
    fontFamily: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace'
    fontSize: "12px"
    fontWeight: 400
    letterSpacing: "0.08em"
    textTransform: uppercase
  code:
    fontFamily: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace'
    fontSize: "12.5px"
    lineHeight: 1.7
  wordmark:
    fontFamily: '"Bricolage Grotesque Variable", sans-serif'
    fontSize: "24px"
    fontWeight: 700
    letterSpacing: "-0.04em"
rounded:
  code: "4px"
  button: "5px"
components:
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.paper}"
    rounded: "{rounded.button}"
    padding: "14px 23px"
  button-inverse:
    backgroundColor: "{colors.workbench}"
    textColor: "{colors.ink}"
    rounded: "{rounded.button}"
    padding: "14px 23px"
  code-panel:
    backgroundColor: "{colors.code-surface}"
    textColor: "{colors.code-text}"
    rounded: "{rounded.code}"
---

# Design System: Foundry

## Overview

The site sits on one warm paper tone with a single dark ink. On the homepage, a three-fold WebGPU sky-and-kite stage (`KiteHero`) carries the opening headline, the Marbles fold, and a server-rendered TypeScript code panel (`MarblesSnippet`). Below the stage, `#libraries` shows "Tools that come apart" literally—pairing a plain two-column parts list with an isometric exploded drawing (`ExplodedStack`) of Marbles pulled apart into six of the libraries it imports—followed by About Foundry, a dark closing band, and an interactive WebGPU sailboat pond footer (`PondFooter`). Dedicated pages for `/marbles/`, `/tools/`, and `/research/` use the same typography, hairline dividers, and ink-on-paper restraint.

**Key characteristics:**

- Thin ink line drawings with leader lines and monospace part labels.
- One warm paper tone for the whole page. Dark ink surfaces appear only where they carry meaning: the code panel, primary buttons, and the closing field.
- Monospace uppercase labels for sections and product names. Bricolage Grotesque carries the headlines; Inter carries the prose.

## Colors

- **Workbench:** The page background, a warm off-white (`#f4f1ea`).
- **Paper:** The lighter top face of drawn isometric plates, text on dark fills, and the inverse button hover state.
- **Ink:** Body text, line work, filled actions, the code panel surface, and the closing field (`#1c1a17`).
- **Muted:** Secondary prose, labels, and the drawing's center axis.
- **Line:** Hairline rules between sections and table rows.
- **Plate left / plate right:** The two shaded side faces of drawn isometric plates.
- **Code surface / raised / text / muted:** Dark `#1c1a17` ink ground for `MarblesSnippet` with `#2a2722` header border and server-rendered Shiki syntax highlighting via Astro's `<Code>` component.

## Typography

Only the hero `h1` (and dedicated page `h1`s) uses the display scale. The `#marbles`, `#libraries`, and closing headings use the headline scale; the `#about` heading and product-page section `h2`s sit slightly smaller. Section labels and product names are monospace uppercase at 12px with wide tracking (`0.08em`). Package names in the drawing and parts list, plus inline code and `.foundry/marbles/assess.ts`, use the monospace stack.

## Layout

The homepage container is capped at 1280px with 56px gutters, reducing to 32px at 1000px and 20px at 700px. Dedicated product pages (`/marbles/`, `/tools/`, `/research/`) use a 1040px `.product-page` container.

- **Hero stage (`.hero-stage`):** Full-bleed `<KiteHero />` WebGPU canvas beneath three vertical folds: the opening `.hero` (`1.1fr` / `0.9fr`), the `#marbles` fold, and `.marbles-snippet-fold` (`max-width: 700px`).
- **Libraries (`#libraries`):** Two-column `.parts-layout` (`1.15fr` / `0.85fr`) pairing the two-column parts table (`Package` | `What it is`) with `<ExplodedStack />`. Below 700px the drawing stacks beneath the table, the table header hides, and each row becomes a stacked block.
- **About Foundry (`#about`):** Two equal columns (`1fr` / `1fr`), stacking below 700px.
- **Closing & footer:** Full-bleed dark `.closing-section` band above `<PondFooter />`, which expands to host the WebGPU pond canvas when WebGPU is available and collapses cleanly to a compact bar otherwise.
- **Dedicated pages (`/marbles/`, `/tools/`, `/research/`):** Opening header followed by two-column (`1fr` / `1.4fr`) sections separated by hairline top borders, stacking below 700px.

## Components

- **Kite hero (`src/components/kite-hero.tsx`):** Interactive WebGPU sky-and-kite scene (`src/gpu/kite/`) rendered behind the three hero folds. Sets `aria-hidden="true"` until ready, attaches keyboard/pointer controls once active, respects `prefers-reduced-motion`, and unmounts gracefully without WebGPU.
- **Marbles snippet (`src/components/marbles-snippet.astro`):** Server-rendered dark code panel using Astro's `<Code>` component (`vesper` theme on `#1c1a17`), with a `.foundry/marbles/assess.ts` file header and horizontal scrolling for narrow viewports.
- **Exploded stack (`src/components/exploded-stack.astro`):** An isometric SVG generated directly from `libraries` in `src/site.ts`. The top Marbles plate is larger and carries three marbles; six library plates sit evenly spaced along a dashed center axis with dashed insets and leader lines to one aligned monospace column. Parts are unnumbered and the drawing has no figure caption.
- **Parts list:** A two-column table (`Package` | `What it is`) whose package names link directly to `packages/<name>` on GitHub.
- **Pond footer (`src/components/pond-footer.tsx`):** Interactive WebGPU sailboat pond (`src/gpu/pond/`) behind the footer wordmark, MIT tagline, and navigation (`Marbles`, `Tools`, `Research`, `Documentation`, `GitHub`).
- **Actions:** Primary actions use an ink `.button` with `<Arrow />`; the closing field uses the inverse `.button`. Inline links use underlined `.text-link` with `<Arrow />`, grouped inside `.marbles-fold-links` or `.product-page-links` flex rows.

## Do's and Don'ts

- Do keep `ExplodedStack` and `src/site.ts` true to the real package graph.
- Do pin code snippets to real, compiling Marbles authoring syntax rendered statically into HTML.
- Do use one paper tone; give a surface its own color only when it marks something.
- Don't number parts or add figure captions to the exploded drawing.
- Don't invent diagrams of product behavior where real code explains it better.
- Don't add shadows or floating cards.
