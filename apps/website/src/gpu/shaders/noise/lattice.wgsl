// Seeded integer lattices for every octave, relative to one origin.
//
// A world point is never handed to the noise as a large f32. The caller
// picks an origin point o near its samples and passes, once, o · 2^29 split
// in f64 into an integer cell and a fraction (latticeOrigin() in
// lattice.ts). Octave k's lattice is derived from that exactly: its cell is
// cell >> (29 - k), and the dropped bits rejoin the fraction. Samples are
// small offsets v from o, so f32 only ever holds small numbers, at any zoom.
import { pcg3d } from "@vgpu/wgsl-std/hash";

// The finest octave the origin resolves: wavelength 2^-29 ≈ 1.9e-9.
export const FINEST_OCTAVE = 29;

// o · 2^FINEST_OCTAVE: integer part and fraction.
export struct LatticeOrigin {
  cell: vec3i,
  frac: vec3f,
}

export struct Lattice {
  cell: vec3i,
  // Position inside the cell, [0, 1).
  local: vec3f,
}

// The point o + v on octave k's lattice (frequency 2^k).
export fn latticeAt(origin: LatticeOrigin, k: i32, v: vec3f) -> Lattice {
  let shift = u32(FINEST_OCTAVE - k);
  // Arithmetic shift floors negative cells too; the mask is the remainder.
  let coarse = origin.cell >> vec3u(shift);
  let rest = origin.cell & vec3i((1 << shift) - 1);
  // The remainder has up to 29 bits: split it so each half converts to f32
  // exactly, and the fraction in this octave rounds once, like an f32 of
  // the f64 value would.
  let scale = exp2(-f32(shift));
  let high = vec3f(rest >> vec3u(16u)) * (65536.0 * scale);
  let low = vec3f(rest & vec3i(0xFFFF)) * scale;
  let x = (high + low) + origin.frac * scale + v * exp2(f32(k));
  let fl = floor(x);
  return Lattice(coarse + vec3i(fl), x - fl);
}

// A seeded random vector in [-1, 1]^3 for a lattice cell. `salt` keeps
// layers that share an octave independent.
export fn latticeHash(cell: vec3i, seed: u32, salt: u32) -> vec3f {
  let key = bitcast<vec3u>(cell) ^ vec3u(seed * 0x9E3779B9u, salt * 0x85EBCA6Bu, (seed ^ salt) * 0xC2B2AE35u);
  return vec3f(pcg3d(key)) * (2.0 / 4294967295.0) - 1.0;
}
