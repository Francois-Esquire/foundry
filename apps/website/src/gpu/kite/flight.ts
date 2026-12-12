import type { Vec3 } from "./camera";
import { createTether } from "./tether";

type Point = Pick<Vec3, "x" | "y">;
type Grip = Point & { line: boolean; start: Vec3; startPoint: Point };

const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value));
const origin = () => ({ x: 0, y: 0, z: 0 });
const nearestDepth = 0.75;
const pair = ({ x, y }: Point) => `${x.toFixed(2)},${y.toFixed(2)}`;
const middle = (a: Point, b: Point) => ({
  x: (a.x + b.x) / 2,
  y: (a.y + b.y) / 2,
});

// Camera space, with a focal length of one scene height. The ground is a
// separate illustration. Its knot is at (1187, 115) on the 1440 × 450 plate.
export function createFlight(width: number, height: number, bank: Point) {
  const narrow = width <= 740;
  const scale = Math.min(height, width * (narrow ? 0.93 : 0.79));
  const size = clamp(scale * 0.056, 30, 58) / scale;
  const knot = {
    x: width - (253 * bank.x) / 1440,
    y: height - (335 * bank.y) / 450,
  };
  const home = {
    x: width * (narrow ? 0.56 : 0.737),
    y: Math.max(narrow ? 109 : 106, height * (narrow ? 0.244 : 0.147)),
  };
  const pos = { x: 0, y: 0, z: 1 };
  const vel = origin();
  const tail = Array.from({ length: 17 }, origin);
  const segment = size * 0.153;
  const tether = createTether(clamp(scale * 0.085, 42, 78));
  let time = 0;
  let roll = -1.08;
  let grip: Grip | undefined;
  let tension = 0;
  const screen = (p: Vec3) => ({
    x: home.x + (scale * p.x) / p.z,
    y: home.y + (scale * p.y) / p.z,
  });

  const limitX = (width * (narrow ? 0.11 : 0.577) - home.x) / scale;
  const limitY = (clamp(width * 0.061, 72, 90) - home.y) / scale + size * 0.52;
  function destination(moving: boolean) {
    const gust = Math.sin(time * 0.63) * 0.03 + Math.sin(time * 1.39) * 0.009;
    const drift = moving ? 0.42 / scale : 0;
    let x = gust + tether.displacement.x * drift;
    let y =
      0.014 * Math.sin(time * 1.01) -
      gust * 0.18 +
      tether.displacement.y * drift;
    let z = 1 + 0.053 * Math.sin(time * 0.79);
    if (grip) {
      const strength = grip.line ? 0.74 : 1;
      x = grip.start.x + (grip.x * strength) / scale;
      y = grip.start.y + (grip.y * strength) / scale;
      const pull = Math.min(0.2, Math.hypot(grip.x, grip.y) / scale);
      z = Math.max(nearestDepth, grip.start.z - pull);
    }
    return {
      x: clamp(x, limitX, (width * 0.91 - home.x) / scale) * z,
      y: clamp(y, limitY, (knot.y - home.y) / scale - 0.095) * z,
      z,
    };
  }

  function advance(dt: number, moving: boolean) {
    time += moving ? dt : 0;
    const target = destination(moving);
    const stiffness = grip ? 165 : 23;
    const damping = grip ? 23 : 4.65;
    for (const axis of ["x", "y", "z"] as const) {
      vel[axis] +=
        ((target[axis] - pos[axis]) * stiffness - vel[axis] * damping) * dt;
      pos[axis] = moving ? pos[axis] + vel[axis] * dt : target[axis];
    }
    // A tug can carry the spring past its target, even between grabs.
    pos.z = clamp(pos.z, nearestDepth, 1.25);
    pos.x = clamp(
      pos.x,
      limitX * pos.z,
      ((width * 0.93 - home.x) * pos.z) / scale
    );
    pos.y = clamp(
      pos.y,
      limitY * pos.z,
      ((knot.y - home.y) * pos.z) / scale - 0.058
    );
    const tilt =
      -1.08 + 0.16 * Math.sin(time * 1.31) - clamp(vel.x * 1.1, -0.73, 0.73);
    roll += (tilt - roll) * (1 - Math.exp(-dt * 7));
    const pull = grip ? Math.hypot(grip.x, grip.y) / scale : 0;
    const taut = Math.min(0.75, pull * 2.4);
    tension += (taut - tension) * (moving ? 1 - Math.exp(-dt * 6) : 1);
  }

  function draw(dt: number) {
    const yaw = 0.26 * Math.sin(time * 0.96) + clamp(vel.x * 0.84, -0.88, 0.88);
    const pitch =
      0.22 + 0.14 * Math.sin(time * 1.63) + clamp(vel.y, -0.55, 0.55);
    const c = Math.cos(roll),
      s = Math.sin(roll);
    // Rotate the bowed cross spar and bridle about the spine, then project.
    function local(u: number, v: number, depth = 0) {
      const z = depth + v * Math.sin(pitch);
      const x = u * Math.cos(yaw) + z * Math.sin(yaw);
      const y = v * Math.cos(pitch);
      return {
        x: pos.x + x * c + y * s,
        y: pos.y + y * c - x * s,
        z: pos.z + z * Math.cos(yaw) - u * Math.sin(yaw),
      };
    }
    const point = (u: number, v: number, d = 0) =>
      pair(screen(local(u * size, v * size, d * size)));
    const top = point(0, -0.46),
      left = point(-0.45, -0.09, 0.1),
      right = point(0.45, -0.09, 0.1);
    const spar = point(0, -0.13, -0.04);
    const foot = local(0, 0.62 * size);
    const bottom = pair(screen(foot));
    const bridle = screen(local(0, 0.18 * size, -0.2 * size));
    const rise = knot.y - bridle.y;
    const bow =
      Math.min(width * (narrow ? 0.3 : 0.19), rise * 0.69) *
      (1 - tension) *
      (1 + 0.09 * Math.sin(1.3 * time));
    const taut = (knot.x - bridle.x) * tension;
    const bend = {
      x: bridle.x + taut * 0.22 - bow,
      y: bridle.y + rise * 0.22,
    };
    const turn = {
      x: knot.x - taut * 0.53 - bow * 0.97,
      y: knot.y - rise * 0.53,
    };
    const string = tether.draw([bridle, bend, turn, knot], dt);

    tail[0] = foot;
    let ribbon = `M${bottom}`,
      bows = "";
    for (let i = 1; i < tail.length; i += 1) {
      const prev = tail[i - 1],
        node = tail[i];
      const wave = Math.sin(time * 3.35 - i * 0.5);
      if (dt === 0) {
        node.x = prev.x - segment;
        node.y = prev.y + segment * (0.07 - i * 0.056);
        node.z = prev.z;
      } else {
        node.x -= dt * (0.21 + wave * 0.035);
        node.y += dt * (0.025 - i * 0.012 + 0.06 * wave);
        node.z += dt * wave * 0.036;
      }
      const dx = node.x - prev.x,
        dy = node.y - prev.y,
        dz = node.z - prev.z;
      const k = segment / Math.max(0.000_01, Math.hypot(dx, dy, dz));
      node.x = prev.x + dx * k;
      node.y = prev.y + dy * k;
      node.z = prev.z + dz * k;
      const a = screen(prev),
        b = screen(node);
      ribbon += ` Q${pair(a)} ${pair(middle(a, b))}`;
      if (i % 5 === 2) {
        const u = (b.x - a.x) * 0.93,
          v = (b.y - a.y) * 0.93;
        const wing = (sign: number) =>
          `M${pair(b)} l${sign * v - u * 0.37},${-sign * u - v * 0.37} q${u * 0.36 - sign * v * 0.42},${v * 0.36 + sign * u * 0.42} ${0.72 * u},${0.72 * v}Z`;
        bows += wing(1) + wing(-1);
      }
    }
    return {
      bows,
      center: screen(pos),
      frame: `M${top} L${bottom} M${left} Q${spar} ${right} M${spar} L${pair(bridle)} ${point(0, 0.43)}`,
      panels: `M${top}L${right} ${spar}Z M${left}L${spar} ${bottom}Z`,
      ribbon,
      sail: `M${top} Q${point(0.21, -0.23)} ${right} Q${point(0.18, 0.24)} ${bottom} Q${point(-0.21, 0.29)} ${left} Q${point(-0.22, -0.24)} ${top}Z`,
      string,
    };
  }

  return {
    advance,
    draw,
    grab(point: Point, line: boolean) {
      if (line) {
        tether.grab(point);
      } else {
        tether.release();
      }
      grip = {
        line,
        start: { x: pos.x / pos.z, y: pos.y / pos.z, z: pos.z },
        startPoint: point,
        x: 0,
        y: 0,
      };
    },
    hover: tether.move,
    pull(point: Point) {
      if (grip) {
        if (grip.line) {
          tether.move(point);
        }
        grip.x = point.x - grip.startPoint.x;
        grip.y = point.y - grip.startPoint.y;
      }
    },
    release() {
      grip = undefined;
      tether.release();
    },
    shift() {
      const offset = pos.y > 0.04 ? 0 : 0.1;
      Object.assign(pos, { x: -offset, y: offset, z: 1 - offset });
      Object.assign(vel, origin());
      tension = offset > 0 ? 0.36 : 0;
    },
    tug() {
      vel.x = pos.x < -0.045 ? 0.96 : -0.96;
      vel.y = 0.79;
      vel.z = -0.91;
    },
  };
}
