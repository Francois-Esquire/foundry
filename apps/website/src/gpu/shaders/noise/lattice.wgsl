import { pcg3d } from "@vgpu/wgsl-std/hash";

export const FINEST_OCTAVE = 29;

export struct LatticeOrigin {
  cell: vec3i,
  frac: vec3f,
}

export struct Lattice {
  cell: vec3i,
  local: vec3f,
}

export fn latticeAt(origin: LatticeOrigin, k: i32, v: vec3f) -> Lattice {
  let shift = u32(FINEST_OCTAVE - k);
  let coarse = origin.cell >> vec3u(shift);
  let rest = origin.cell & vec3i((1 << shift) - 1);
  let scale = exp2(-f32(shift));
  let high = vec3f(rest >> vec3u(16u)) * (65536.0 * scale);
  let low = vec3f(rest & vec3i(0xFFFF)) * scale;
  let x = (high + low) + origin.frac * scale + v * exp2(f32(k));
  let fl = floor(x);
  return Lattice(coarse + vec3i(fl), x - fl);
}

export fn latticeHash(cell: vec3i, seed: u32, salt: u32) -> vec3f {
  let key = bitcast<vec3u>(cell) ^ vec3u(seed * 0x9E3779B9u, salt * 0x85EBCA6Bu, (seed ^ salt) * 0xC2B2AE35u);
  return vec3f(pcg3d(key)) * (2.0 / 4294967295.0) - 1.0;
}
