# Source analysis

Use this guidance when evidence conflicts, differs in authority, or includes current
system and repository observations that could be mistaken for intended behavior.

## Read each source in context

Ask what question the source can answer and where its authority ends. A user interview
may be authoritative about lived experience but not policy. A contract may govern an
obligation while describing the current system poorly. Code proves current behavior,
not that the behavior should continue.

Do not rank whole sources globally. When two sources disagree, explain the specific
disagreement, its consequence for the requirements, and who or what can resolve it.

## Preserve useful distinctions

Distinguish these ideas in your reasoning:

- supplied language and explicit decisions;
- directly observed behavior or conditions;
- interpretations drawn from the evidence;
- proposed solutions or preferences; and
- missing, conflicting, inaccessible, or deliberately undecided matters.

Express the distinction naturally in the document wherever confusing them would change
the reader's understanding. Do not annotate every statement merely because a label is
available.

Use the source's concrete nouns. A requirements author may use a broader word for
readability, but that word does not establish a domain entity, owner, lifecycle,
persistence boundary, or relationship to an existing system.

## Preserve enough evidence

Keep the original source or a durable link when possible. For conversation, meetings,
and transient tool output, retain a short excerpt or compact evidence note when exact
wording materially affects the requirement and no stable anchor exists.

Do not duplicate entire sources into `requirements.md`. The test is whether a later
reader can recover the meaning of an important claim and understand its confidence and
limits.
