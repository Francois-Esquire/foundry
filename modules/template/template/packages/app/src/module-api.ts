interface ModuleResponse<Data> {
  readonly data?: Data;
  readonly errors?: readonly { readonly message: string }[];
}

export async function requestModule<Data>(
  query: string,
  variables?: Readonly<Record<string, unknown>>,
): Promise<Data> {
  const response = await fetch("/_module/graphql", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const result = (await response.json()) as ModuleResponse<Data>;
  if (
    !response.ok ||
    result.data === undefined ||
    result.errors !== undefined
  ) {
    throw new Error(
      result.errors?.map((error) => error.message).join("; ") ??
        `Module request failed with status ${response.status}`,
    );
  }
  return result.data;
}
