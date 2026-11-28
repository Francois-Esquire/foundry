const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function spinnerFrame(frame: number): string {
  return FRAMES[frame % FRAMES.length] ?? "⠋";
}
