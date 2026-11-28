import {
  DomainError,
  hasErrorCode,
  isDomainError,
  STANDARD_ERROR_CODES,
} from "@foundry/core/errors";
import { describe, expect, it } from "vitest";

import { defineDomainErrors } from "../errors";

describe("domain errors", () => {
  it("constructs DomainError with code, details, cause, and JSON serialization", () => {
    const cause = new Error("root cause");
    const err = new DomainError("not_found", "item missing", {
      cause,
      details: { id: "item_1" },
    });

    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(DomainError);
    expect(err.name).toBe("DomainError");
    expect(err.code).toBe("not_found");
    expect(err.message).toBe("item missing");
    expect(err.details).toEqual({ id: "item_1" });
    expect(err.cause).toBe(cause);
    expect(err.toJSON()).toEqual({
      code: "not_found",
      details: { id: "item_1" },
      message: "item missing",
      name: "DomainError",
    });

    const plain = new DomainError("conflict", "already exists");
    expect(plain.toJSON()).toEqual({
      code: "conflict",
      message: "already exists",
      name: "DomainError",
    });
    expect("details" in plain.toJSON()).toBe(false);
  });

  it("provides type guards isDomainError and hasErrorCode", () => {
    const err = new DomainError("validation", "bad input");
    expect(isDomainError(err)).toBe(true);
    expect(isDomainError(new Error("plain"))).toBe(false);
    expect(isDomainError(null)).toBe(false);
    expect(hasErrorCode(err, "validation")).toBe(true);
    expect(hasErrorCode(err, "not_found")).toBe(false);
    expect(hasErrorCode(new Error("plain"), "validation")).toBe(false);
    expect(STANDARD_ERROR_CODES).toEqual([
      "not_found",
      "conflict",
      "revision_conflict",
      "validation",
      "invalid_state",
    ]);
  });

  it("defines a typed domain error hierarchy with instanceof and switch support", () => {
    type WidgetCode =
      | "not_found"
      | "conflict"
      | "revision_conflict"
      | "validation"
      | "invalid_state"
      | "quota_exceeded";

    const WidgetErrors = defineDomainErrors<WidgetCode>("Widget");

    const notFound = new WidgetErrors.NotFoundError("widget_1 not found", {
      details: { widgetId: "widget_1" },
    });
    expect(notFound).toBeInstanceOf(Error);
    expect(notFound).toBeInstanceOf(DomainError);
    expect(notFound).toBeInstanceOf(WidgetErrors.BaseError);
    expect(notFound).toBeInstanceOf(WidgetErrors.NotFoundError);
    expect(notFound.name).toBe("WidgetNotFoundError");
    expect(notFound.code).toBe("not_found");
    expect(hasErrorCode(notFound, "not_found")).toBe(true);

    const conflict = new WidgetErrors.ConflictError("duplicate widget");
    expect(conflict).toBeInstanceOf(WidgetErrors.BaseError);
    expect(conflict.name).toBe("WidgetConflictError");
    expect(conflict.code).toBe("conflict");

    const revision = new WidgetErrors.RevisionConflictError("stale write", {
      actualRevision: 4,
      details: { widgetId: "widget_1" },
      expectedRevision: 3,
    });
    expect(revision).toBeInstanceOf(WidgetErrors.BaseError);
    expect(revision.name).toBe("WidgetRevisionConflictError");
    expect(revision.code).toBe("revision_conflict");
    expect(revision.expectedRevision).toBe(3);
    expect(revision.actualRevision).toBe(4);
    expect(revision.details).toEqual({
      actualRevision: 4,
      expectedRevision: 3,
      widgetId: "widget_1",
    });

    const validation = new WidgetErrors.ValidationError("invalid name");
    expect(validation.code).toBe("validation");
    expect(validation.name).toBe("WidgetValidationError");

    const state = new WidgetErrors.StateError("already closed");
    expect(state.code).toBe("invalid_state");
    expect(state.name).toBe("WidgetStateError");

    const custom = new WidgetErrors.BaseError("quota_exceeded", "limit hit");
    expect(custom).toBeInstanceOf(WidgetErrors.BaseError);
    expect(custom.name).toBe("WidgetError");
    expect(custom.code).toBe("quota_exceeded");
  });
});
