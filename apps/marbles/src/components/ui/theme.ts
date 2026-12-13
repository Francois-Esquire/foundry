export interface Palette {
  readonly border: {
    readonly color: string;
    readonly focusColor: string;
    readonly style: "rounded" | "heavy";
  };
  readonly colors: {
    readonly accent: string;
    readonly background: string;
    readonly error: string;
    readonly foreground: string;
    readonly info: string;
    readonly muted: string;
    readonly mutedForeground: string;
    readonly primary: string;
    readonly primaryForeground: string;
    readonly secondary: string;
    readonly success: string;
    readonly warning: string;
  };
}

export const BUILT_IN_PALETTES: Readonly<
  Record<"dark" | "light" | "classic-dark" | "classic-light", Palette>
> = {
  "classic-dark": {
    border: { color: "#665c54", focusColor: "#fabd2f", style: "rounded" },
    colors: {
      accent: "#8ec07c",
      background: "#282828",
      error: "#fb4934",
      foreground: "#ebdbb2",
      info: "#83a598",
      muted: "#3c3836",
      mutedForeground: "#a89984",
      primary: "#fabd2f",
      primaryForeground: "#282828",
      secondary: "#d3869b",
      success: "#b8bb26",
      warning: "#fabd2f",
    },
  },
  "classic-light": {
    border: { color: "#bdae93", focusColor: "#b57614", style: "rounded" },
    colors: {
      accent: "#427b58",
      background: "#fbf1c7",
      error: "#9d0006",
      foreground: "#3c3836",
      info: "#076678",
      muted: "#ebdbb2",
      mutedForeground: "#7c6f64",
      primary: "#b57614",
      primaryForeground: "#fbf1c7",
      secondary: "#8f3f71",
      success: "#79740e",
      warning: "#b57614",
    },
  },
  dark: {
    border: { color: "#394758", focusColor: "#81baff", style: "rounded" },
    colors: {
      accent: "#60dfbc",
      background: "#10141b",
      error: "#ff807b",
      foreground: "#e3e8ee",
      info: "#81baff",
      muted: "#212c3a",
      mutedForeground: "#9ba9bc",
      primary: "#81baff",
      primaryForeground: "#10141b",
      secondary: "#b0a0d6",
      success: "#60dfbc",
      warning: "#ffca68",
    },
  },
  light: {
    border: { color: "#c6d1de", focusColor: "#175fa3", style: "rounded" },
    colors: {
      accent: "#00745e",
      background: "#f6f9fc",
      error: "#b32937",
      foreground: "#192534",
      info: "#175fa3",
      muted: "#e1eaf4",
      mutedForeground: "#506379",
      primary: "#175fa3",
      primaryForeground: "#ffffff",
      secondary: "#694ca2",
      success: "#00745e",
      warning: "#915000",
    },
  },
};

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export const theme: {
  readonly border: Mutable<Palette["border"]>;
  readonly colors: Mutable<Palette["colors"]>;
} = {
  border: { ...BUILT_IN_PALETTES.dark.border },
  colors: { ...BUILT_IN_PALETTES.dark.colors },
};

export function applyPalette(palette: Palette): void {
  Object.assign(theme.border, palette.border);
  Object.assign(theme.colors, palette.colors);
}

export function roomTheme(): Palette {
  return theme;
}
