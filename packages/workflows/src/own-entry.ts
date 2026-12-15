export function defineOwnEntry<V>(
  target: Record<string, V>,
  key: string,
  value: V
): void {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
}

export function getOwnEntry<V>(
  target: Readonly<Record<string, V>>,
  key: string
): V | undefined {
  return Object.hasOwn(target, key) ? target[key] : undefined;
}
