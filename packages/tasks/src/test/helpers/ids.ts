export const ids = (items: readonly { id: string }[]) =>
  items.map((item) => item.id).sort();
