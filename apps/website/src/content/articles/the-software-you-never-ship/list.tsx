import { type ChangeEvent, useCallback, useState } from "react";

const page = `- [x] Return the library books
- [ ] Pick up the film
Ask Jo about Saturday
- [ ] Fix the bell on the bike`;

export function List() {
  const [text, setText] = useState(page);
  const edit = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => setText(event.target.value),
    []
  );
  const open = text
    .split("\n")
    .filter((line) => line.startsWith("- [ ] "))
    .map((line) => line.slice(6).trim())
    .filter(Boolean);
  return (
    <div className="notebook">
      <label>
        Today
        <span>{page}</span>
        <textarea
          autoComplete="off"
          onChange={edit}
          rows={5}
          spellCheck={false}
          value={text}
        />
      </label>
      <div>
        <em>Tomorrow</em>
        <output>{open.join("\n") || "A day off."}</output>
      </div>
    </div>
  );
}
