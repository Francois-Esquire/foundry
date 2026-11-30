# Marbles

## Durable values

**Durable context**:
The owning context of a public Marbles definition's callback, including
step and workflow bodies, function-defined agents, monitor handlers, and
observers. Its identity is stable across retries, scheduled executions,
and engine generations; a particular run or schedule occurrence does not
define that identity.

**Durable call**:
A computation whose successful value is retained for reuse when the same
durable key is encountered in a later attempt or scheduled execution.

**Durable key**:
The identity of a durable call, determined by its owning context, optional
name, callback source, and dependency values. Equal dependency values give
the same key regardless of object identity; omitted dependencies and an
empty dependency array are equivalent.

**Durable value**:
The successful value retained under a durable key. Its lifetime can span
multiple runs and engine generations.
