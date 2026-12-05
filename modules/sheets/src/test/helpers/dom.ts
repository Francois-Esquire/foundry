import { waitFor } from "@testing-library/react";

const CELL_ADDRESS = /^[A-Z]+\d+$/;

function matchesName(label: string, name: string | RegExp): boolean {
  return typeof name === "string" ? label === name : name.test(label);
}

/**
 * Look up a grid cell directly by `data-cell` instead of scanning all 2,600
 * grid `<button>` elements with `getByRole`, while still checking its ARIA label.
 */
export function cell(address: string): HTMLButtonElement {
  const button = document.querySelector<HTMLButtonElement>(
    `button[data-cell="${address}"]`
  );
  if (!button) {
    throw new Error(`Cell ${address} not found`);
  }
  const label = button.getAttribute("aria-label") ?? "";
  if (!new RegExp(`^${address}[:,] `).test(label)) {
    throw new Error(`Cell ${address} had unexpected aria-label "${label}"`);
  }
  return button;
}

/**
 * Query a non-grid UI button without traversing the 2,600 grid cell buttons.
 */
export function queryButton(name: string | RegExp): HTMLButtonElement | null {
  for (const button of document.querySelectorAll<HTMLButtonElement>(
    "button:not([data-cell])"
  )) {
    const label = (
      button.getAttribute("aria-label") ??
      button.textContent ??
      ""
    ).trim();
    if (matchesName(label, name)) {
      return button;
    }
  }
  return null;
}

export function getButton(name: string | RegExp): HTMLButtonElement {
  const button = queryButton(name);
  if (!button) {
    throw new Error(`Button matching ${String(name)} not found`);
  }
  return button;
}

export function findButton(name: string | RegExp): Promise<HTMLButtonElement> {
  return waitFor(() => getButton(name));
}

export function getStatus(): HTMLElement {
  const status = document.querySelector<HTMLElement>('[role="status"]');
  if (!status) {
    throw new Error('Element with role="status" not found');
  }
  return status;
}

export function contentsField(): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>("#contents");
  const label = document
    .querySelector<HTMLLabelElement>('label[for="contents"]')
    ?.textContent?.trim();
  if (!(input && label && CELL_ADDRESS.test(label))) {
    throw new Error("Cell contents input with address label not found");
  }
  return input;
}
