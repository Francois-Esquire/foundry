import { lakeInk } from "./lake.wgsl";
import { paperGrain, washDensity } from "../shaders/illustration/paper.wgsl";

struct Params {
  time: f32,
  aspect: f32,
  height: f32,
  ink: f32,
  ripples: f32,
  boat: vec4f,
  floating: vec4f,
  sailing: vec4f,
  grid: vec4f,
  water: vec4f,
  camera: vec4f,
  limits: vec4f,
  destination: vec2f,
  paper: vec4f,
  brush: vec4f,
  pigmentSpread: f32,
  reflection: vec4f,
}
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> rippleField: array<vec2f>;

fn paperColor() -> vec3f { return params.paper.rgb; }
fn inkColor() -> vec3f {
  let luminance = dot(params.paper.rgb, vec3f(0.2126, 0.7152, 0.0722));
  // Foundry ink (#1c1a17) on light paper, warm paper (#fbf9f4) on dark surfaces.
  return select(vec3f(0.1098, 0.102, 0.0902), vec3f(0.9843, 0.9765, 0.9569), luminance < 0.45);
}

fn cross2(a: vec2f, b: vec2f) -> f32 { return a.x * b.y - a.y * b.x; }
fn segment(p: vec2f, a: vec2f, b: vec2f) -> f32 {
  let d = b - a;
  return length(p - a - d * clamp(dot(p - a, d) / max(dot(d, d), 0.000001), 0.0, 1.0));
}
fn triangle(p: vec2f, a: vec2f, b: vec2f, c: vec2f) -> f32 {
  if (abs(cross2(b - a, c - a)) < 0.000001) { return 100.0; }
  let s = sign(cross2(b - a, c - a));
  let inside = min(min(s * cross2(b - a, p - a), s * cross2(c - b, p - b)), s * cross2(a - c, p - c));
  let d = min(segment(p, a, b), min(segment(p, b, c), segment(p, c, a)));
  return select(d, -d, inside >= 0.0);
}
fn coverage(d: f32, aa: f32) -> f32 { return 1.0 - smoothstep(0.0, aa, d); }
fn stroke(d: f32, width: f32, aa: f32) -> f32 { return coverage(d - width, aa); }

fn gridPosition(p: vec2f) -> vec2f {
  let center = select(0.0, -params.camera.z / params.camera.x, params.water.y > 0.5);
  return ((p - vec2f(0.0, center)) / params.grid.zw + 0.5) * (params.grid.xy - 1.0);
}

fn waterAt(p: vec2f) -> vec4f {
  let size = u32(params.grid.x);
  let cell = params.grid.zw / (params.grid.xy - 1.0);
  let uv = clamp(gridPosition(p), vec2f(0.0), params.grid.xy - 1.001);
  let base = vec2u(floor(uv));
  let f = fract(uv);
  let i = base.y * size + base.x;
  let a = rippleField[i];
  let b = rippleField[i + 1u];
  let c = rippleField[i + size];
  let d = rippleField[i + size + 1u];
  let value = mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
  let gradient = vec2f(mix(b.x - a.x, d.x - c.x, f.y), mix(c.x - a.x, d.x - b.x, f.x)) / cell;
  return vec4f(value.x, gradient, value.y);
}
// Centered shading normals stay continuous across the simulation cells.
// Picking and buoyancy retain the exact bilinear surface and its derivatives.
fn waterShading(p: vec2f) -> vec4f {
  let cell = params.grid.zw / (params.grid.xy - 1.0);
  let center = waterAt(p).x;
  let left = waterAt(p - vec2f(cell.x, 0.0)).x;
  let right = waterAt(p + vec2f(cell.x, 0.0)).x;
  let above = waterAt(p - vec2f(0.0, cell.y)).x;
  let below = waterAt(p + vec2f(0.0, cell.y)).x;
  let curvature = (left + right - 2.0 * center) / (cell.x * cell.x)
      + (above + below - 2.0 * center) / (cell.y * cell.y);
  return vec4f(center, vec2f(right - left, below - above) / (2.0 * cell), curvature);
}

