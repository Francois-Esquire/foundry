import {
  type Diagnostic,
  type Parser,
  prompt,
  type Token,
} from "@foundry/prompts";
import { reviewDownload } from "../examples/review";
import { checkTemplate, dialects, portable, template } from "./prompt-dialects";
import { promptInk } from "./prompt-ink";

function highlight(
  element: HTMLElement,
  tokens: readonly Token[],
  issues: readonly Diagnostic[] = []
) {
  const marks = new Set(issues.map(({ span }) => span.start));
  const parts = tokens.map((token) => {
    const ink = promptInk.get(token.kind);
    const issue = marks.has(token.span.start);
    if (!(ink || issue)) {
      return token.text;
    }
    const span = document.createElement("span");
    span.textContent = token.text;
    if (ink) {
      span.style.color = ink.color;
      if (ink.bold) {
        span.style.fontWeight = "bold";
      }
    }
    if (issue) {
      span.className = "issue";
    }
    return span;
  });
  element.replaceChildren(...parts);
}

function enableField(
  field: HTMLTextAreaElement,
  parser: Parser,
  onEdit: () => readonly Diagnostic[]
) {
  const sheet = field.closest(".writing");
  const reset = sheet?.querySelector("button");
  const marked = sheet?.querySelector<HTMLElement>(".marked");
  if (!(reset && marked)) {
    return;
  }

  const update = () => {
    highlight(marked, parser.tokenize(field.value), onEdit());
    marked.scrollTop = field.scrollTop;
    reset.hidden = field.value === field.defaultValue;
  };

  reset.addEventListener("click", () => {
    field.value = field.defaultValue;
    update();
    field.focus();
  });
  field.addEventListener("scroll", () => {
    marked.scrollTop = field.scrollTop;
  });
  field.addEventListener("input", update);
  update();
  field.readOnly = false;
  if (document.getElementById(`${field.id}-help`)) {
    field.setAttribute("aria-describedby", `${field.id}-help`);
  }
}

const message = document.querySelector<HTMLTextAreaElement>("#message");
const download = document.querySelector<HTMLAnchorElement>(
  "#dialects a[download]"
);

if (message) {
  const outputs = dialects.map(({ dialect }) => ({
    dialect,
    output: document.getElementById(`out-${dialect.id}`),
  }));
  enableField(message, portable, () => {
    const request = prompt(message.value);
    for (const { dialect, output } of outputs) {
      if (output) {
        highlight(output, request.render(dialect).tokens);
      }
    }
    if (download) {
      download.href = reviewDownload(message.value);
    }
    return [];
  });
}

const skill = document.querySelector<HTMLTextAreaElement>("#skill");
const result = document.querySelector("#editor output");
const fix = document.querySelector<HTMLButtonElement>(".correction button");

if (skill && result && fix) {
  let problem: Diagnostic | undefined;
  fix.addEventListener("click", () => {
    if (!problem) {
      return;
    }
    const { start, end } = problem.span;
    skill.setRangeText('@"editor (agent)"', start, end, "end");
    skill.dispatchEvent(new Event("input"));
    skill.focus();
  });

  enableField(skill, template, () => {
    const issues = checkTemplate(skill.value);
    [problem] = issues;
    result.textContent = problem?.message ?? "No problems found.";
    result.classList.toggle("problem", Boolean(problem));
    fix.hidden =
      problem?.code !== "unresolved-reference" ||
      problem.reference?.kind !== "agent";
    return issues;
  });
}
