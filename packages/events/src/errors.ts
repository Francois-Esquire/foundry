import { DomainError } from "@foundry/core/errors";
export const EVENT_ERROR_CODES = [
  "invalid_state",
  "validation",
  "conflict",
] as const;
export type EventErrorCode = (typeof EVENT_ERROR_CODES)[number];
export class EventError extends DomainError<EventErrorCode> {
  override readonly name = "EventError";
}
