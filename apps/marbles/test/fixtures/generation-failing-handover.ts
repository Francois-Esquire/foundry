#!/usr/bin/env bun
import { existsSync, rmSync } from "node:fs";
import { RunQueue } from "~/lib/runs/queue";

const marker = process.env.MARBLES_TEST_FAIL_HANDOVER ?? "";
const busy = process.env.MARBLES_TEST_FAIL_ORPHAN_TAKE;
const { recover, retire } = RunQueue.prototype;
RunQueue.prototype.retire = function (
  this: RunQueue,
  ...args: Parameters<RunQueue["retire"]>
) {
  if (marker !== "" && existsSync(marker)) {
    return Promise.reject(new Error("the test refuses this hand-over"));
  }
  return retire.apply(this, args);
};
RunQueue.prototype.recover = function (this: RunQueue) {
  if (busy !== undefined && existsSync(busy)) {
    rmSync(busy);
    return Promise.reject(new Error("injected SQLITE_BUSY during orphan take"));
  }
  return recover.apply(this);
};
await import("~/process/generation");
