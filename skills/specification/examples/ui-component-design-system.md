# Example — a UI component for a design system

_v1. The opinions below are ours and meant to be tuned over time — treat them as a strong starting
position, not scripture._

## 1. Domain & when to load

Load this when the work is **a reusable component in a design system** — designing its public API, its
variants, how it composes, how it consumes tokens. A `Button`, `Field`, `Dialog`, `Menu`.

**Out of scope (don't load this for):** one-off page layout, a feature view wired to data, app-state
or data-fetching components, anything server-side. Those are a _different_ domain — this example would
imprint component-API thinking where it doesn't belong.

## 2. Principles embedded

The opinions this example encodes:

- **A component is a deep module.** A lot of behavior — states, accessibility, keyboard, focus, theming
  — sits behind a _small_ prop interface. If the prop list is as complex as the implementation, the
  component is shallow; push complexity inward.
- **Composition over configuration.** Prefer children/slots over a growing config-prop surface. A
  `boolean` per feature is a smell; a `<Button.Icon>` slot or `children` is the seam.
- **Variants are a closed union, not boolean soup.** `variant: 'primary' | 'ghost' | 'danger'`, not
  `isPrimary` + `isGhost` + `isDanger` (which makes illegal states representable).
- **Controlled by default, uncontrolled by opt-in.** The caller owns state; the component renders it.
  Offer an uncontrolled convenience (`defaultValue`) only as a deliberate second path.
- **Tokens, never raw values.** Color, space, radius, type come from design tokens / the fluid scale —
  no hard-coded `px`, no literal hex. The component rides the system's scale, it doesn't set its own.
- **Presentational and thin.** No data-fetching, no business logic, no app state. Side effects and
  orchestration live in hooks/containers above; the component is a pure view of its props.
- **Accessible by default, not by prop.** Roles, labels, focus order, and keyboard behavior are built
  in — not something a caller has to remember to switch on.
- **The interface is everything a caller must know** — not just the props, but the invariants
  (controlled/uncontrolled, required pairings, focus behavior). Make illegal states unrepresentable in
  the types where you can.

## 3. The interface

Designed surface first (the contract), internals later. Small, semantic, hard to misuse:

```ts
type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
type ButtonSize = "sm" | "md" | "lg";

interface ButtonProps extends Omit<
  ComponentPropsWithoutRef<"button">,
  "className" | "style"
> {
  variant?: ButtonVariant; // closed union; default 'secondary'
  size?: ButtonSize; // rides the fluid scale, not raw px
  loading?: boolean; // owns its own spinner + disabled + aria-busy
  iconStart?: ReactNode; // composition slot, not a config flag
  iconEnd?: ReactNode;
  // intentionally NOT exposed: className/style (escape hatches that leak the token system),
  // color/padding/radius (those are the system's to own, not the caller's).
}
```

The tells that this surface is right:

- A caller can't express an illegal state (no `isPrimary && isDanger`).
- A caller can't reach past the token system (`className`/`style` withheld — leverage _and_ locality).
- The common call site is trivial: `<Button variant="primary" onClick={save}>Save</Button>`.
- Everything a `<button>` does still works (`type`, `disabled`, `onClick`) via the extended native
  props — depth without re-inventing the platform.

## 4. The crafted implementation (sketch)

```tsx
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  function Button(
    {
      variant = "secondary",
      size = "md",
      loading = false,
      iconStart,
      iconEnd,
      children,
      disabled,
      ...rest
    },
    ref,
  ) {
    return (
      <button
        ref={ref}
        // tokens via data-attributes → CSS owns the variant/size styling against the scale
        data-variant={variant}
        data-size={size}
        disabled={disabled || loading}
        aria-busy={loading || undefined}
        {...rest}
      >
        {loading ? <Spinner aria-hidden /> : iconStart}
        {children}
        {!loading && iconEnd}
      </button>
    );
  },
);
```

- **Styling rides the scale:** `data-variant` / `data-size` select token-driven CSS; no inline `px`,
  no per-instance color. Change the system's tokens → every Button moves with it (locality).
- **`loading` is deep:** one prop folds in disabled + `aria-busy` + spinner swap, so callers can't get
  the accessible/disabled state subtly wrong.
- **`forwardRef`:** the component is composable into menus, tooltips, focus managers without a leak.

## 5. Rationale & anti-patterns

| Tempting wrong turn                                 | Why it's wrong                                                                           | Do instead                                                                          |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `className` / `style` passthrough "for flexibility" | Leaks past the token system; every caller re-styles → no locality, drift across the app  | Withhold them; add a _variant_ when a real need recurs (two adapters = a real seam) |
| Boolean-per-variant props                           | Illegal states become representable; the surface grows without bound                     | One closed `variant` union                                                          |
| A `color` / `padding` prop                          | Hands system decisions to the caller; the design system stops being a system             | Tokens own it; expose `variant`/`size`                                              |
| Fetching or app logic inside the component          | Now it's not reusable and not testable through its interface                             | Keep it presentational; logic in a hook/container above                             |
| Raw `px` / hex values                               | Breaks the fluid scale; the component sets its own ground instead of riding the system's | Tokens / scale only                                                                 |

## 6. scope note

This is a _leaf_ design-system component (controlled, presentational). It deliberately omits: compound
components with shared context (`<Menu>`/`<Menu.Item>` — a related-but-distinct example), form-state
integration, and animation/motion. Add those as their own examples rather than swelling this one.
