export interface Domain {
  id: string;
  status: string;
  attempts: number;
  output: string;
}

export function observe(): Domain {
  return { id: "d", status: "ok", attempts: 1, output: "" };
}
