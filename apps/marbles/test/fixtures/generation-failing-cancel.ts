#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { StoreError } from "@foundry/queue";
import { Effect } from "effect";
import { DatabaseRunStore } from "~/database/runs";

const marker = process.env.MARBLES_TEST_FAIL_CANCEL ?? "";
const targetHandler =
  process.env.MARBLES_TEST_FAIL_CANCEL_HANDLER ?? "scheduled-cancel";
const { open } = DatabaseRunStore.prototype;

DatabaseRunStore.prototype.open = async function (
  this: DatabaseRunStore,
  ...args: Parameters<DatabaseRunStore["open"]>
) {
  const store = await open.apply(this, args);
  let affected = false;
  const fail = () =>
    Effect.fail(
      new StoreError({ cause: new Error("cancellation store unavailable") })
    );
  const failing = (): boolean =>
    affected && marker !== "" && existsSync(marker);
  return {
    ...store,
    commit: (write) =>
      Effect.suspend(() => {
        if (
          write.jobs?.some((job) => job.handler.name === targetHandler) === true
        ) {
          affected = true;
        }
        return failing() ? fail() : store.commit(write);
      }),
    getRun: (id) =>
      Effect.suspend(() => (failing() ? fail() : store.getRun(id))),
  };
};

await import("~/process/generation");