// Reconstruct smooth pressure contours between the simulator's samples.
// A cubic B-spline damps sub-cell ripples without squaring off the crests.
fn cubicWeights(t: f32) -> vec4f {
  let s = 1.0 - t;
  return vec4f(s*s*s, 4.0 - 6.0*t*t + 3.0*t*t*t,
      4.0 - 6.0*s*s + 3.0*s*s*s, t*t*t) / 6.0;
}

fn disturbance(p: vec2f) -> f32 {
  let size = u32(params.grid.x);
  let uv = clamp(gridPosition(p), vec2f(1.0), params.grid.xy - 2.001);
  let base = vec2u(uv) - 1u;
  let wx = cubicWeights(fract(uv.x));
  let wz = cubicWeights(fract(uv.y));
  var result = 0.0;
  for (var row = 0u; row < 4u; row++) {
    let i = (base.y + row) * size + base.x;
    let samples = vec4f(rippleField[i].y, rippleField[i+1u].y, rippleField[i+2u].y, rippleField[i+3u].y);
    result += dot(samples, wx) * wz[row];
  }
  return result;
}

// Rigid hull orientation comes entirely from the four buoyancy supports.
fn project(v: vec3f, reflection: bool) -> vec2f {
  let h = params.boat.z;
  let pitch = params.floating.y;
  let roll = params.floating.z;
  let rolledY = v.y * cos(roll) - v.z * sin(roll);
  let z = v.z * cos(roll) + v.y * sin(roll);
  let x = v.x * cos(pitch) - rolledY * sin(pitch);
  var y = v.x * sin(pitch) + rolledY * cos(pitch) + params.floating.x;
  let world = vec2f(x * cos(h) - z * sin(h), x * sin(h) + z * cos(h)) + params.boat.xy;
  // Clip the submerged hull against the actual wave, leaving an ink waterline.
  if (v.y < 0.0 || reflection) {
    let level = waterAt(world).x;
    if (v.y < 0.0) { y = max(y, level + 0.004); }
    if (reflection) { y = 2.0 * level - y; }
  }
  return vec2f(world.x, world.y * params.camera.x - params.camera.y * y + params.camera.z);
}
const HULL_SEGMENTS = 32;

fn hullPoint(angle: f32, lower: bool) -> vec3f {
  let c = cos(angle);
  let width = 0.25 * (1.0 - 0.3 * c);
  let scale = select(1.0, 0.78, lower);
  // A slight sheer lifts the ends without changing the toy's broad, simple form.
  let sheer = 0.025 * pow(abs(c), 4.0) + 0.012 * max(c, 0.0);
  return vec3f(c * 0.65 * scale, select(0.19 + sheer, -0.12, lower), sin(angle) * width * scale);
}
fn sailPoint(u: f32, v: f32) -> vec3f {
  let fill = params.sailing.w;
  let angle = params.sailing.x * (1.0 - v * 0.22);
  let slack = 1.0 - abs(fill);
  // Fixed corners and a full cloth belly. Only the free edge flutters;
  // a loaded sail is taut, while a tack briefly shakes the tension out.
  let flutter = (sin(params.time * 11.0 - v * 13.0) + 0.4 * sin(params.time * 17.0 + u * 19.0))
      * (0.008 + slack * 0.055 + min(abs(params.sailing.z), 1.0) * 0.025) * u * v * 4.0;
  let belly = 27.0 * u * v * max(0.0, 1.0 - u - v) * fill * 0.20;
  let camber = belly + flutter * select(1.0, 0.35, params.water.y > 0.5);
  return vec3f(0.08 - u * 0.88 * cos(angle) - camber * sin(angle),
      0.32 + v * 1.22, -u * 0.88 * sin(angle) + camber * cos(angle));
}

