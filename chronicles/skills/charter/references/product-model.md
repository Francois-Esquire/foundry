# Product model

A strong product reference explains the whole without becoming a catalog of features or
a large Requirements document. It gives future product decisions a stable point of
comparison.

## What it should establish

### Product definition

State what the product is, who it is for, and why it exists in one compact account. Use
the product's concrete language. Avoid slogans that could describe any product.

### People and use cases

Name people by the role or situation that shapes their need. Describe use cases as an
intent and meaningful outcome, not a screen flow.

```text
Person in context -> needs to accomplish something -> meaningful outcome
```

Prefer representative use cases that explain the product. Leave detailed behavior and
edge cases to Requirements.

### Product promise

Describe what becomes possible when the product works. The promise should be broad
enough to govern many features but concrete enough to reject ideas that do not serve it.

### Product success

Describe the observable product-level conditions that would show the promise is being
fulfilled. Use metrics only when evidence or authority supplies meaningful ones. Do not
invent numbers to make the product look measurable.

### Principles, boundaries, and constraints

Principles guide choices across many Orders. Boundaries say what belongs to the product
and what does not. Constraints preserve fixed limits imposed by policy, business,
technology, or explicit product direction.

Keep these distinct:

- a principle guides judgment;
- a boundary defines product membership;
- a constraint limits available choices.

## Coherence tests

Read the model as a connected argument:

- The people should experience the need the product claims to address.
- The use cases should support the product promise.
- Product success should describe fulfilled value, not shipped features.
- Principles should help decide between plausible product choices.
- Boundaries should exclude tempting ideas that do not belong.
- Constraints should be fixed rather than speculative implementation preferences.

If a statement describes one bounded feature in detail, move it toward its Order. If it
defines entities, behavior, contracts, architecture, or execution, leave it to the
owning work.

## Product change

Treat `product.md` as the current accepted definition. Revise it when the audience,
need, promise, product success, principles, boundaries, or constraints materially
change. Do not record routine wording edits or feature delivery history.
