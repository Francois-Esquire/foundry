import type { NavigationBounds } from "./bounds";
import { boundaryAvoidance, clampDestination, DEFAULT_BOUNDS } from "./bounds";
import type { PondSettings } from "./params";

const TURN_RADIUS = 0.34;

export interface Boat {
  arrived: boolean;
  heading: number;
  heel: number;
  sailAngle: number;
  sailFill: number;
  sailSpeed: number;
  speed: number;
  targetX: number;
  targetZ: number;
  turnRate: number;
  x: number;
  z: number;
}

export function createBoat(): Boat {
  return {
    arrived: true,
    heading: -0.3,
    heel: 0,
    sailAngle: -0.25,
    sailFill: 0,
    sailSpeed: 0,
    speed: 0,
    targetX: -0.7,
    targetZ: 0.3,
    turnRate: 0,
    x: -0.7,
    z: 0.3,
  };
}

export function setDestination(
  boat: Boat,
  x: number,
  z: number,
  bounds = DEFAULT_BOUNDS
): void {
  [boat.targetX, boat.targetZ] = clampDestination(x, z, bounds);
  boat.arrived = false;
}

export function advanceBoat(
  boat: Boat,
  dt: number,
  settings: PondSettings,
  time = 0,
  bounds: NavigationBounds = DEFAULT_BOUNDS
): void {
  const dx = boat.targetX - boat.x;
  const dz = boat.targetZ - boat.z;
  const distance = Math.hypot(dx, dz);
  if (distance < 0.09) {
    boat.arrived = true;
  }
  let desiredTurn = 0;
  if (boat.arrived) {
    boat.speed *= Math.exp(-dt * 5);
  } else {
    const [avoidX, avoidZ] = boundaryAvoidance(boat.x, boat.z, bounds);
    const desiredHeading = Math.atan2(
      dz / Math.max(distance, 0.01) - avoidZ,
      dx / Math.max(distance, 0.01) - avoidX
    );
    const error = Math.atan2(
      Math.sin(desiredHeading - boat.heading),
      Math.cos(desiredHeading - boat.heading)
    );
    // Steering needs forward travel. Ease the turn radius for nearby goals
    // so a close click cannot trap the boat in an endless orbit.
    const turnRadius = Math.min(TURN_RADIUS, distance * 0.45);
    const alignment = Math.max(0, Math.cos(error));
    const cruising = settings.speed * Math.min(1, distance / 0.8);
    const turning = Math.min(cruising, turnRadius * settings.steering * 0.85);
    const desired = turning + (cruising - turning) * alignment ** 4;
    const response = desired < boat.speed ? 7 : 2.8;
    boat.speed += (desired - boat.speed) * (1 - Math.exp(-dt * response));
    const rudderLimit = Math.min(settings.steering, boat.speed / turnRadius);
    desiredTurn = Math.max(-rudderLimit, Math.min(rudderLimit, error * 2.5));
  }
  boat.turnRate += (desiredTurn - boat.turnRate) * (1 - Math.exp(-dt * 7));
  // Keep residual rudder motion from rotating a stopped boat.
  const turnLimit =
    boat.speed / Math.min(TURN_RADIUS, Math.max(0.09, distance) * 0.45);
  boat.turnRate = Math.max(-turnLimit, Math.min(turnLimit, boat.turnRate));
  boat.heading += boat.turnRate * dt;
  boat.x += Math.cos(boat.heading) * boat.speed * dt;
  boat.z += Math.sin(boat.heading) * boat.speed * dt;
  boat.heel +=
    (-boat.turnRate * boat.speed * 0.22 - boat.heel) * (1 - Math.exp(-dt * 3));
  // Apparent wind changes with heading and forward motion. Cloth takes time
  // to refill on the other tack instead of popping through the mast.
  const breeze = 0.9 + 0.12 * Math.sin(time * 0.73);
  const windAcross = Math.sin(0.7 - boat.heading) * breeze;
  const windAlong = Math.cos(0.7 - boat.heading) * breeze - boat.speed;
  const desiredFill = Math.tanh(windAcross * 2.8);
  boat.sailFill += (desiredFill - boat.sailFill) * (1 - Math.exp(-dt * 3));
  const desiredSail = Math.atan2(windAcross, Math.abs(windAlong) + 0.6) * 0.7;
  boat.sailSpeed +=
    ((desiredSail - boat.sailAngle) * 14 - boat.sailSpeed * 5) * dt;
  boat.sailAngle += boat.sailSpeed * dt;
}