fn paintBoat(p: vec2f, base: vec3f, aa: f32, reflection: bool) -> vec3f {
  var color = base;
  let localPaper = p - vec2f(params.boat.x, params.boat.y * params.camera.x);
  let width = 0.0075 * params.ink * (1.0 + 0.16 * sin(localPaper.x * 31.0 + localPaper.y * 17.0) + 0.08 * sin(localPaper.y * 63.0));
  // Project the whole closed shell, then paint its union once. A heading-only
  // face test dropped tapered bow/stern panels during turns and ignored heel.
  // The deck covers the back faces; no visible side changes abruptly at a cutoff.
  var hull = 100.0;
  var waterline = 100.0;
  for (var i = 0; i < HULL_SEGMENTS; i++) {
    let a = f32(i) * 6.283185 / f32(HULL_SEGMENTS);
    let b = f32(i + 1) * 6.283185 / f32(HULL_SEGMENTS);
    let a0 = project(hullPoint(a, false), reflection);
    let a1 = project(hullPoint(a, true), reflection);
    let b0 = project(hullPoint(b, false), reflection);
    let b1 = project(hullPoint(b, true), reflection);
    hull = min(hull, min(triangle(p, a0, a1, b1), triangle(p, a0, b1, b0)));
    waterline = min(waterline, segment(p, a1, b1));
  }
  // Only the exposed lower silhouette gets a wet edge. Back-side segments
  // buried inside the shell must not draw across the visible hull.
  let exposed = smoothstep(-0.035, -0.008, hull);
  let wetWidth = 0.018 + params.reflection.z * 0.035;
  let wetEdge = exp(-pow(waterline / wetWidth, 2.0)) * exposed * params.reflection.z;
  color = mix(color, inkColor(), wetEdge * 0.18);
  color = mix(color, mix(inkColor(), paperColor(), 0.075), coverage(hull, aa) * (1.0 - wetEdge * 0.32));
  // A narrow pale lip beside the pooled ink suggests the surface bending
  // against the hull. Both bands follow the actual clipped wave intersection.
  let lip = exp(-pow(waterline / (0.009 + aa), 2.0)) * exposed;
  color = mix(color, paperColor(), lip * params.reflection.z * 0.28);
  var deck = 100.0;
  var rim = 100.0;
  let center = project(vec3f(0.0, 0.19, 0.0), reflection);
  for (var i = 0; i < HULL_SEGMENTS; i++) {
    let a = project(hullPoint(f32(i) * 6.283185 / f32(HULL_SEGMENTS), false), reflection);
    let b = project(hullPoint(f32(i + 1) * 6.283185 / f32(HULL_SEGMENTS), false), reflection);
    deck = min(deck, triangle(p, center, a, b));
    rim = min(rim, segment(p, a, b));
  }
  color = mix(color, mix(paperColor(), inkColor(), 0.09), coverage(deck, aa));
  color = mix(color, inkColor(), stroke(rim, width * 1.15, aa));
  let deckLine = segment(p, project(vec3f(-0.45, 0.20, 0.0), reflection), project(vec3f(0.53, 0.20, 0.0), reflection));
  color = mix(color, inkColor(), stroke(deckLine, width * 0.35, aa) * 0.25);
  // Unite the cloth panels before drawing the silhouette. Painting each hem
  // between panel fills let later panels erase it when the sail turned edge-on.
  var sail = 100.0;
  for (var i = 0; i < 10; i++) {
    let u0 = f32(i) / 10.0;
    let u1 = f32(i + 1) / 10.0;
    for (var row = 0; row < 2; row++) {
      let v0 = f32(row) * 0.5;
      let v1 = f32(row + 1) * 0.5;
      let a = project(sailPoint(u0, (1.0 - u0) * v0), reflection);
      let b = project(sailPoint(u1, (1.0 - u1) * v0), reflection);
      let c = project(sailPoint(u1, (1.0 - u1) * v1), reflection);
      let d = project(sailPoint(u0, (1.0 - u0) * v1), reflection);
      sail = min(sail, min(triangle(p, a, b, c), triangle(p, a, c, d)));
    }
  }
  let foot = project(sailPoint(0.0, 0.0), reflection);
  let peak = project(sailPoint(0.0, 1.0), reflection);
  let rise = clamp(dot(p - foot, peak - foot) / max(dot(peak - foot, peak - foot), 0.001), 0.0, 1.0);
  let clothShade = 0.018 + (1.0 - rise) * abs(params.sailing.w) * 0.04;
  color = mix(color, inkColor(), coverage(sail - width * 1.3, aa));
  color = mix(color, mix(paperColor(), inkColor(), clothShade), coverage(sail, aa));
  if (params.water.y > 0.5) {
    let seam = min(
      segment(p, project(sailPoint(0.0, 0.18), false), project(sailPoint(0.82, 0.18), false)),
      segment(p, project(sailPoint(0.0, 0.52), false), project(sailPoint(0.48, 0.52), false))
    );
    color = mix(color, inkColor(), stroke(seam, width * 0.22, aa) * 0.30 * coverage(sail, aa));
  }
  let boom = segment(p, project(sailPoint(0.0, 0.0), reflection), project(sailPoint(1.0, 0.0), reflection));
  color = mix(color, inkColor(), stroke(boom, width * 0.85, aa));
  let jibA = project(vec3f(0.15, 1.42, 0.01), reflection);
  let jibB = project(vec3f(0.16, 0.35, 0.01), reflection);
  let jibC = project(vec3f(0.59, 0.29, 0.07 + params.sailing.w * 0.10), reflection);
  let jib = triangle(p, jibA, jibB, jibC);
  color = mix(color, mix(paperColor(), inkColor(), 0.04), coverage(jib, aa));
  color = mix(color, inkColor(), stroke(abs(jib), width * 0.65, aa));
  if (params.water.y > 0.5) {
    let pennant = project(vec3f(0.08, 1.63, 0.0), false);
    let tip = pennant + vec2f(-0.23, 0.04 + sin(params.time * 4.2) * 0.018);
    color = mix(color, inkColor(), coverage(triangle(p, pennant, tip, pennant + vec2f(0.0, 0.089)), aa));
  }
  let mast = segment(p, project(vec3f(0.08, 0.18, 0.0), reflection), project(vec3f(0.08, 1.64, 0.0), reflection));
  color = mix(color, inkColor(), stroke(mast, width * 1.35, aa));
  return color;
}

