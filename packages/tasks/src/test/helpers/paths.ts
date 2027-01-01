import { MAX_TASK_PATH_SEGMENT, TASK_PATH_SEGMENT_WIDTH } from "@foundry/tasks";

const OFFSET = 10_000;
const SPAN = MAX_TASK_PATH_SEGMENT - OFFSET;

export function fixturePath(name: string): string {
  let hash = 5381;
  for (let index = 0; index < name.length; index += 1) {
    hash = (hash * 33 + name.charCodeAt(index)) % SPAN;
  }
  const segment = OFFSET + 1 + hash;
  return segment.toString(36).padStart(TASK_PATH_SEGMENT_WIDTH, "0");
}
