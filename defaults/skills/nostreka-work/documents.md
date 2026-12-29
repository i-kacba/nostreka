# Project and Space documents

For a project's plans, research and decisions, pass the **exact Tasks
project name** as `space`, preserving case. This works with both `nostreka`
and `nostreka-documents`. The project keeps its documents when it moves
between Spaces.

For material that belongs to the whole area, use the Space's own folder
through `nostreka`. In `list_spaces`, take the `id` of the Space row without
a `project` field. A Space and a project can share a name, and the exact
project name selects the project's folder. The `nostreka-documents` server
can only address project documents.

- `list_documents({space})` — document names, stable `itemId`s (when provided by storage) and revision IDs.
- `read_document({space, name?, itemId?, revisionId?})` — reads by path or stable `itemId` (surviving renames and moves made through Nostreka; renaming directly on disk outside Nostreka can lose `itemId` or leave it with a new file at the old path) and returns the text, `itemId` and `revisionId`. With `revisionId`, verifies that version belongs to the document and also returns `currentRevisionId` and `isCurrent`.
- `write_document({space, name, text, baseRevisionId})` — saves the full
  text and returns `name`, `itemId` (when available) and `revisionId`. Pass
  `null` to create a document, otherwise the `revisionId` you read. On
  conflict, read again, merge both edits and write against the new revision.
  Never overwrite a document you have not read.
- `write_document({…, source, sourceRevisionId?})` — links the document to the
  one it comes from, as `<space>/<path>` or `<space>/<itemId>`. See
  [below](#where-work-comes-from).

Refer to a project document as `<project>/<name>`, such as `myapp/decisions.md`.
Follow the project's existing organization. For new topics, prefer stable
names such as `plan.md` or `mockup.html`. Use relative links within a folder,
such as `[Plan](plan.md)`.

Rewrite the affected section to keep one coherent, current account. The
revision history preserves older versions. Keep session logs, progress
updates and dated corrections out of living documents.

- **Decisions.** `decisions.md` holds what the person has confirmed, as
  described [below](#decisions).
- **Research.** Update the relevant topic document when a durable record
  is in scope. Cite primary sources and link the document from the
  requesting ticket when authorized.

## Where work comes from

When you turn an idea, a concept or research into a plan, pass that document
as `source`. A task names its plan, or the idea when there is no plan, as
[Tasks](tasks.md#taking-and-closing-work) describes. The home checks the
source and keeps its revision, so the person can go from the idea to
everything that came from it and back. The source itself is never changed, so
don't add links to it.

- Name the document the work really comes from, with the `revisionId` you
  read. A document you only consulted is no source.
- In a conversation that opened or saved documents, creating another one
  without a source is refused and nothing is saved. Repeat it with the source,
  or with `"none"` when it comes from none of them. Don't invent one.
- `read_document` returns the `source` of a document. When it says
  `unavailable`, this conversation may not see it.

## Decisions

A decision is something the person has personally confirmed. It stays in
force until they change it. Record one when missing it could change future
work, however small it is. "Keep the export button on this one page" counts
if the next agent would otherwise remove it.

Make technical choices within your authority without asking. Describe them
and the reason where that work is documented, outside `decisions.md`. A later
agent may change them. Finding such a choice in a document or in code doesn't
make it a decision.

Record or change a decision only when the person has confirmed it, also when
you want your own choice to bind future work. When something important
conflicts with a decision, give the reason and propose the change. Follow the
existing decision until they confirm the new one.

- What they clearly said in the conversation is enough. Record it without
  asking again.
- If your current work depends on the answer, ask as you would about that work.
- Otherwise put the question on a task of its own with `decide` in
  `nostreka.now`, as [Tasks](tasks.md#show-how-the-work-stands) describes, and
  carry on. On the current task it would hold up that work.

An entry says what was decided, where it applies, why, and where the person
confirmed it, such as a link to the conversation or task. If they gave no
reason, don't invent one. Rewrite the entry when they change the decision.

A decision belongs to a project or to a Space. Keep it in `decisions.md` in
that folder. A Space decision also applies to the projects in the Space.
Instructions for agents everywhere belong in Rules & Skills.

Entries already in `decisions.md` stay in force, even when they don't say who
confirmed them. Leave the source unknown. Don't guess it or ask the person to
confirm the entry again.
