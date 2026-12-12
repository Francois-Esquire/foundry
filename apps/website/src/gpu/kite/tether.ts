interface Point {
  x: number;
  y: number;
}

type Curve = [Point, Point, Point, Point];

function mix(a: Point, b: Point, t: number) {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

function distance(a: Point, b: Point) {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function direction(a: Point, b: Point) {
  const length = Math.max(1, distance(a, b));
  return { x: (b.x - a.x) / length, y: (b.y - a.y) / length };
}

// Subdivide the resting Bézier without changing its shape on contact.
function split([a, b, c, d]: Curve, t: number) {
  const left = mix(a, b, t);
  const middle = mix(b, c, t);
  const right = mix(c, d, t);
  const before = mix(left, middle, t);
  const after = mix(middle, right, t);
  return { after, before, left, point: mix(before, after, t), right };
}

function nearest(curve: Curve, cursor: Point) {
  let t = 0;
  let best = Number.POSITIVE_INFINITY;
  let [previous] = curve;
  for (let i = 1; i <= 32; i += 1) {
    const next = split(curve, i / 32).point;
    const dx = next.x - previous.x;
    const dy = next.y - previous.y;
    const dot = dx * (cursor.x - previous.x) + dy * (cursor.y - previous.y);
    const u = Math.max(0, Math.min(1, dot / (dx * dx + dy * dy || 1)));
    const gap = distance(mix(previous, next, u), cursor);
    if (gap < best) {
      t = (i - 1 + u) / 32;
      best = gap;
    }
    previous = next;
  }
  return { gap: best, t };
}

const pair = ({ x, y }: Point) => `${x.toFixed(2)},${y.toFixed(2)}`;
const zero = { x: 0, y: 0 };

export function createTether(radius: number) {
  let cursor: Point | undefined;
  let heldAt: number | undefined;
  let contact = 0.5;
  let offset = zero;
  let resting: Curve | undefined;

  function displacement(curve: Curve, blend: number) {
    if (!cursor) {
      return zero;
    }
    let strength = 1;
    let t = heldAt;
    if (t === undefined) {
      // Measure from the free string so the pointer can always escape.
      const { gap, t: nearestT } = nearest(curve, cursor);
      if (gap >= radius) {
        return zero;
      }
      t = nearestT;
      const reach = Math.min(1, 2 - (2 * gap) / radius);
      strength =
        reach * reach * (3 - 2 * reach) * Math.min(1, t * 8, (1 - t) * 8);
    }
    const rest = split(curve, t).point;
    if (blend === 1 || distance(offset, zero) < 1) {
      contact = t;
    } else if (distance(split(curve, contact).point, rest) > radius) {
      // Let a distant bend relax in place before catching a new span.
      return zero;
    } else {
      contact += (t - contact) * blend;
    }
    return {
      x: (cursor.x - rest.x) * strength,
      y: (cursor.y - rest.y) * strength,
    };
  }

  function draw(curve: Curve, dt: number) {
    resting = curve;
    const [start, bend, turn, end] = curve;
    const rate = heldAt === undefined ? 14 : 46;
    const blend = dt ? 1 - Math.exp(-rate * dt) : 1;
    const target = displacement(curve, blend);
    offset = mix(offset, target, blend);
    const pull = Math.hypot(offset.x, offset.y);
    if (pull < 0.05) {
      offset = zero;
      return `M${pair(start)} C${pair(bend)} ${pair(turn)} ${pair(end)}`;
    }

    const { left, before, point, after, right } = split(curve, contact);
    const hand = { x: point.x + offset.x, y: point.y + offset.y };
    const upper = distance(start, hand);
    const lower = distance(hand, end);
    // Both spans share a tangent at the hand. Straighten the outer spans
    // progressively as slack runs out, keeping the bend at the fingers round.
    const strain = pull / (pull + Math.min(upper, lower) * 0.38);
    const tangent = mix(
      direction(before, after),
      mix(direction(start, hand), direction(hand, end), 0.5),
      strain
    );
    const handle = (length: number) =>
      pair({
        x: hand.x + tangent.x * length,
        y: hand.y + tangent.y * length,
      });
    const a = mix(left, mix(start, hand, 1 / 3), strain);
    const b = handle(-Math.min(upper * 0.65, distance(before, point)));
    const c = handle(Math.min(lower * 0.65, distance(after, point)));
    const d = mix(right, mix(end, hand, 1 / 3), strain);
    return `M${pair(start)} C${pair(a)} ${b} ${pair(hand)} C${c} ${pair(d)} ${pair(end)}`;
  }

  return {
    get displacement() {
      return offset;
    },
    draw,
    grab(point: Point) {
      const t = resting ? nearest(resting, point).t : contact;
      heldAt = Math.max(0.04, Math.min(0.96, t));
      cursor = point;
    },
    move(point?: Point) {
      cursor = point;
    },
    release() {
      heldAt = undefined;
      cursor = undefined;
    },
  };
}
