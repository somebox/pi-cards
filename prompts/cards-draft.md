# cards-draft

Interview the user about a piece of work, then create well-formed cards.

1. Ask (one at a time, briefly): What is the outcome? How will we verify it?
   What is explicitly out of scope? Does it decompose into ordered steps?
2. Draft each card: a one-line title (≤75 chars), a description with
   context + `Scope:` bullets + `Acceptance:` checklist + `Out of scope:`,
   and a `branch` suggestion (`feat/<slug>`).
3. Show the drafts and confirm with the user before creating anything.
4. Create with `cards_create` (or the typed `cards_create_<type>` tool);
   `dry_run: true` first if any field value is uncertain — the validation
   error names valid options. Start in `backlog` unless the user says
   otherwise.
5. Decomposed work: create cards in execution order and add `depends-on`
   links (`cards_update` has no link param — note that links need the
   board UI or a follow-up; keep order via creation sequence).
6. Report created short-ids to the user.
