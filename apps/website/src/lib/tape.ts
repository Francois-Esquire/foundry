export interface TapeParams {
  color: string;
  opacity?: number;
  roughness?: number;
  seed: number;
}

function rng(seed: number) {
  const mod = 4_294_967_296;
  let state = Math.abs(Math.trunc(seed)) % mod;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) % mod;
    return state / mod;
  };
}

function round(value: number) {
  return Math.round(value * 10) / 10;
}

export function tapeSvg({
  color,
  opacity = 0.36,
  roughness = 1.5,
  seed,
}: TapeParams) {
  const next = rng(seed);
  const topLeft = round(2 + next() * 1.8);
  const topRight = round(2 + next() * 1.8);
  const bottomRight = round(28.2 + next() * 1.8);
  const bottomLeft = round(28.2 + next() * 1.8);

  // Irregular serrated tear along the right edge (stays inside x = 111..119)
  const rightEdge: string[] = [];
  const rightSteps = 6;
  for (let i = 1; i < rightSteps; i += 1) {
    const y = round(
      topRight + ((bottomRight - topRight) * i) / rightSteps + (next() - 0.5)
    );
    const x = round(112.4 + (i % 2 === 0 ? 4.8 : 1.4) + (next() - 0.5) * 2.2);
    rightEdge.push(`L${x} ${y}`);
  }

  // Irregular serrated tear along the left edge (stays inside x = 1..9)
  const leftEdge: string[] = [];
  const leftSteps = 6;
  for (let i = leftSteps - 1; i >= 1; i -= 1) {
    const y = round(
      topLeft + ((bottomLeft - topLeft) * i) / leftSteps + (next() - 0.5)
    );
    const x = round(2.8 + (i % 2 === 0 ? 4.6 : 1.3) + (next() - 0.5) * 2.2);
    leftEdge.push(`L${x} ${y}`);
  }

  const startX = round(3.5 + next() * 3);
  const endTopX = round(113.5 + next() * 3.5);
  const endBottomX = round(113 + next() * 3.5);
  const startBottomX = round(3 + next() * 3.5);

  const shape = [
    `M${startX} ${topLeft}`,
    `L${endTopX} ${topRight}`,
    ...rightEdge,
    `L${endBottomX} ${bottomRight}`,
    `L${startBottomX} ${bottomLeft}`,
    ...leftEdge,
    "Z",
  ].join(" ");

  const filterId = `t${seed}`;
  const sheenY = round(Math.max(topLeft, topRight) + 2.4);
  const baseY = round(Math.min(bottomLeft, bottomRight) - 1.4);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="32" viewBox="0 0 120 32" preserveAspectRatio="none"><defs><filter id="${filterId}" x="-5%" y="-12%" width="110%" height="124%" filterUnits="userSpaceOnUse"><feTurbulence type="fractalNoise" baseFrequency="0.14 0.34" numOctaves="2" seed="${seed}" result="n"/><feDisplacementMap in="SourceGraphic" in2="n" scale="${roughness}" xChannelSelector="R" yChannelSelector="G"/></filter></defs><g filter="url(#${filterId})"><path d="${shape}" fill="${color}" fill-opacity="${opacity}"/><path d="M11 ${sheenY}L109 ${sheenY}" stroke="#ffffff" stroke-opacity="0.34" stroke-width="1.2"/><path d="M11 ${baseY}L109 ${baseY}" stroke="#1c1a17" stroke-opacity="0.09" stroke-width="0.9"/></g></svg>`;
}

export function tapeDataUri(params: TapeParams) {
  return `url("data:image/svg+xml,${encodeURIComponent(tapeSvg(params))}")`;
}

const swatches: TapeParams[] = [
  { color: "#e3c46f", opacity: 0.4, roughness: 1.5, seed: 7 },
  { color: "#93b9d2", opacity: 0.34, roughness: 1.7, seed: 19 },
  { color: "#a4c295", opacity: 0.37, roughness: 1.4, seed: 31 },
  { color: "#d8978b", opacity: 0.32, roughness: 1.6, seed: 47 },
  { color: "#e8cf86", opacity: 0.42, roughness: 1.3, seed: 61 },
  { color: "#a7b7c8", opacity: 0.35, roughness: 1.8, seed: 79 },
  { color: "#dfa97e", opacity: 0.35, roughness: 1.5, seed: 97 },
  { color: "#bcc48e", opacity: 0.38, roughness: 1.6, seed: 113 },
];

export const tapeVars = swatches
  .map((swatch, index) => `--tape-${index}:${tapeDataUri(swatch)}`)
  .join(";");

export const tapeCount = swatches.length;
