import type { Vec3 } from "./camera";

type Point = Pick<Vec3, "x" | "y">;
type Grip = Point & { line: boolean; start: Point; startPoint: Point };

const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value));
const origin = () => ({ x: 0, y: 0, z: 0 });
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
  const knot = {
    x: width - (253 * bank.x) / 1440,
    y: height - (335 * bank.y) / 450,
  };
  const home = {
    x: width * (narrow ? 0.375 : 0.712),
    y: height * (narrow ? 0.309 : 0.202),
  };
  const pos = { x: 0, y: 0, z: 1 };
  const vel = origin();
  const tail = Array.from({ length: 19 }, (_, i) => ({
    x: i * 0.007,
    y: 0.06 + i * 0.006,
    z: 1,
  }));
  let time = 0;
  let roll = 0.36;
  let grip: Grip | undefined;
  let tension = 0;
  const screen = (p: Vec3) => ({
    x: home.x + (scale * p.x) / p.z,
    y: home.y + (scale * p.y) / p.z,
  });

  const limitX = (width * (narrow ? 0.11 : 0.577) - home.x) / scale;
  const limitY = ((narrow ? 71 : 0.105 * height) - home.y) / scale + 0.048;
  function destination() {
    const gust = Math.sin(time * 0.63) * 0.04 + Math.sin(time * 1.39) * 0.013;
    let x = gust;
    let y = 0.019 * Math.sin(time * 1.01) - gust * 0.2;
    let z = 1 + 0.053 * Math.sin(time * 0.79);
    if (grip) {
      const strength = grip.line ? 0.74 : 1;
      x = grip.start.x + (grip.x * strength) / scale;
      y = grip.start.y + (grip.y * strength) / scale;
      z = 1 - Math.min(0.2, Math.hypot(grip.x, grip.y) / scale);
    }
    return {
      x: clamp(x, limitX, (width * 0.91 - home.x) / scale) * z,
      y: clamp(y, limitY, (knot.y - home.y) / scale - 0.095) * z,
      z,
    };
  }

  function advance(dt: number, moving: boolean) {
    time += moving ? dt : 0;
    const target = destination();
    const stiffness = grip ? 165 : 23;
    const damping = grip ? 23 : 4.65;
    for (const axis of ["x", "y", "z"] as const) {
      vel[axis] +=
        ((target[axis] - pos[axis]) * stiffness - vel[axis] * damping) * dt;
      pos[axis] = moving ? pos[axis] + vel[axis] * dt : target[axis];
    }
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
      0.36 + 0.12 * Math.sin(time * 1.31) - clamp(vel.x * 1.1, -0.73, 0.73);
    roll += (tilt - roll) * (1 - Math.exp(-dt * 7));
    tension = grip ? 1 : tension * Math.exp(-dt * 2.8);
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
    const point = (u: number, v: number, d = 0) => pair(screen(local(u, v, d)));
    const top = point(0, -0.05),
      left = point(-0.047, -0.013, 0.015),
      right = point(0.047, -0.013, 0.015);
    const spar = point(0, -0.018, -0.006);
    const foot = local(0, 0.067);
    const bottom = pair(screen(foot));
    const bridle = screen(local(0, 0.013, -0.038));
    const center = middle(bridle, knot);
    const bow =
      0.076 * scale * (1 - tension) * (1 + 0.2 * Math.sin(1.3 * time));
    const hand = grip?.line
      ? { x: grip.startPoint.x + grip.x, y: grip.startPoint.y + grip.y }
      : undefined;
    const string = hand
      ? `M${pair(bridle)} L${pair(hand)} ${pair(knot)}`
      : `M${pair(bridle)} Q${pair({ x: center.x - bow * 2, y: center.y + bow * 0.7 })} ${pair(knot)}`;

    tail[0] = foot;
    let ribbon = `M${bottom}`,
      bows = "";
    for (let i = 1; i < tail.length; i += 1) {
      const prev = tail[i - 1],
        node = tail[i];
      const wave = Math.sin(time * 3.8 - i * 0.57);
      node.x += dt * (0.16 + wave * 0.04);
      node.y += dt * (0.113 + Math.cos(time * 2.65 - i * 0.43) * 0.113);
      node.z += dt * wave * 0.055;
      const dx = node.x - prev.x,
        dy = node.y - prev.y,
        dz = node.z - prev.z;
      const k = 0.009 / Math.max(0.000_01, Math.hypot(dx, dy, dz));
      node.x = prev.x + dx * k;
      node.y = prev.y + dy * k;
      node.z = prev.z + dz * k;
      const a = screen(prev),
        b = screen(node);
      ribbon += ` Q${pair(a)} ${pair(middle(a, b))}`;
      if (i % 5 === 3) {
        const u = (b.x - a.x) * 0.94,
          v = (b.y - a.y) * 0.94;
        const wing = (sign: number) =>
          `M${pair(b)} l${sign * v - u * 0.43},${-sign * u - v * 0.43} l${0.86 * u},${0.86 * v}Z`;
        bows += wing(1) + wing(-1);
      }
    }
    return {
      bows,
      center: screen(pos),
      frame: `M${top} L${bottom} M${left} L${spar} ${right} M${spar} L${pair(bridle)} ${point(0, 0.044)}`,
      panels: `M${top}L${right} ${spar}Z M${left}L${spar} ${bottom}Z`,
      ribbon,
      sail: `M${top} L${right} ${bottom} ${left}Z`,
      string,
    };
  }

  return {
    advance,
    draw,
    grab(point: Point, line: boolean) {
      grip = {
        line,
        start: { x: pos.x / pos.z, y: pos.y / pos.z },
        startPoint: point,
        x: 0,
        y: 0,
      };
    },
    pull(point: Point) {
      if (grip) {
        grip.x = point.x - grip.startPoint.x;
        grip.y = point.y - grip.startPoint.y;
      }
    },
    release() {
      grip = undefined;
    },
    shift() {
      const offset = pos.y > 0.04 ? 0 : 0.1;
      Object.assign(pos, { x: -offset, y: offset, z: 1 - offset });
      Object.assign(vel, origin());
      tension = offset > 0 ? 1 : 0;
    },
    tug() {
      vel.x = pos.x < -0.045 ? 0.96 : -0.96;
      vel.y = 0.79;
      vel.z = -0.91;
      tension = 1;
    },
  };
}
