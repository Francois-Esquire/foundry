import { washDensity } from "../shaders/illustration/paper.wgsl";

export fn lakeInk(p: vec2f, time: f32, surface: vec4f, disturbance: f32, wash: f32, aa: f32) -> f32 {
  let drift = vec2f(0.08, 0.04) * time;
  let bend = washDensity(p * 0.67 + drift) * 0.14 + surface.x;
  let hair = washDensity(vec2f(p.x * 0.42, (p.y + bend) * 5.0) - drift);
  let dry = smoothstep(0.18, 0.47, washDensity(p * vec2f(0.94, 2.1) + drift));
  let glint = (1.0 - smoothstep(0.0, 0.055 + aa, abs(hair))) * dry;

  // Draw on the steep faces of travelling waves. The same contours respond
  // to the bow, the stern and a fingertip, and decay with the water itself.
  let slope = vec2f(dpdx(disturbance), dpdy(disturbance)) * vec2f(0.85, 0.60) / aa;
  let steepness = length(slope);
  let wet = smoothstep(0.008, 0.048, steepness);
  let face = smoothstep(-0.06, 0.04, slope.y + 0.32 * slope.x);
  let crest = abs(abs(disturbance - hair * 0.002) - 0.004) / max(0.001, steepness);
  let ink = 1.0 - smoothstep(0.0, aa * 1.6 + 0.017, crest);
  let broken = smoothstep(-0.27, 0.21, wash + hair * 0.77);
  let weight = mix(0.52, 1.0, smoothstep(-0.004, 0.004, disturbance));
  return 0.22 * glint + wet * (0.045 + ink * weight * (0.22 + face * 0.27)) * (0.3 + 0.7 * broken);
}