// A filled silhouette gives the reflection a pale wash rather than a second
// ink drawing. Measure only the outer edges, so softened mesh joins stay hidden.
fn reflectionDistance(p: vec2f) -> f32 {
  var deckInside = 100.0;
  var deckEdge = 100.0;
  let center = project(vec3f(0.0, 0.19, 0.0), true);
  for (var i = 0; i < HULL_SEGMENTS; i++) {
    let a = project(hullPoint(f32(i) * 6.283185 / f32(HULL_SEGMENTS), false), true);
    let b = project(hullPoint(f32(i + 1) * 6.283185 / f32(HULL_SEGMENTS), false), true);
    deckInside = min(deckInside, triangle(p, center, a, b));
    deckEdge = min(deckEdge, segment(p, a, b));
  }
  var sailInside = 100.0;
  var sailEdge = segment(p, project(sailPoint(0.0, 0.0), true), project(sailPoint(0.0, 1.0), true));
  for (var i = 0; i < 10; i++) {
    let u0 = f32(i) / 10.0;
    let u1 = f32(i + 1) / 10.0;
    let a = project(sailPoint(u0, 0.0), true);
    let b = project(sailPoint(u1, 0.0), true);
    let c = project(sailPoint(u1, 1.0 - u1), true);
    let d = project(sailPoint(u0, 1.0 - u0), true);
    sailInside = min(sailInside, min(triangle(p, a, b, c), triangle(p, a, c, d)));
    sailEdge = min(sailEdge, min(segment(p, a, b), segment(p, c, d)));
  }
  let jib = triangle(p, project(vec3f(0.15, 1.42, 0.01), true),
      project(vec3f(0.16, 0.35, 0.01), true),
      project(vec3f(0.59, 0.29, 0.07 + params.sailing.w * 0.10), true));
  return min(jib, min(select(deckEdge, -deckEdge, deckInside <= 0.0),
      select(sailEdge, -sailEdge, sailInside <= 0.0)));
}

