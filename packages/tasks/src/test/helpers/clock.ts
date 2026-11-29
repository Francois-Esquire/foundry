export function steppingClock(start = 0): () => number {
  let now = start;
  return () => {
    now += 1;
    return now;
  };
}
