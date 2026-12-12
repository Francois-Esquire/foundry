import { gradientNoise } from "../shaders/noise/gradient.wgsl";
import { LatticeOrigin } from "../shaders/noise/lattice.wgsl";

const ORIGIN = LatticeOrigin(vec3i(0), vec3f(0.0));

fn billows(p: vec2f, z: f32) -> f32 {
  var point = vec3f(p, z);
  var density = 0.0;
  var weight = 0.53;
  for (var i = 0; i < 6; i++) {
    let n = gradientNoise(ORIGIN, i, point, 407u, 89u);
    density += weight * (0.31 - abs(n));
    point = vec3f(0.8 * point.x - 0.6 * point.y, 0.6 * point.x + 0.8 * point.y, point.z + 0.07);
    weight *= 0.56;
  }
  return density;
}

// Uneven sunlit tops above a common cloud base, foreshortened at the horizon.
fn cumulus(p: vec2f, edge: f32, pigment: f32) -> f32 {
  if (abs(p.x) > 2.6 || p.y > 0.48 || p.y < -1.65) { return 0.0; }
  let top = min(length(p + vec2f(0.34, 0.47)) - 0.84,
                length(p - vec2f(0.42, -0.33)) - 0.65);
  let middle = min(length(p + vec2f(1.04, 0.15)) - 0.54,
                   length(p - vec2f(0.98, -0.14)) - 0.44);
  let base = min(length(p * vec2f(0.3, 1.3)) - 0.49,
                 length((p + vec2f(0.32, -0.07)) * vec2f(0.13, 1.6)) - 0.27);
  let d = min(min(top, middle), base) - edge * 0.38;
  let fade = (1.0 - smoothstep(1.34, 2.45, abs(p.x))) * (1.0 - smoothstep(0.02, 0.44, p.y - 0.07 * edge));
  let body = (1.0 - smoothstep(-0.07, 0.04, d)) * fade;
  let contour = (1.0 - smoothstep(0.0, 0.028, abs(d))) * fade;
  let shadow = smoothstep(-0.89, 0.14, p.y - pigment * 1.1);
  return body * (0.011 + 0.094 * shadow) + contour * max(0.0, 0.074 + pigment * 0.38);
}

export fn cloudInk(ray: vec3f, uv: vec2f, windTime: f32) -> f32 {
  let canopy = ray.xz / (0.72 + max(0.0, ray.y));
  let p = canopy * 5.6 - vec2f(windTime * 0.016, windTime * 0.002);
  let vapor = billows(p, 0.62);
  let shade = billows(p * 1.4 + vec2f(-0.08, 0.13), 0.74);
  let drift = 0.037 * sin(0.064 * windTime);
  let q = uv - vec2f(drift, 0.0);
  let east = cumulus((q - vec2f(1.01, 0.42)) * vec2f(8.2, 6.0), vapor, shade);
  let west = cumulus((q - vec2f(-0.038, 0.197)) * vec2f(-7.2, 6.2), vapor, shade);
  let distant = cumulus((q - vec2f(0.547, 0.717)) * vec2f(11.2, 13.2), shade, vapor);
  let haze = max(0.0, 0.009 + 0.082 * vapor) * (1.0 - smoothstep(0.1, 0.7, uv.y));
  return haze + max(max(east, west), distant * 0.67);
}
