import { useState } from "react";

const MODULE_NAME = "__MODULE_DISPLAY_NAME__";

export default function App() {
  const [count, setCount] = useState(0);
  return (
    <main>
      <h1>{MODULE_NAME}</h1>
      <p>Edit this app, save your changes, and build a release.</p>
      <button onClick={() => setCount((value) => value + 1)} type="button">
        Count: {count}
      </button>
    </main>
  );
}