@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
  let p = (uv - 0.5) * vec2f(params.aspect, 1.0) * params.height;
  let aa = max(fwidth(p.x), fwidth(p.y)) * 0.85;
  let flatZ = (p.y - params.camera.z) / params.camera.x;
  var ground = vec2f(p.x, flatZ);
  // Intersect the camera ray with the displaced water, rather than a flat plane.
  for (var i = 0; i < 5; i++) {
    let w = waterAt(ground);
    ground.y -= (params.camera.x * (ground.y - flatZ) - params.camera.y * w.x)
        / max(0.2, params.camera.x - params.camera.y * w.z);
  }
  let surface = waterShading(ground);
  let angle = atan2(ground.y, ground.x);
  let radius = length(ground);
  let pondEdge = radius - (params.water.x + 0.07 * sin(angle * 5.0) + 0.045 * sin(angle * 9.0 + 1.0));
  let edge = select(pondEdge, -1.0, params.water.y > 0.5);
  let grain = paperGrain(p, aa / 0.85);
  let wash = washDensity(p);
  var color = paperColor();
  // Fade pigment, not a filled lake: the bare page has no shoreline or tint.
  // Static paper variation breaks up the dissolve without making its edge boil.
  let fade = smoothstep(0.0, params.brush.y, -pondEdge * (1.0 + wash * 0.3));
  let bank = 0.17 + 0.11 * pow(abs(uv.x * 2.0 - 1.0), 4.0);
  let margin = smoothstep(bank, bank + 0.08, uv.y);
  let waterMask = select(fade, margin, params.water.y > 0.5);
  var parkInk = 0.0;
  if (params.water.y > 0.5) {
    parkInk = lakeInk(ground, params.time, surface, disturbance(ground), wash, aa);
  }
  if (edge < 0.0) {
    let contrast = params.brush.x;
    if (params.water.y > 0.5) {
      color = mix(color, inkColor(), parkInk);
    } else {
      // Watercolor spreads farther through wetter patches of paper. Keep this
      // variation fixed to the page so it does not sparkle as the water moves.
      let wetness = smoothstep(-0.35, 0.35, washDensity(p * 2.4 + vec2f(7.1, -3.8)));
      let spread = mix(0.028, 0.095, wetness) * params.pigmentSpread;
      let feather = mix(6.0, 1.2, params.brush.w);
      let slope = max(length(surface.yz), 0.055);
      // Convert height contours to approximate distances along the water before
      // feathering. This keeps steep waves from turning into hairline strokes.
      let crestDistance = abs(surface.x - 0.038 * params.ripples) / slope;
      let contourDistance = abs(surface.x + 0.022 * params.ripples) / slope;
      let crestWash = exp(-pow(crestDistance / spread, feather));
      let contourWash = exp(-pow(contourDistance / (spread * 1.25), feather));
      let pigmentBloom = exp(-pow(crestDistance / (spread * 2.8), 2.0));
      let crestFace = smoothstep(0.005, 0.12, -surface.z);
      let contourFace = smoothstep(0.015, 0.14, surface.z);
      let waveFace = smoothstep(0.035, 0.25, surface.y * 0.7 + surface.z);
      let faceWash = waveFace * (0.065 + wetness * 0.035);
      let granulation = clamp(0.92 + wash * 0.18 + grain * 4.0, 0.7, 1.0);
      // Curved crests collect pigment regardless of whether wind, the hull,
      // or a click created them. There is no separate painted wake layer.
      let crestPooling = smoothstep(0.4, 1.6, -surface.w) * 0.08;
      let pigment = (faceWash + (crestWash * 0.19 + pigmentBloom * 0.045) * crestFace
          + contourWash * contourFace * 0.16 + crestPooling) * contrast * granulation;
      color = mix(color, inkColor(), clamp(pigment, 0.0, 0.88) * params.brush.z);
    }
    var reflected = p + vec2f(surface.y * 0.45, surface.z * 0.25);
    var shimmer = 0.80 + 0.20 * sin(ground.y * 18.0 + surface.z * 8.0 + surface.x * 25.0);
    if (params.water.y > 0.5) {
      // Small cross waves shear and fragment the reflected mast. They stay
      // in water coordinates, including while the boat turns or stops.
      let facet = ground + vec2f(surface.x, surface.x * 0.42);
      let drift = washDensity(facet * vec2f(1.5, 6.0) - vec2f(0.1, 0.62) * params.time);
      let riffle = washDensity(facet * vec2f(3.4, 14.0) + vec2f(0.2, 1.3) * params.time);
      reflected += vec2f(drift * 0.49 + riffle * 0.18, riffle * 0.19) + surface.yz * 0.52;
      shimmer = 0.10 + 1.12 * smoothstep(-0.15, 0.24, drift - riffle + surface.z);
    } else {
      let offset = ground - params.boat.xy + surface.yz * 0.25;
      let heading = params.boat.z;
      let local = vec2f(dot(offset, vec2f(cos(heading), sin(heading))),
          dot(offset, vec2f(-sin(heading), cos(heading))));
      let nearHull = exp(-pow(local.x / 1.15, 4.0) - pow(local.y / 0.55, 4.0));
      let contactSlope = smoothstep(0.015, 0.16, length(surface.yz));
      let contactCurve = smoothstep(0.1, 1.4, abs(surface.w));
      color = mix(color, inkColor(), nearHull * contactSlope * (0.05 + contactCurve * 0.12) * params.brush.z * contrast);
      let shadowPoint = local / vec2f(0.62, 0.24);
      let shadow = exp(-dot(shadowPoint, shadowPoint) * 1.6);
      color = mix(color, inkColor(), shadow * params.reflection.x * 0.75);
    }
    if (distance(p, vec2f(params.boat.x, params.boat.y * params.camera.x + 0.85)) < 1.9) {
      let waterline = project(vec3f(0.0, 0.0, 0.0), true);
      let reach = max(0.0, reflected.y - waterline.y);
      let fade = 1.0 - smoothstep(0.10, 1.35, reach);
      let blur = aa * 1.5 + (0.016 + reach * 0.085) * params.reflection.y;
      let silhouette = 1.0 - smoothstep(-blur, blur, reflectionDistance(reflected));
      let reflectionWash = silhouette * fade * shimmer * (0.9 + wash * 0.15);
      color = mix(color, inkColor(), reflectionWash * params.reflection.x);
    }
  }
  color = mix(paperColor(), color, waterMask);
  if (distance(p, vec2f(params.boat.x, params.boat.y * params.camera.x - 0.2)) < 1.7) {
    color = paintBoat(p, color, aa, false);
  }
  if (params.water.z > 0.5) {
    let lo = vec2f(params.limits.x, params.limits.z);
    let hi = vec2f(params.limits.y, params.limits.w);
    let box = max(lo - ground, ground - hi);
    let insideBox = max(box.x, box.y);
    let inner = select(radius - params.water.w, insideBox, params.water.y > 0.5);
    let screenEdge = max(abs(p.x) - params.aspect * params.height * 0.5 + aa * 3.0,
        abs(p.y) - params.height * 0.5 + aa * 3.0);
    let outer = select(pondEdge, screenEdge, params.water.y > 0.5);
    let amber = vec3f(0.72, 0.39, 0.12);
    let blue = vec3f(0.12, 0.40, 0.64);
    color = mix(color, amber, select(0.0, 0.07, inner > 0.0 && outer < 0.0));
    let dash = smoothstep(-0.3, 0.2, sin((ground.x + ground.y) * 24.0));
    color = mix(color, blue, stroke(abs(inner), 0.012, aa) * (0.35 + dash * 0.65));
    color = mix(color, amber, stroke(abs(outer), 0.016, aa) * 0.8);
    let goal = ground - params.destination.xy;
    let crosshair = min(segment(goal, vec2f(-0.07, 0.0), vec2f(0.07, 0.0)),
        segment(goal, vec2f(0.0, -0.07), vec2f(0.0, 0.07)));
    color = mix(color, blue, stroke(crosshair, 0.009, aa));
  }
  // Texture belongs to pigment. Empty pixels stay exactly the chosen base color.
  let pigmentCoverage = clamp(length(color - paperColor()) * 3.0, 0.0, 1.0);
  return vec4f(clamp(color + grain * pigmentCoverage, vec3f(0.0), vec3f(1.0)), 1.0);
}
