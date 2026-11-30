// Gradient (Perlin) noise on a seeded lattice: quintic fade, one hashed
// gradient per corner, roughly [-1, 1]. See lattice.wgsl for the origin.
import { LatticeOrigin, latticeAt, latticeHash } from "./lattice.wgsl";

// Octave k (frequency 2^k) at origin + v.
export fn gradientNoise(origin: LatticeOrigin, k: i32, v: vec3f, seed: u32, salt: u32) -> f32 {
  let l = latticeAt(origin, k, v);
  let f = l.local;
  let u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  var corners: array<f32, 8>;
  for (var i = 0; i < 8; i++) {
    let o = vec3i(i & 1, (i >> 1) & 1, i >> 2);
    corners[i] = dot(normalize(latticeHash(l.cell + o, seed, salt) + 1e-4), f - vec3f(o));
  }
  let x0 = mix(mix(corners[0], corners[1], u.x), mix(corners[2], corners[3], u.x), u.y);
  let x1 = mix(mix(corners[4], corners[5], u.x), mix(corners[6], corners[7], u.x), u.y);
  return mix(x0, x1, u.z) * 1.6;
}
