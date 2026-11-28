import { gradientNoise } from "../noise/gradient.wgsl";
import { LatticeOrigin, latticeHash } from "../noise/lattice.wgsl";

const ORIGIN = LatticeOrigin(vec3i(0), vec3f(0.0));

// Screen-plane coordinates keep the paper still while painted subjects move.
// Fade subpixel fibers out instead of aliasing them into sparkling grain.
export fn paperGrain(p: vec2f, footprint: f32) -> f32 {
  let frequency = min(320.0, 0.7 / max(footprint, 0.0001));
  let tooth = latticeHash(vec3i(vec2i(floor(p * frequency)), 0), 284u, 300u).x;
  let fibers = gradientNoise(ORIGIN, 6, vec3f(p * vec2f(0.7, 2.8), 0.0), 284u, 301u);
  let broad = gradientNoise(ORIGIN, 2, vec3f(p, 0.0), 284u, 302u);
  return tooth * 0.008
      + fibers * 0.006 * (1.0 - smoothstep(0.7, 1.8, footprint * 180.0))
      + broad * 0.003;
}

// Low-frequency pigment variation, with no time input: a wash on paper.
export fn washDensity(p: vec2f) -> f32 {
  return gradientNoise(ORIGIN, 0, vec3f(p * 1.3, 0.4), 284u, 303u) * 0.65
      + gradientNoise(ORIGIN, 2, vec3f(p, 0.8), 284u, 304u) * 0.35;
}
