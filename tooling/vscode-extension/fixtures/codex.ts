import { prompts } from "./prompts";

export const review = prompts.codex`/review the staged diff`;
export const skills = prompts.codex`Use $code-review and $plugin:lint on @src/index.ts.`;

export const custom = prompts.codex`/prompts:draft FILE=notes.md`;
export const placeholders = prompts.codex`Draft $FILE from $1; it costs $$5.`;

export const shell = prompts.codex`!git status --short`;
export const called = prompts.codex("use $review");
