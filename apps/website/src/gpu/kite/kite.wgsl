import { cloudInk } from "./clouds.wgsl";
import { paperGrain, washDensity } from "../shaders/illustration/paper.wgsl";
import { gradientNoise } from "../shaders/noise/gradient.wgsl";
import { LatticeOrigin } from "../shaders/noise/lattice.wgsl";

struct Params {
  time: f32,
  aspect: f32,
  fov: f32,
  ink: f32,
  cloudOpacity: f32,
  wind: f32,
  fixedView: u32,
  paper: vec4f,
  camRight: vec4f,
  camUp: vec4f,
  camForward: vec4f,
  kitePos: vec4f,
  kiteAxes: vec4f,
  anchor: vec4f,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> nodes: array<vec4f>;

const ORIGIN = LatticeOrigin(vec3i(0), vec3f(0.0));
const STRING_NODES = 44;
const TAIL_NODES = 12;
const FENCE_PICKETS = 6;

fn paperColor() -> vec3f { return params.paper.rgb; }
fn inkColor() -> vec3f {
  let luminance = dot(params.paper.rgb, vec3f(0.2126, 0.7152, 0.0722));
  // Foundry ink (#1c1a17) on light paper, warm paper (#fbf9f4) on dark surfaces.
  return select(vec3f(0.1098, 0.102, 0.0902), vec3f(0.9843, 0.9765, 0.9569), luminance < 0.45);
}

fn hash21(p: vec2f) -> f32 {
  let q = fract(p * vec2f(123.34, 456.21));
  let r = q + dot(q, q + 45.32);
  return fract(r.x * r.y);
}

fn cross2(a: vec2f, b: vec2f) -> f32 { return a.x * b.y - a.y * b.x; }

fn segment(p: vec2f, a: vec2f, b: vec2f) -> f32 {
  let d = b - a;
  let denom = max(dot(d, d), 0.000001);
  return length(p - a - d * clamp(dot(p - a, d) / denom, 0.0, 1.0));
}

fn triangle(p: vec2f, a: vec2f, b: vec2f, c: vec2f) -> f32 {
  if (abs(cross2(b - a, c - a)) < 0.000001) { return 100.0; }
  let s = sign(cross2(b - a, c - a));
  let inside = min(
    min(s * cross2(b - a, p - a), s * cross2(c - b, p - b)),
    s * cross2(a - c, p - c)
  );
  let d = min(segment(p, a, b), min(segment(p, b, c), segment(p, c, a)));
  return select(d, -d, inside >= 0.0);
}

fn coverage(d: f32, aa: f32) -> f32 { return 1.0 - smoothstep(0.0, aa, d); }
fn stroke(d: f32, width: f32, aa: f32) -> f32 { return coverage(d - width, aa); }

// Equidistant fisheye projection: 3D world point -> 2D sky-screen point.
fn project3D(world: vec3f) -> vec3f {
  let cx = dot(world, params.camRight.xyz);
  let cy = dot(world, params.camUp.xyz);
  let cz = dot(world, params.camForward.xyz);
  let r2d = length(vec2f(cx, cy));
  let theta = atan2(r2d, cz);
  let rho = theta / params.fov;
  let xy = vec2f(cx, cy) * (rho / max(r2d, 0.00001));
  return vec3f(xy, cz);
}

// Inverse equidistant fisheye: 2D sky-screen point -> normalized 3D world ray.
fn unproject(screen: vec2f) -> vec3f {
  let rho = length(screen);
  let theta = rho * params.fov;
  let dir2d = screen / max(rho, 0.00001);
  let rayCam = vec3f(dir2d * sin(theta), cos(theta));
  return normalize(
    rayCam.x * params.camRight.xyz +
    rayCam.y * params.camUp.xyz +
    rayCam.z * params.camForward.xyz
  );
}

// ============================================================================
// LAYER 1: 3D FISHEYE WATERCOLOR CLOUDS (camera-projected sky dome)
// ============================================================================
fn cloudWash(screen: vec2f, uv: vec2f, grain: f32, wash: f32) -> f32 {
  if (uv.y > 0.78) { return 0.0; }
  let ray = unproject(screen);
  if (ray.y < 0.04) { return 0.0; }

  // Project onto an overhead cloud canopy so clouds curve naturally with the fisheye camera.
  let skyPos = ray.xz / (ray.y + 0.30);
  let drift = vec2f(params.time * 0.015 * params.wind, -params.time * 0.004 * params.wind);

  // Domain-warped 3-octave FBM for crisp, feathery watercolor cumulus wisps (not blurry blobs).
  let p = skyPos * vec2f(0.68, 0.88) - drift + vec2f(0.42, -0.22);
  let warp = vec2f(
    gradientNoise(ORIGIN, 0, vec3f(p * 1.15, 0.3), 101u, 11u),
    gradientNoise(ORIGIN, 0, vec3f(p * 1.15 + vec2f(4.2, -1.7), 0.7), 101u, 12u)
  );
  let q = p + warp * 0.38;
  let n0 = gradientNoise(ORIGIN, 0, vec3f(q, 1.2), 101u, 13u);
  let n1 = gradientNoise(ORIGIN, 1, vec3f(q * 1.7 + warp * 0.18, 2.4), 101u, 14u);
  let n2 = gradientNoise(ORIGIN, 2, vec3f(q * 2.2, 3.6), 101u, 15u);
  let fbm = n0 * 0.56 + n1 * 0.29 + n2 * 0.15;

  // Carve into sparse, distinct cumulus ribbons with delicate watercolor pigment-edge pooling.
  let body = smoothstep(0.16, 0.52, fbm);
  let rim = smoothstep(0.10, 0.22, fbm) * (1.0 - smoothstep(0.24, 0.44, fbm));
  let fineEdge = smoothstep(0.20, 0.30, fbm) * (1.0 - smoothstep(0.32, 0.48, fbm));

  // Secondary lighter wisp band in Fold 2 so the lower sky has gentle atmosphere too.
  let p2 = skyPos * vec2f(0.52, 0.72) - drift * 0.65 + vec2f(-1.25, 1.05);
  let m0 = gradientNoise(ORIGIN, 0, vec3f(p2 + warp * 0.24, 4.1), 101u, 16u);
  let m1 = gradientNoise(ORIGIN, 1, vec3f(p2 * 1.6, 5.2), 101u, 17u);
  let wisp2 = smoothstep(0.22, 0.58, m0 * 0.65 + m1 * 0.35) * 0.55;

  let horizonFade = smoothstep(0.06, 0.32, ray.y);
  let domeFade = 1.0 - smoothstep(1.9, 3.2, length(skyPos));
  let foldFade = smoothstep(0.76, 0.58, uv.y);

  let granulation = clamp(0.84 + wash * 0.26 + grain * 6.0, 0.62, 1.08);
  let pigment = (max(body * 0.62, wisp2) + rim * 0.36 + fineEdge * 0.18) * horizonFade * domeFade * foldFade * granulation;
  return clamp(pigment * params.cloudOpacity, 0.0, 0.28);
}

// ============================================================================
// LAYER 2: WEATHERED RIGHT-EDGE PICKET FENCE + KITE & SWEEPING STRING
// ============================================================================
// Truly vertical 3D wooden pickets standing along the right side of the viewer.
// Extending each picket's base deep down (-Y = -4.8) guarantees every single slat
// enters at a natural fisheye diagonal from the RIGHT EDGE and NEVER shows a cut-off bottom.
fn picketTop(i: i32) -> vec3f {
  let fi = f32(i);
  let stepDir = vec3f(0.05, 0.0, -0.27);
  let jitter = sin(fi * 4.7 + 0.6) * 0.016;
  let heightVar = select(sin(fi * 2.3 + 1.1) * 0.10 + cos(fi * 3.7) * 0.04, 0.0, i == 0);
  return vec3f(params.anchor.x + jitter, params.anchor.y + heightVar, params.anchor.z - jitter * 0.5) + stepDir * fi;
}

fn picketBase(i: i32) -> vec3f {
  let top = picketTop(i);
  let fi = f32(i);
  let lean = sin(fi * 1.9 + 0.4) * 0.08;
  // Deep vertical drop + slight outward lean -> exits strictly off the right edge of the fisheye lens!
  return vec3f(top.x + 1.15 + lean, -4.4, top.z);
}

fn paintPicket(
  p: vec2f,
  baseColor: vec3f,
  aa: f32,
  i: i32,
  penWidth: f32
) -> vec3f {
  let fi = f32(i);
  let topC = picketTop(i);
  let root = picketBase(i);
  let axis = normalize(topC - root);
  let halfW = select(0.072 + sin(fi * 3.1) * 0.008, 0.086, i == 0);
  let tangent = normalize(vec3f(0.05, 0.0, -0.27));

  var shape = 100.0;
  var outline = 100.0;
  var grainA = 100.0;
  var grainB = 100.0;
  var shadeSide = 100.0;

  // Subdivide into 6 segments so fisheye curvature bends the vertical slats smoothly.
  for (var s = 0; s < 6; s++) {
    let t0 = f32(s) / 6.0;
    let t1 = f32(s + 1) / 6.0;
    let c0 = mix(root, topC, t0);
    let c1 = mix(root, topC, t1);

    // Subtle organic wood-edge wobble so slats look hand-hewn, not CAD rectangles.
    let w0 = halfW * (1.0 + 0.045 * sin(t0 * 14.0 + fi * 3.1));
    let w1 = halfW * (1.0 + 0.045 * sin(t1 * 14.0 + fi * 3.1));

    let bl = project3D(c0 - tangent * w0);
    let br = project3D(c0 + tangent * w0);
    let tl = project3D(c1 - tangent * w1);
    let tr = project3D(c1 + tangent * w1);

    if (bl.z < -2.2 && br.z < -2.2 && tl.z < -2.2 && tr.z < -2.2) {
      continue;
    }

    shape = min(shape, min(triangle(p, bl.xy, br.xy, tr.xy), triangle(p, bl.xy, tr.xy, tl.xy)));
    outline = min(outline, min(segment(p, bl.xy, tl.xy), segment(p, br.xy, tr.xy)));

    // Shaded right third of each wooden slat for 3D hand-inked volume.
    let sm0 = mix(bl.xy, br.xy, 0.66);
    let sm1 = mix(tl.xy, tr.xy, 0.66);
    shadeSide = min(shadeSide, min(triangle(p, sm0, br.xy, tr.xy), triangle(p, sm0, tr.xy, sm1)));

    // Organic wavy wood-grain fibers along the slat.
    let g0a = mix(bl.xy, br.xy, 0.24 + 0.04 * sin(t0 * 9.0 + fi));
    let g1a = mix(tl.xy, tr.xy, 0.24 + 0.04 * sin(t1 * 9.0 + fi));
    let g0b = mix(bl.xy, br.xy, 0.52 + 0.05 * cos(t0 * 11.0 + fi * 2.0));
    let g1b = mix(tl.xy, tr.xy, 0.52 + 0.05 * cos(t1 * 11.0 + fi * 2.0));
    let g0c = mix(bl.xy, br.xy, 0.78 + 0.03 * sin(t0 * 13.0 + fi * 1.3));
    let g1c = mix(tl.xy, tr.xy, 0.78 + 0.03 * sin(t1 * 13.0 + fi * 1.3));
    grainA = min(grainA, min(segment(p, g0a, g1a), segment(p, g0b, g1b)));
    grainB = min(grainB, segment(p, g0c, g1c));
  }

  // Rustic weathered beveled/blunt wooden cap (NOT a sharp cartoon pencil tip!).
  let capL = project3D(topC - tangent * halfW);
  let capR = project3D(topC + tangent * halfW);
  let capPeakL = project3D(topC - tangent * (halfW * 0.38) + axis * 0.055);
  let capPeakR = project3D(topC + tangent * (halfW * 0.34) + axis * 0.062);
  if (capPeakL.z > -1.0) {
    shape = min(shape, min(triangle(p, capL.xy, capR.xy, capPeakR.xy), triangle(p, capL.xy, capPeakR.xy, capPeakL.xy)));
    outline = min(
      outline,
      min(
        segment(p, capL.xy, capPeakL.xy),
        min(segment(p, capPeakL.xy, capPeakR.xy), segment(p, capPeakR.xy, capR.xy))
      )
    );
  }

  var color = baseColor;
  let inside = coverage(shape, aa);
  if (inside > 0.001) {
    let woodWash = 0.045 + 0.05 * clamp(washDensity(p * 7.5 + vec2f(fi * 1.7, 0.0)), -0.5, 0.5);
    color = mix(color, mix(paperColor(), inkColor(), woodWash), inside);
    // Subtle hand-inked shadow wash along the shaded edge of the slat.
    color = mix(color, inkColor(), coverage(shadeSide, aa) * inside * 0.14);
    // Fine ink wood-grain etching lines.
    color = mix(color, inkColor(), stroke(grainA, penWidth * 0.32, aa) * inside * 0.42);
    color = mix(color, inkColor(), stroke(grainB, penWidth * 0.28, aa) * inside * 0.52);
  }
  color = mix(color, inkColor(), stroke(outline, penWidth * 0.85, aa) * 0.92);
  return color;
}

fn paintFenceRail(p: vec2f, baseColor: vec3f, aa: f32, railFrac: f32, penWidth: f32) -> vec3f {
  let halfW = 0.072;
  let backOffset = vec3f(0.08, -0.04, 0.0);
  var shape = 100.0;
  var outline = 100.0;

  for (var i = 0; i < FENCE_PICKETS - 1; i++) {
    let a0 = picketBase(i);
    let a1 = picketTop(i);
    let b0 = picketBase(i + 1);
    let b1 = picketTop(i + 1);
    let aAxis = normalize(a1 - a0);
    let bAxis = normalize(b1 - b0);
    let a = mix(a0, a1, railFrac) + backOffset;
    let b = mix(b0, b1, railFrac) + backOffset;
    let al = project3D(a - aAxis * halfW);
    let ah = project3D(a + aAxis * halfW);
    let bl = project3D(b - bAxis * halfW);
    let bh = project3D(b + bAxis * halfW);
    if (al.z < -2.0 && bl.z < -2.0) {
      continue;
    }
    shape = min(shape, min(triangle(p, al.xy, bl.xy, bh.xy), triangle(p, al.xy, bh.xy, ah.xy)));
    outline = min(outline, min(segment(p, al.xy, bl.xy), segment(p, ah.xy, bh.xy)));
  }

  var color = baseColor;
  let inside = coverage(shape, aa);
  color = mix(color, mix(paperColor(), inkColor(), 0.11), inside);
  color = mix(color, inkColor(), stroke(outline, penWidth * 0.72, aa) * 0.85);
  return color;
}

fn paintKnot(p: vec2f, baseColor: vec3f, aa: f32, penWidth: f32) -> vec3f {
  let k = project3D(params.anchor.xyz);
  if (k.z < 0.05) { return baseColor; }
  let kp = k.xy;
  if (distance(p, kp) > 0.25) { return baseColor; }

  let sway = sin(params.time * 2.4) * 0.015 * params.wind;
  let knotDot = length(p - kp) - penWidth * 1.9;
  let loopA = segment(p, kp + vec2f(-0.022, -0.012), kp + vec2f(0.024, 0.008));
  let tail1 = segment(p, kp, kp + vec2f(-0.048 + sway, -0.052));
  let tail2 = segment(p, kp, kp + vec2f(0.032 + sway * 0.6, -0.034));

  var color = baseColor;
  color = mix(color, inkColor(), coverage(knotDot, aa));
  color = mix(color, inkColor(), stroke(loopA, penWidth * 1.0, aa));
  color = mix(color, inkColor(), stroke(min(tail1, tail2), penWidth * 0.75, aa));
  return color;
}

fn paintString(p: vec2f, baseColor: vec3f, aa: f32, penWidth: f32) -> vec3f {
  var d = 100.0;
  var prev = project3D(nodes[0].xyz);
  for (var i = 1; i < STRING_NODES; i++) {
    let curr = project3D(nodes[i].xyz);
    if (prev.z > 0.05 && curr.z > 0.05) {
      d = min(d, segment(p, prev.xy, curr.xy));
    }
    prev = curr;
  }
  return mix(baseColor, inkColor(), stroke(d, penWidth * 0.56, aa) * 0.90);
}

// Flat open diamond kite facing the upward-looking viewer, gently breathing in the breeze.
fn kitePoint(local: vec3f) -> vec3f {
  let toViewer = normalize(-params.kitePos.xyz);
  let refUp = vec3f(-0.42, 0.0, 0.91);
  let nose = normalize(refUp - toViewer * dot(refUp, toViewer));
  let wing = normalize(cross(nose, toViewer));

  let roll = params.kiteAxes.z;
  let tilt = params.kiteAxes.y * 0.35;
  let lx = local.x * cos(roll) - local.y * sin(roll);
  let ly = local.x * sin(roll) + local.y * cos(roll);
  let lz = local.z + ly * tilt;

  return params.kitePos.xyz + wing * lx + nose * ly + toViewer * lz;
}

fn paintKiteAndTail(p: vec2f, baseColor: vec3f, aa: f32, penWidth: f32) -> vec3f {
  let center = project3D(params.kitePos.xyz);
  if (center.z < 0.05) { return baseColor; }
  if (distance(p, center.xy) > 0.65) { return baseColor; }

  var color = baseColor;

  var tailDist = 100.0;
  var bowDist = 100.0;
  var prev = project3D(nodes[STRING_NODES].xyz);
  for (var i = 1; i < TAIL_NODES; i++) {
    let curr = project3D(nodes[STRING_NODES + i].xyz);
    if (prev.z > 0.05 && curr.z > 0.05) {
      tailDist = min(tailDist, segment(p, prev.xy, curr.xy));
      if (i == 3 || i == 6 || i == 9) {
        let mid = mix(prev.xy, curr.xy, 0.5);
        let dir = normalize(curr.xy - prev.xy + vec2f(0.0001, 0.0));
        let perp = vec2f(-dir.y, dir.x);
        let bowSize = 0.014;
        let a = mid - perp * bowSize - dir * 0.004;
        let b = mid + perp * bowSize + dir * 0.004;
        let c = mid - perp * bowSize + dir * 0.004;
        let d2 = mid + perp * bowSize - dir * 0.004;
        bowDist = min(bowDist, min(segment(p, a, b), segment(p, c, d2)));
        bowDist = min(bowDist, min(segment(p, a, c), segment(p, b, d2)));
      }
    }
    prev = curr;
  }
  color = mix(color, inkColor(), stroke(tailDist, penWidth * 0.52, aa) * 0.88);
  color = mix(color, inkColor(), stroke(bowDist, penWidth * 0.48, aa) * 0.85);

  let top = project3D(kitePoint(vec3f(0.0, 0.24, 0.0))).xy;
  let bottom = project3D(kitePoint(vec3f(0.0, -0.29, 0.0))).xy;
  let left = project3D(kitePoint(vec3f(-0.20, 0.05, 0.015))).xy;
  let right = project3D(kitePoint(vec3f(0.20, 0.05, 0.015))).xy;

  let body = min(triangle(p, top, right, bottom), triangle(p, top, bottom, left));
  let rim = min(
    min(segment(p, top, right), segment(p, right, bottom)),
    min(segment(p, bottom, left), segment(p, left, top))
  );
  let spars = min(segment(p, top, bottom), segment(p, left, right));

  color = mix(color, mix(paperColor(), inkColor(), 0.025), coverage(body, aa));
  color = mix(color, inkColor(), stroke(rim, penWidth * 0.85, aa));
  color = mix(color, inkColor(), stroke(spars, penWidth * 0.58, aa) * 0.85);

  return color;
}

// ============================================================================
// LAYER 3: ORGANIC WATERCOLOR MEADOW GRASS + MARBLES MINI-SCENE
// ============================================================================
// Wide, flattened elliptical bottom boundary (much wider than it is tall).
fn groundBottomEdge(u: f32) -> f32 {
  let nx = (u - 0.5) * 2.0;
  let arc = 1.0 - sqrt(max(0.02, 1.0 - nx * nx * 0.90));
  return 0.960 - 0.082 * arc;
}

// Hair-thin, organically arching botanical ink stroke with continuous taper.
fn fineGrassStroke(
  gp: vec2f,
  base: vec2f,
  height: f32,
  lean: f32,
  bend: f32,
  strokeW: f32,
  phase: f32
) -> f32 {
  let sway = (sin(params.time * 1.25 + phase) + 0.35 * sin(params.time * 2.35 + phase * 1.5)) * 0.009 * params.wind;
  let dx = lean + sway;
  let tip = base + vec2f(dx, -height);
  let ctrl = base + vec2f(dx * bend, -height * 0.65);

  var minVal = 100.0;
  var prev = base;
  for (var s = 1; s <= 4; s++) {
    let t0 = f32(s - 1) / 4.0;
    let t1 = f32(s) / 4.0;
    let omt = 1.0 - t1;
    let curr = omt * omt * base + 2.0 * omt * t1 * ctrl + t1 * t1 * tip;

    let seg = curr - prev;
    let u = clamp(dot(gp - prev, seg) / max(dot(seg, seg), 0.000001), 0.0, 1.0);
    let dist = length(gp - (prev + seg * u));
    let t = mix(t0, t1, u);
    let halfW = strokeW * (1.0 - 0.85 * t);
    minVal = min(minVal, dist - halfW);
    prev = curr;
  }
  return minVal;
}

// Organic wind-swept meadow grass: 3 independently rooted blades per cell guided by a smooth
// wind flow field (no repeated \ | / forks, no robotic parallel //// hatching).
fn organicMeadowInk(
  gp: vec2f,
  foldAspect: f32,
  gaa: f32,
  penW: f32,
  layerOffset: vec2f,
  cellSize: vec2f,
  heightScale: f32,
  alphaScale: f32,
  clearingStrength: f32
) -> f32 {
  let gridPos = (gp + layerOffset) / cellSize;
  let baseCell = floor(gridPos);
  var ink = 0.0;

  for (var cy = -1; cy <= 1; cy++) {
    for (var cx = -1; cx <= 1; cx++) {
      let cell = baseCell + vec2f(f32(cx), f32(cy));
      let cellSeed = hash21(cell + vec2f(17.3, 5.3));

      // Natural clumping pockets + sunlit clearing evaluated at cell center.
      let cellCenter = (cell + vec2f(0.5)) * cellSize - layerOffset;
      let cellU = cellCenter.x / foldAspect + 0.5;
      if (cellU < 0.05 || cellU > 0.97) {
        continue;
      }

      let nx = (cellU - 0.5) * 2.0;
      let rightBank = smoothstep(0.60, 0.96, cellU) * 0.14;
      let bottomGpY = (groundBottomEdge(cellU) - 0.66) / 0.34 - 0.03;
      let topGpY = 0.54 + 0.05 * (nx * nx) - rightBank;
      if (cellCenter.y < topGpY - 0.05 || cellCenter.y > bottomGpY + 0.05) {
        continue;
      }

      let clumpNoise = gradientNoise(ORIGIN, 1, vec3f(cellCenter * 4.2, 1.7), 303u, 31u);
      let clumpMask = smoothstep(-0.4, 0.45, clumpNoise);
      let clearDist = length((cellCenter - vec2f(0.01 * foldAspect, 0.74)) / vec2f(0.26 * foldAspect, 0.13));
      let clearMask = smoothstep(0.55, 1.18, clearDist);
      let keepProb = mix(1.0, clearMask, clearingStrength) * (0.42 + 0.58 * clumpMask);
      if (cellSeed > keepProb * 0.90) {
        continue;
      }

      // Smooth low-frequency wind flow so nearby blades sway & bend organically together.
      let flow = gradientNoise(ORIGIN, 0, vec3f(cellCenter * 1.8, 0.6), 304u, 32u);

      for (var b = 0; b < 3; b++) {
        let fb = f32(b);
        let r1 = hash21(cell + vec2f(1.3 + fb * 5.7, 7.1 + fb * 2.3));
        let r2 = hash21(cell + vec2f(9.7 + fb * 3.1, 2.9 + fb * 8.9));
        let r3 = hash21(cell + vec2f(4.1 + fb * 7.3, 13.7 + fb * 1.7));

        // Independent jittered root inside the cell (never meeting at a single V-point!).
        let root = (cell + vec2f(0.06 + r1 * 0.88, 0.06 + r2 * 0.88)) * cellSize - layerOffset;
        let rootU = root.x / foldAspect + 0.5;
        let localBottom = (groundBottomEdge(rootU) - 0.66) / 0.34 - 0.03;
        let localTop = 0.54 + 0.05 * (((rootU - 0.5) * 2.0) * ((rootU - 0.5) * 2.0)) - smoothstep(0.60, 0.96, rootU) * 0.14;
        if (root.y < localTop || root.y > localBottom) {
          continue;
        }

        // Wide natural height variety: mostly short meadow blades + occasional tall graceful stems.
        let tallAccent = select(1.0, 1.65, r3 > 0.82);
        let rimBoost = 0.72 + 0.44 * (1.0 - smoothstep(localTop, localTop + 0.16, root.y)) + 0.32 * smoothstep(0.66, 0.96, rootU);
        let h = (0.028 + r3 * 0.048) * heightScale * rimBoost * tallAccent;

        // Flow-guided gentle lean with individual blade personality (can arch left or right naturally).
        let lean = (flow * 0.036 + (r1 - 0.44) * 0.055) * heightScale * tallAccent;
        let bend = 0.14 + r2 * 0.28;
        let w = penW * (0.30 + r2 * 0.22);
        let phase = r1 * 12.0 + r2 * 6.0 + fb;

        let d = fineGrassStroke(gp, root, h, lean, bend, w, phase);
        let depthFade = smoothstep(localTop - 0.02, localTop + 0.14, root.y);
        let strokeAlpha = coverage(d, gaa) * alphaScale * (0.34 + r3 * 0.52) * (0.58 + 0.42 * depthFade);
        ink = max(ink, strokeAlpha);
      }
    }
  }
  return ink;
}

// Delicate hand-inked glass marble matching the reference study.
fn paintMarble(
  gp: vec2f,
  center: vec2f,
  radius: f32,
  seed: f32,
  aa: f32,
  penWidth: f32,
  baseColor: vec3f
) -> vec3f {
  if (distance(gp, center) > radius * 2.8) {
    return baseColor;
  }
  var color = baseColor;

  let sh = (gp - (center + vec2f(radius * 0.24, radius * 0.92))) / vec2f(radius * 1.18, radius * 0.28);
  let shadow = exp(-dot(sh, sh) * 2.8);
  color = mix(color, inkColor(), shadow * 0.30);

  let rel = gp - center;
  let dist = length(rel);
  let inside = coverage(dist - radius, aa);

  if (inside > 0.001) {
    let n = rel / max(radius, 0.0001);
    let light = clamp(dot(n, normalize(vec2f(-0.55, -0.68))) * 0.5 + 0.5, 0.0, 1.0);
    let rimShade = smoothstep(0.62, 1.0, length(n)) * 0.16;
    let baseShade = mix(0.20, 0.015, light) + rimShade;

    let angle = seed * 2.35;
    let rot = vec2f(n.x * cos(angle) - n.y * sin(angle), n.x * sin(angle) + n.y * cos(angle));
    let curve1 = rot.y - 0.28 * sin(rot.x * 3.2 + seed);
    let curve2 = rot.y + 0.14 - 0.22 * sin(rot.x * 2.8 + seed + 0.6);
    let innerMask = 1.0 - smoothstep(0.76, 0.96, length(n));
    let ribbonWash = exp(-pow(curve1 / 0.24, 2.0)) * 0.16 * innerMask;
    let ribbonLine1 = (1.0 - smoothstep(0.0, 0.055, abs(curve1))) * 0.34 * innerMask;
    let ribbonLine2 = (1.0 - smoothstep(0.0, 0.045, abs(curve2))) * 0.24 * innerMask;

    var mColor = mix(paperColor(), inkColor(), clamp(baseShade + ribbonWash + max(ribbonLine1, ribbonLine2), 0.0, 0.72));

    let spec1 = length(n - vec2f(-0.36, -0.38)) - 0.17;
    let spec2 = length(n - vec2f(-0.16, -0.52)) - 0.055;
    mColor = mix(mColor, paperColor(), max(coverage(spec1, aa * 1.4 / radius), coverage(spec2, aa * 1.4 / radius)) * 0.94);

    color = mix(color, mColor, inside);
  }

  color = mix(color, inkColor(), stroke(abs(dist - radius), penWidth * 0.40, aa) * 0.85);

  let w1 = fineGrassStroke(gp, center + vec2f(-radius * 1.05, radius * 0.95), radius * 1.12, -radius * 0.72, 0.25, penWidth * 0.34, seed);
  let w2 = fineGrassStroke(gp, center + vec2f(radius * 0.85, radius * 0.95), radius * 0.92, radius * 0.62, 0.28, penWidth * 0.32, seed + 2.1);
  let w3 = fineGrassStroke(gp, center + vec2f(radius * 0.32, radius * 1.02), radius * 0.68, radius * 0.50, 0.22, penWidth * 0.30, seed + 4.3);
  color = mix(color, inkColor(), coverage(min(w1, min(w2, w3)), aa) * 0.56);

  return color;
}

fn paintGroundFold(
  uv: vec2f,
  baseColor: vec3f,
  grain: f32,
  wash: f32,
  gaa: f32,
  penWidth: f32
) -> vec3f {
  if (uv.y < 0.56) {
    return baseColor;
  }

  let bottomY = groundBottomEdge(uv.x);
  let nx = (uv.x - 0.5) * 2.0;
  let rightBankRise = smoothstep(0.58, 0.98, uv.x) * 0.06;
  let topY = 0.815 + 0.022 * (nx * nx) - rightBankRise;

  // Feathered watercolor vignette along the wide flattened elliptical curve (matches Little Pond's dissolve).
  let edgeOrganic = wash * 0.016 + grain * 0.10;
  let bottomDissolve = 1.0 - smoothstep(bottomY - 0.042 + edgeOrganic, bottomY + 0.010 + edgeOrganic, uv.y);
  let sideDissolve = smoothstep(0.02, 0.14, uv.x + wash * 0.025) * smoothstep(1.00, 0.88, uv.x - wash * 0.02);
  let topDissolve = smoothstep(topY - 0.055 + edgeOrganic, topY + 0.040 + edgeOrganic, uv.y);

  let foldAspect = params.aspect * 3.0;
  let gp = vec2f((uv.x - 0.5) * foldAspect, (uv.y - 0.66) / 0.34);
  let gPen = penWidth * 1.05;

  var color = baseColor;

  // 1. Richer pale-gray watercolor meadow ground wash with paper granulation & soft edge pooling.
  let earthN1 = gradientNoise(ORIGIN, 1, vec3f(gp * 2.0, 0.9), 202u, 21u);
  let earthN2 = gradientNoise(ORIGIN, 2, vec3f(gp * 3.4, 1.8), 202u, 22u);
  let pooling = smoothstep(-0.15, 0.55, washDensity(gp * 2.4 + vec2f(3.1, -1.9)));
  let washMask = topDissolve * bottomDissolve * sideDissolve;
  // Slightly lighter sunlit patch in the central marble clearing, darker watercolor rim along the flanks & edge.
  let clearingLight = 1.0 - 0.28 * exp(-dot((gp - vec2f(0.01 * foldAspect, 0.74)) / vec2f(0.28 * foldAspect, 0.16), (gp - vec2f(0.01 * foldAspect, 0.74)) / vec2f(0.28 * foldAspect, 0.16)));
  let meadowPigment = washMask * clearingLight * clamp(0.095 + earthN1 * 0.032 + earthN2 * 0.018 + pooling * 0.045, 0.0, 0.18);
  color = mix(color, inkColor(), meadowPigment);

  // 2. Back meadow layer: pale, airy, multi-directional grass clumps.
  let backGrass = organicMeadowInk(
    gp,
    foldAspect,
    gaa,
    gPen,
    vec2f(0.0, 0.0),
    vec2f(0.058, 0.068),
    0.92,
    0.40,
    0.92
  );
  color = mix(color, inkColor(), backGrass * bottomDissolve);

  // 3. Mid meadow layer: crisp organic grass pockets with left & right arching blades.
  let midGrass = organicMeadowInk(
    gp,
    foldAspect,
    gaa,
    gPen,
    vec2f(0.031, 0.035),
    vec2f(0.074, 0.082),
    1.05,
    0.58,
    0.96
  );
  color = mix(color, inkColor(), midGrass * bottomDissolve);

  // 4. Mini-scene of 5 glass marbles nestled cleanly in the sunlit central clearing:
  color = paintMarble(gp, vec2f(-0.11 * foldAspect, 0.72), 0.048, 0.7, gaa, gPen, color);
  color = paintMarble(gp, vec2f(0.11 * foldAspect, 0.68), 0.034, 4.9, gaa, gPen, color);
  color = paintMarble(gp, vec2f(0.045 * foldAspect, 0.715), 0.036, 1.8, gaa, gPen, color);
  color = paintMarble(gp, vec2f(0.145 * foldAspect, 0.725), 0.035, 3.3, gaa, gPen, color);
  color = paintMarble(gp, vec2f(0.095 * foldAspect, 0.765), 0.038, 2.4, gaa, gPen, color);

  // 5. Crisp foreground meadow wisps along the left & right flanks.
  let frontGrass = organicMeadowInk(
    gp,
    foldAspect,
    gaa,
    gPen,
    vec2f(0.047, 0.017),
    vec2f(0.092, 0.098),
    1.12,
    0.74,
    1.0
  );
  color = mix(color, inkColor(), frontGrass * bottomDissolve);

  return color;
}

fn paintSky(uv: vec2f, pixel: f32) -> vec4f {
  let screen = (uv - vec2f(0.5, 0.41)) * vec2f(params.aspect, -1.0) * 1.87;
  let ray = unproject(screen);
  let wash = cloudInk(ray, uv, params.time * params.wind) * 0.91;
  let sky = mix(paperColor(), inkColor(), wash * (1.0 - smoothstep(0.64, 0.90, uv.y)));
  let tooth = (hash21(floor(uv / pixel)) - 0.5) * 0.032;
  return vec4f(mix(sky + tooth, paperColor(), smoothstep(0.84, 1.0, uv.y)), 1.0);
}

@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
  let pixel = fwidth(uv.y);
  if (params.fixedView == 1u) { return paintSky(uv, pixel); }
  // Upper 2 folds (uv.y in 0..0.67) share the sky-dome aspect ratio; Fold 3 holds the meadow & marbles.
  let skyUv = vec2f(uv.x, uv.y * 1.5);
  let skyAspect = params.aspect * 1.5;
  let screen = vec2f((skyUv.x - 0.5) * skyAspect, 0.5 - skyUv.y) * 2.0;

