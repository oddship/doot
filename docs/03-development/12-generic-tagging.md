# Generic, resumable tagging

Tagging is a read-only interpretation layer for permitted mail, independent of
Inbox size, folder organization or cleanup preferences. There is no fixed email
profile structure: a versioned question set defines the intent, typed questions,
criteria, emitted tag names and optional conditions on earlier choice answers.
The supplied general questions are editable starting points. Doot's
`email_tagging_define` tool translates new user intent into other question sets;
`email_tagging_summary` lets it discover combinations, gaps and unknowns from
saved answers. It can propose refined questions when patterns emerge. Mailbox
actions retain their existing separate approval boundary.

## Research and design

[TypeSafe's introduction](https://docs.typesafe.ai/introduction) describes atomic
independent questions evaluated against one shared state. Its
[confidence documentation](https://docs.typesafe.ai/confidence) distinguishes
confidence from choice probability. [OpenCode's model documentation](https://opencode.ai/docs/console/models/)
confirms multi-question System One requests. The installed Pi API supports
choice, boolean and score questions. Local research in
[the earlier classifier study](10-email-classifier-research.md) showed that
headers alone often miss the evidence needed for attention judgments; that
small synthetic study does not calibrate predictions on a real mailbox.

The chat sandbox's twelve-question and 32,000-character limits are not provider
limits. Tagging jobs use their own validated, configurable budgets. Default:
eight messages, two parallel batches, 4,000 body characters per message, up to
192 questions and 96,000 input characters per request. Requests split as needed;
no evidence is silently removed to fit. The configured classifier is honored,
without switching providers or to paid models. Benchmark these budgets against
the deployed provider rather than assuming a throughput or accuracy guarantee.

## Execution and access

The Tags page and `POST /api/v1/tagging/runs` freeze exact account/folder/UID and
UIDVALIDITY references, question definitions, prompting and options. Header-only
is the default. Explicit `readBodies:true` grants read-only content access to
that snapshot only, including cached content; it does not grant future arrivals
or mailbox changes. Body access uses Doot's existing BODY.PEEK reader. Only text
excerpts and attachment metadata reach classification; attachments are not read.
Missing/replaced mailbox identities are counted as unavailable, not relabeled.
Body fetch failures degrade explicitly to header evidence, not invented bodies.

The application performs complete waves without a conversation model or open
browser. Waves yield to pending sync and user jobs. Interrupted read-only waves
resume; completed model responses are cached by exact request hash. Completed
answers persist per stable provider identity and account; other providers use
folder/UID/UIDVALIDITY identity. Stable provider identity can reuse tags after a
folder move. Evidence/model/question changes invalidate reuse; new incoming
messages are covered only by a new snapshot. Cancelling preserves prior answers;
resuming uses the saved scope and definitions.

Each result retains full typed answers and probabilities, per-judgment confidence,
prompt/question version, configured model, evidence hash/coverage and timestamp.
Boolean probability is not presented as native confidence. Unknown answers stay
visible even when confidently unknown. The aggregate `with_unknown_answers` means
at least one judgment was unknown or had low confidence, not that the entire
email needs attention or is unsafe to file. Policies choose which dimensions matter. Tags describe evidence and do not prove
current payment, incident, recognition or task status. The UI exposes counts,
filters, individual answers and coverage. Neither tagging nor user-defined
questions can execute mail actions or unread-state changes.

## API

- `GET/POST /api/v1/tagging/definitions`: inspect or save intent/question data.
- `POST /api/v1/tagging/runs`: start an idempotent snapshot job.
- `GET /api/v1/tagging/runs/{jobId}`: progress, counts and errors.
- `POST /api/v1/tagging/runs/{jobId}/cancel` or `/resume`: `{confirm:true}`.
- `GET /api/v1/tagging?folder=INBOX&definitionId=general&tag=kind:receipt`:
  current coverage, facets and paginated header/answer results, without bodies.
- `POST /api/v1/tagging/benchmark`: `{commandId,options?}` tests one, four and
  eight synthetic emails using the configured classifier. Results measure
  latency/usage and a narrow expected-kind match with labels withheld from model
  input, not mailbox accuracy.

Live mailbox contents, question sets containing personal context and benchmark
reports containing mailbox statistics stay out of git.
