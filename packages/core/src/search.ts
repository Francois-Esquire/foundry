import type { Page, PageInput } from "./pagination";

export interface FindQuery<
  Filter = Readonly<Record<string, unknown>>,
  Cursor = string,
> extends PageInput<Cursor> {
  readonly filter?: Filter;
  readonly query?: string;
  readonly vector?: readonly number[];
}

export interface SearchHit<T> {
  readonly highlights?: Readonly<Record<string, readonly string[]>>;
  readonly item: T;
  readonly score?: number;
}

export type FindPage<T, Cursor = string> = Page<SearchHit<T>, Cursor>;