  let aa = max(fwidth(screen.x), fwidth(screen.y)) * 0.9;
  let gaa = max(fwidth(uv.x) * params.aspect * 3.0, fwidth(uv.y) / 0.34) * 0.9;
  let penVariation = 1.0 + 0.14 * sin(screen.x * 29.0 + screen.y * 19.0) + 0.07 * sin(screen.y * 57.0);
  let penWidth = 0.0028 * params.ink * penVariation;

  let grain = paperGrain(screen * 2.2, aa * 2.2);
  let wash = washDensity(screen * 1.4);

  var color = paperColor();

  // Layer 1: 3D fisheye watercolor clouds across Fold 1 & Fold 2.
  let cloud = cloudWash(screen, uv, grain, wash);
  color = mix(color, inkColor(), cloud);

  // Layer 2: Sweeping kite string, open diamond kite, and vertical weathered right-edge picket fence.
  if (uv.y < 0.74) {
    color = paintString(screen, color, aa, penWidth);
  }
  if (uv.y < 0.48) {
    color = paintKiteAndTail(screen, color, aa, penWidth);
  }
  if (uv.y > 0.25 && uv.y < 0.88) {
    color = paintFenceRail(screen, color, aa, 0.72, penWidth);
    color = paintFenceRail(screen, color, aa, 0.52, penWidth);
    for (var idx = FENCE_PICKETS - 1; idx >= 0; idx--) {
      color = paintPicket(screen, color, aa, idx, penWidth);
    }
    color = paintKnot(screen, color, aa, penWidth);
  }

  // Layer 3: Organic watercolor meadow grass + marbles mini-scene ending in a wide flattened elliptical wash.
  color = paintGroundFold(uv, color, grain, wash, gaa, penWidth);

  // Texture belongs to pigment. Empty pixels stay exactly the warm paper base color.
  let pigmentCoverage = clamp(length(color - paperColor()) * 3.0, 0.0, 1.0);
  return vec4f(clamp(color + grain * pigmentCoverage, vec3f(0.0), vec3f(1.0)), 1.0);
}
