import type { Pose, SpriteSheet } from "@/model/sprite";

export type Wound =
  | {
      readonly bottom: number;
      readonly spread: number;
      readonly style: "blood";
      readonly top: number;
    }
  | {
      readonly rows: readonly number[];
      readonly spread: number;
      readonly style: "sparks";
    };

export interface Avatar {
  readonly flicker?: Pose;
  readonly hurt: readonly Pose[];
  readonly name: string;
  readonly sheet: SpriteSheet;
  readonly wound: Wound;
}

const CELL = 256;
const flesh: Wound = { bottom: 18, spread: 8, style: "blood", top: 12 };

function sheetOf(name: string, last: Pose): SpriteSheet {
  return {
    cell: CELL,
    file: `${name.toLowerCase()}.png`,
    poses: ["blink", "left", "right", last],
  };
}

function worker(name: string): Avatar {
  return {
    hurt: ["wince"],
    name,
    sheet: sheetOf(name, "wince"),
    wound: flesh,
  };
}

export const avatars = [
  worker("Smith"),
  worker("Welder"),
  worker("Caster"),
  worker("Machinist"),
  worker("Rigger"),
  worker("Assayer"),
  worker("Stoker"),
  worker("Fitter"),
  worker("Millwright"),
  {
    flicker: "glow",
    hurt: ["blink", "glow"],
    name: "Automaton",
    sheet: sheetOf("Automaton", "glow"),
    wound: { rows: [13, 23], spread: 14, style: "sparks" },
  },
] as const satisfies readonly Avatar[];
