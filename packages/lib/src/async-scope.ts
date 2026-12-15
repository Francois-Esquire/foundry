export interface AsyncScope<T> {
  readonly active?: boolean;
  get(): T | undefined;
  run<R>(value: T, work: () => R): R;
}

export type AsyncScopeFactory = <T>() => AsyncScope<T>;

const ASYNC_SCOPE_FACTORY_KEY = Symbol.for("foundry.lib.asyncScopeFactory.v1");

function installedAsyncScopeFactory(): AsyncScopeFactory | undefined {
  return (globalThis as Record<PropertyKey, unknown>)[
    ASYNC_SCOPE_FACTORY_KEY
  ] as AsyncScopeFactory | undefined;
}

export function installAsyncScopeFactory(factory: AsyncScopeFactory): void {
  (globalThis as Record<PropertyKey, unknown>)[ASYNC_SCOPE_FACTORY_KEY] =
    factory;
}

export function createPassThroughAsyncScope<T>(): AsyncScope<T> {
  return {
    active: false,
    get: () => undefined,
    run: (_value, work) => work(),
  };
}

export function asyncScope<T>(): AsyncScope<T> {
  let installed: AsyncScope<T> | undefined;
  let installedFactory: AsyncScopeFactory | undefined;
  const resolve = (): AsyncScope<T> | undefined => {
    const factory = installedAsyncScopeFactory();
    if (factory === undefined) {
      return undefined;
    }
    if (factory !== installedFactory) {
      installedFactory = factory;
      installed = factory<T>();
    }
    return installed;
  };
  return {
    get active(): boolean {
      const delegate = resolve();
      return delegate !== undefined && delegate.active !== false;
    },
    get: () => resolve()?.get(),
    run: (value, work) => {
      const delegate = resolve();
      return delegate === undefined ? work() : delegate.run(value, work);
    },
  };
}
