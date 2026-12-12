#!/usr/bin/env bun
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { WorkspaceRegistry } from "~/database/workspaces";
import { Engine } from "~/lib/engine";

const failStop = process.env.MARBLES_TEST_FAIL_STOP ?? "";
const failUnhost = process.env.MARBLES_TEST_FAIL_UNHOST ?? "";
const failTouch = process.env.MARBLES_TEST_FAIL_TOUCH ?? "";
const pauseUnhostEntered = process.env.MARBLES_TEST_PAUSE_UNHOST_ENTERED ?? "";
const pauseUnhostGate = process.env.MARBLES_TEST_PAUSE_UNHOST_GATE ?? "";

const { stop } = Engine.prototype;
Engine.prototype.stop = function (
  this: Engine,
  ...args: Parameters<Engine["stop"]>
) {
  if (failStop !== "" && existsSync(failStop)) {
    rmSync(failStop);
    return Promise.reject(new Error("the test refuses this drain"));
  }
  return stop.apply(this, args);
} as Engine["stop"];

const { touch, unhost } = WorkspaceRegistry.prototype;
WorkspaceRegistry.prototype.unhost = async function (
  this: WorkspaceRegistry,
  id
) {
  if (failUnhost !== "" && existsSync(failUnhost)) {
    rmSync(failUnhost);
    throw new Error("injected registration failure");
  }
  if (pauseUnhostEntered !== "" && pauseUnhostGate !== "") {
    writeFileSync(pauseUnhostEntered, "");
    while (!existsSync(pauseUnhostGate)) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  return await unhost.call(this, id);
};

WorkspaceRegistry.prototype.touch = function (
  this: WorkspaceRegistry,
  ...args: Parameters<WorkspaceRegistry["touch"]>
) {
  if (failTouch !== "" && existsSync(failTouch)) {
    rmSync(failTouch);
    return Promise.reject(new Error("injected restore failure"));
  }
  return touch.apply(this, args);
};

await import("~/process/generation");
