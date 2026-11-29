import { createHash, randomUUID } from "node:crypto";
import type { z } from "zod";
import { createClassifierRegistry, newClassifierBudget } from "@/lib/agent-classifier";
import { sqliteAgentCredentialStore } from "@/lib/agent-credential-store";
import { enqueueBackgroundJob, getBackgroundJob, kickBackgroundJobs } from "@/lib/background-jobs";
import { db, json, now, settingsValue } from "@/lib/database";
import { readMessages } from "@/lib/imap";
import {
  DEFAULT_TAG_DEFINITION,
  definitionVersion,
  selectedQuestions,
  TAGGING_INSTRUCTIONS,
  type TagDefinition,
  type TagQuestion,
  tagDefinitionSchema,
  validTagAnswer,
} from "@/lib/tagging-questions";
import { taggingOptionsSchema, taggingRunSchema } from "@/lib/tagging-schema";

const hash = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
type Options = z.infer<typeof taggingOptionsSchema>;
type Ref = {
  account: string;
  folder: string;
  uid: string;
  uid_validity: string;
  provider_id: string;
  sender: string;
  subject: string;
  date: string;
};
const identity = (ref: Ref) =>
  ref.provider_id
    ? hash([ref.account, "provider", ref.provider_id])
    : hash([ref.account, ref.folder, ref.uid_validity, ref.uid]);
const globals = globalThis as typeof globalThis & { __dootTagControllers?: Map<string, AbortController> };
globals.__dootTagControllers ||= new Map();
export function saveTagDefinition(raw: unknown, id: string = randomUUID()) {
  if (!/^[a-zA-Z0-9_.-]{1,100}$/.test(id)) throw new Error("Invalid question set ID");
  const definition = tagDefinitionSchema.parse(raw),
    version = definitionVersion(definition);
  db.prepare(
    `INSERT INTO tag_question_sets(id,name,intent,version,definition_json,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,intent=excluded.intent,version=excluded.version,definition_json=excluded.definition_json,updated_at=excluded.updated_at`,
  ).run(id, definition.name, definition.intent, version, JSON.stringify(definition), now());
  return { id, version, ...definition };
}
export function tagDefinitions(): (TagDefinition & { id: string; version: string; baseInstructions: string })[] {
  if (!db.prepare("SELECT 1 FROM tag_question_sets WHERE id='general'").get())
    saveTagDefinition(DEFAULT_TAG_DEFINITION, "general");
  return (db.prepare("SELECT * FROM tag_question_sets ORDER BY name").all() as any[]).map((r) => {
    const d = json<TagDefinition>(r.definition_json, DEFAULT_TAG_DEFINITION);
    return { id: r.id, ...d, version: definitionVersion(d), baseInstructions: TAGGING_INSTRUCTIONS };
  });
}
function definition(id: string) {
  const d = tagDefinitions().find((d) => d.id === id);
  if (!d) throw new Error("Question set not found");
  return d;
}
function scope(account: string, folder: string): Ref[] {
  return db
    .prepare(
      `SELECT m.account,m.folder,m.uid,m.provider_id,m.sender,m.subject,m.date,COALESCE(s.uid_validity,'') uid_validity FROM messages m LEFT JOIN sync_state s ON s.account=m.account AND s.folder=m.folder WHERE m.present=1 AND m.folder=? ${account === "all" ? "" : "AND m.account=?"} ORDER BY m.account,m.date_ts DESC,m.uid`,
    )
    .all(...(account === "all" ? [folder] : [folder, account])) as Ref[];
}
export function startTagging(raw: unknown) {
  const input = taggingRunSchema.parse(raw),
    d = definition(input.definitionId);
  const fingerprint = hash(input),
    dedupe = `tagging:${input.commandId}`;
  const previous = db.prepare("SELECT id,payload_json FROM background_jobs WHERE dedupe_key=?").get(dedupe) as any;
  if (previous) {
    if (json<any>(previous.payload_json, {}).fingerprint !== fingerprint)
      throw new Error("Command ID already used for different tagging input");
    return getBackgroundJob(previous.id);
  }
  const refs = scope(input.account, input.folder);
  if (refs.some((r) => !r.uid_validity)) throw new Error("Sync every selected mailbox before starting tagging");
  const steps = [];
  for (let i = 0; i < refs.length; i += input.options.batchSize)
    steps.push({
      refs: refs.slice(i, i + input.options.batchSize),
      readBodies: input.readBodies,
      options: input.options,
      definition: d,
    });
  const job = enqueueBackgroundJob(
    "tagging",
    dedupe,
    {
      fingerprint,
      scope: { account: input.account, folder: input.folder, count: refs.length },
      definition: d,
      readBodies: input.readBodies,
      options: input.options,
    },
    steps,
    `Tag emails · ${d.name} · ${refs.length} messages`,
  );
  kickBackgroundJobs();
  return job;
}
export function resumeTagging(id: string) {
  const job = getBackgroundJob(id);
  if (job.kind !== "tagging") throw new Error("Not a tagging job");
  if (!["error", "cancelled"].includes(job.status)) return job;
  db.transaction(() => {
    db.prepare(
      "UPDATE background_steps SET status='queued',error=NULL WHERE job_id=? AND status IN ('error','cancelled')",
    ).run(id);
    db.prepare("UPDATE background_jobs SET status='queued',error=NULL,owner=NULL,updated_at=? WHERE id=?").run(
      now(),
      id,
    );
  }).immediate();
  kickBackgroundJobs();
  return getBackgroundJob(id);
}
export function cancelTagging(id: string) {
  const job = getBackgroundJob(id);
  if (job.kind !== "tagging") throw new Error("Not a tagging job");
  if (!["queued", "running"].includes(job.status)) return job;
  globals.__dootTagControllers!.get(id)?.abort();
  db.prepare("UPDATE background_jobs SET status='cancelled',updated_at=? WHERE id=?").run(now(), id);
  db.prepare("UPDATE background_steps SET status='cancelled' WHERE job_id=? AND status IN ('queued','running')").run(
    id,
  );
  db.prepare("UPDATE agent_sessions SET status='error',error='Tagging cancelled',updated_at=? WHERE id=?").run(
    now(),
    job.history_id,
  );
  return getBackgroundJob(id);
}
function tagsFor(questions: TagQuestion[], answers: Record<string, any>) {
  return questions.flatMap((q) => {
    const a = answers[q.id];
    if (!a) return [];
    if (a.type === "choice")
      return [
        {
          tag: `${q.tag}:${a.choice}`,
          question: q.id,
          confidence: a.confidence,
          probability: a.probabilities[a.choice] ?? null,
        },
      ];
    if (a.type === "bool" && a.probability >= 0.5)
      return [{ tag: q.tag, question: q.id, confidence: null, probability: a.probability }];
    return [];
  });
}
async function registryFor(jobId: string, options: Options) {
  const { getAgentModelRuntime } = await import("@/lib/agent-runtime");
  const runtime = await getAgentModelRuntime(),
    settings = settingsValue();
  const old = db
    .prepare("SELECT COUNT(*) calls,COALESCE(SUM(input_chars),0) chars FROM tag_call_cache WHERE job_id=?")
    .get(jobId) as any;
  const usage = (db.prepare("SELECT usage_json FROM tag_call_cache WHERE job_id=?").all(jobId) as any[]).reduce(
    (n, r) => n + (json<any>(r.usage_json, {}).cost?.total || 0),
    0,
  );
  const budget = { ...newClassifierBudget(), calls: old.calls, inputChars: old.chars, cost: usage };
  const registry = await createClassifierRegistry(
    runtime,
    settings,
    budget,
    await sqliteAgentCredentialStore.read("opencode-go"),
    undefined,
    {
      calls: 100000,
      questions: options.maxQuestions,
      inputChars: options.inputChars,
      runChars: 200000000,
      concurrent: options.concurrency,
      timeoutMs: 45000,
      cost: options.costBudget,
    },
  );
  const models = await registry.getAvailableOfType("classifier");
  if (!models.length) throw new Error("Configured classifier unavailable; check Settings → Classification");
  return { registry, model: models[0], modelKey: `${models[0].provider}/${models[0].id}` };
}
function assertActive(jobId: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if ((db.prepare("SELECT status FROM background_jobs WHERE id=?").get(jobId) as any)?.status === "cancelled")
    throw new Error("Tagging cancelled");
}
export async function executeTagBatch(
  jobId: string,
  input: any,
  runtime: Awaited<ReturnType<typeof registryFor>>,
  signal: AbortSignal,
) {
  const { registry, model, modelKey } = runtime,
    opts: Options = input.options,
    def: TagDefinition = input.definition;
  const version = input.definition.version || definitionVersion(def),
    records: any[] = [];
  let unavailable = 0;
  const synthetic = input.synthetic as any[] | undefined;
  for (const ref of input.refs || []) {
    const checkpoint = db
      .prepare("SELECT uid_validity FROM sync_state WHERE account=? AND folder=?")
      .get(ref.account, ref.folder) as any;
    const row = db
      .prepare("SELECT provider_id FROM messages WHERE account=? AND folder=? AND uid=? AND present=1")
      .get(ref.account, ref.folder, ref.uid) as any;
    if (!row || checkpoint?.uid_validity !== ref.uid_validity || row.provider_id !== ref.provider_id) {
      unavailable++;
      continue;
    }
    records.push({ ref });
  }
  assertActive(jobId, signal);
  if (input.readBodies && records.length) {
    try {
      const body = await readMessages(
        records.map((x) => ({ account: x.ref.account, folder: x.ref.folder, uid: x.ref.uid })),
      );
      const byRef = new Map(body.messages.map((m: any) => [JSON.stringify([m.account, m.folder, m.uid]), m]));
      for (const record of records)
        record.body = byRef.get(JSON.stringify([record.ref.account, record.ref.folder, record.ref.uid]));
    } catch {
      for (const record of records) record.bodyError = true;
    }
  }
  const examples = synthetic
    ? synthetic.map((sample) => {
        const evidence = { ...sample };
        delete evidence.expected_kind;
        return evidence;
      })
    : records.map((x, i) => {
        const text = String(x.body?.body_text || "");
        return {
          id: `m${i}`,
          sender: x.ref.sender,
          subject: x.ref.subject,
          date: x.ref.date,
          body_text: input.readBodies ? text.slice(0, opts.bodyChars) : undefined,
          attachments: input.readBodies
            ? x.body?.attachments?.map((a: any) => ({ filename: a.filename, content_type: a.content_type }))
            : undefined,
          evidence: {
            mode: x.body ? "body_excerpt" : "headers",
            body_total_chars: x.body ? text.length : null,
            supplied_chars: x.body ? Math.min(text.length, opts.bodyChars) : 0,
            body_unavailable: Boolean(x.bodyError),
            partial: x.body ? text.length > opts.bodyChars : true,
          },
        };
      });
  const evidenceHash = examples.map((x: any) => hash({ ...x, id: undefined, taggingVersion: 1 }));
  const answers: Record<string, any>[] = examples.map(() => ({}));
  const reused = new Set<number>();
  if (!synthetic)
    for (let i = 0; i < records.length; i++) {
      const old = db
        .prepare(
          "SELECT evidence_hash,answers_json FROM tag_results WHERE identity=? AND definition_version=? AND model_key=?",
        )
        .get(identity(records[i].ref), version, modelKey) as any;
      if (old?.evidence_hash === evidenceHash[i]) {
        answers[i] = json(old.answers_json, {});
        reused.add(i);
      }
    }
  let calls = 0;
  for (let stage = 0; stage < def.questions.length; stage++) {
    const pending: { i: number; q: TagQuestion }[] = [];
    for (let i = 0; i < examples.length; i++)
      if (!reused.has(i)) for (const q of selectedQuestions(def.questions, answers[i])) pending.push({ i, q });
    if (!pending.length) break;
    let cursor = 0;
    while (cursor < pending.length) {
      assertActive(jobId, signal);
      const selected = pending.slice(cursor, cursor + opts.maxQuestions);
      let context: any;
      for (;;) {
        const ids = [...new Set(selected.map((x) => x.i))];
        context = {
          state: {
            instructions: input.definition.baseInstructions || TAGGING_INSTRUCTIONS,
            intent: def.intent,
            evidence: ids.map((i) => examples[i]),
          },
          questions: Object.fromEntries(
            selected.map(({ i, q }) => [
              `m${i}.${q.id}`,
              { type: q.type, instructions: `Email ${examples[i].id}: ${q.instructions}`, criteria: q.criteria },
            ]),
          ),
        };
        if (JSON.stringify(context).length <= opts.inputChars) break;
        if (selected.length === 1)
          throw new Error("One question/evidence pair exceeds the input budget; reduce body excerpt size");
        selected.splice(Math.ceil(selected.length / 2));
      }
      const callHash = hash([modelKey, version, context]);
      const cached = db.prepare("SELECT answers_json FROM tag_call_cache WHERE hash=?").get(callHash) as any;
      let resultAnswers: any;
      if (cached) resultAnswers = json(cached.answers_json, {});
      else {
        const started = performance.now();
        let result: any;
        try {
          result = await registry.classify(model as any, context, { signal });
          if (result.stopReason !== "stop") throw new Error(result.errorMessage || `Classifier ${result.stopReason}`);
          resultAnswers = result.answers;
          for (const { i, q } of selected)
            if (!validTagAnswer(q, resultAnswers[`m${i}.${q.id}`]))
              throw new Error(
                "Classifier returned incomplete or invalid answers; saved results will be reused on resume",
              );
        } catch (error) {
          const bytes = Buffer.byteLength(JSON.stringify(context), "utf8");
          const estimate =
            (bytes * model.cost.input + (bytes * 2 + selected.length * 512) * model.cost.output) / 1_000_000;
          db.prepare(
            "INSERT INTO tag_call_cache(hash,job_id,model_key,answers_json,usage_json,question_count,input_chars,duration_ms,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
          ).run(
            `failed:${randomUUID()}`,
            jobId,
            modelKey,
            "{}",
            JSON.stringify(result?.usage || { cost: { total: estimate }, estimated: true }),
            selected.length,
            JSON.stringify(context).length,
            Math.round(performance.now() - started),
            now(),
          );
          throw error;
        }
        db.prepare(
          "INSERT OR IGNORE INTO tag_call_cache(hash,job_id,model_key,answers_json,usage_json,question_count,input_chars,duration_ms,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
        ).run(
          callHash,
          jobId,
          modelKey,
          JSON.stringify(resultAnswers),
          JSON.stringify(result.usage || {}),
          selected.length,
          JSON.stringify(context).length,
          Math.round(performance.now() - started),
          now(),
        );
        calls++;
      }
      for (const { i, q } of selected) {
        if (!validTagAnswer(q, resultAnswers[`m${i}.${q.id}`])) throw new Error("Invalid cached classifier answer");
        answers[i][q.id] = resultAnswers[`m${i}.${q.id}`];
      }
      cursor += selected.length;
    }
  }
  assertActive(jobId, signal);
  if (!synthetic)
    db.transaction(() => {
      const save = db.prepare(
        `INSERT INTO tag_results(identity,definition_version,model_key,account,folder,uid,uid_validity,evidence_hash,evidence_json,answers_json,tags_json,classified_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(identity,definition_version,model_key) DO UPDATE SET account=excluded.account,folder=excluded.folder,uid=excluded.uid,uid_validity=excluded.uid_validity,evidence_hash=excluded.evidence_hash,evidence_json=excluded.evidence_json,answers_json=excluded.answers_json,tags_json=excluded.tags_json,classified_at=excluded.classified_at`,
      );
      records.forEach((x, i) => {
        if (reused.has(i)) return;
        save.run(
          identity(x.ref),
          version,
          modelKey,
          x.ref.account,
          x.ref.folder,
          x.ref.uid,
          x.ref.uid_validity,
          evidenceHash[i],
          JSON.stringify({
            ...examples[i].evidence,
            sender_domain: (x.ref.sender.match(/@([^>\s]+)/)?.[1] || "").toLowerCase(),
          }),
          JSON.stringify(answers[i]),
          JSON.stringify([
            ...tagsFor(def.questions, answers[i]),
            ...(x.ref.sender.match(/@([a-z0-9-]+(?:\.[a-z0-9-]+)+)/i)?.[1]
              ? [
                  {
                    tag: `sender_domain:${x.ref.sender.match(/@([a-z0-9-]+(?:\.[a-z0-9-]+)+)/i)![1].toLowerCase()}`,
                    source: "header",
                    question: null,
                    confidence: null,
                    probability: null,
                  },
                ]
              : []),
          ]),
          now(),
        );
      });
    }).immediate();
  return {
    tagged: examples.length,
    reused: reused.size,
    unavailable,
    body_backed: examples.filter((e: any) => e.evidence?.mode === "body_excerpt").length,
    partial: examples.filter((e: any) => e.evidence?.partial).length,
    calls,
    model: modelKey,
    definition_version: version,
    ...(synthetic
      ? {
          synthetic: true,
          kind_matches: answers.filter((a, i) => a.kind?.choice === synthetic[i].expected_kind).length,
        }
      : {}),
  };
}
export async function executeTaggingWave(jobId: string, steps: any[], payload: any) {
  if (!steps.length) return { complete: true };
  const controller = new AbortController();
  globals.__dootTagControllers!.set(jobId, controller);
  try {
    const runtime = await registryFor(jobId, payload.options);
    const pending = steps.filter((s) => s.status === "queued").slice(0, payload.options.concurrency);
    const completed = await Promise.allSettled(
      pending.map(async (step) => {
        const claim = db
          .prepare("UPDATE background_steps SET status='running' WHERE job_id=? AND position=? AND status='queued'")
          .run(jobId, step.position);
        if (!claim.changes) return;
        try {
          const result = await executeTagBatch(jobId, json(step.input_json, {}), runtime, controller.signal);
          if ((db.prepare("SELECT status FROM background_jobs WHERE id=?").get(jobId) as any)?.status === "cancelled")
            return;
          db.prepare(
            "UPDATE background_steps SET status='complete',result_json=?,error=NULL WHERE job_id=? AND position=?",
          ).run(JSON.stringify(result), jobId, step.position);
        } catch (error) {
          if ((db.prepare("SELECT status FROM background_jobs WHERE id=?").get(jobId) as any)?.status !== "cancelled")
            db.prepare("UPDATE background_steps SET status='error',error=? WHERE job_id=? AND position=?").run(
              String((error as Error).message).slice(0, 1000),
              jobId,
              step.position,
            );
          throw error;
        }
      }),
    );
    if ((db.prepare("SELECT status FROM background_jobs WHERE id=?").get(jobId) as any)?.status === "cancelled")
      return { cancelled: true };
    const failed = completed.find((x) => x.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    return { complete: !db.prepare("SELECT 1 FROM background_steps WHERE job_id=? AND status<>'complete'").get(jobId) };
  } finally {
    globals.__dootTagControllers!.delete(jobId);
  }
}
export function tagJob(id: string) {
  const j = getBackgroundJob(id);
  if (j.kind !== "tagging") throw new Error("Not a tagging job");
  const payload = json<any>(
    (db.prepare("SELECT payload_json FROM background_jobs WHERE id=?").get(id) as any).payload_json,
    {},
  );
  const totals = { tagged: 0, reused: 0, unavailable: 0, body_backed: 0, partial: 0, calls: 0 };
  for (const s of j.steps)
    for (const k of Object.keys(totals) as (keyof typeof totals)[]) totals[k] += Number(s.result?.[k] || 0);
  const audit = db
    .prepare(
      "SELECT COUNT(*) requests,COALESCE(SUM(question_count),0) questions,COALESCE(SUM(input_chars),0) input_chars,COALESCE(SUM(duration_ms),0) provider_ms FROM tag_call_cache WHERE job_id=?",
    )
    .get(id);
  return {
    ...j,
    performance: audit,
    steps: j.steps.filter((s: any) => s.status === "error").map((s: any) => ({ position: s.position, error: s.error })),
    scope: payload.scope,
    definition: {
      id: payload.definition.id,
      name: payload.definition.name,
      version: payload.definition.version || definitionVersion(payload.definition),
    },
    readBodies: payload.readBodies,
    options: payload.options,
    counts: totals,
  };
}
export function tagView(account = "all", folder = "INBOX", definitionId = "general", tag = "", offset = 0, limit = 50) {
  const d = definition(definitionId),
    refs = scope(account, folder),
    seen = new Set<string>(),
    rows: any[] = [],
    facets = new Map<string, number>();
  let tagged = 0,
    uncertain = 0;
  const find = db.prepare(
    "SELECT * FROM tag_results WHERE identity=? AND definition_version=? ORDER BY classified_at DESC LIMIT 1",
  );
  for (const ref of refs) {
    const id = identity(ref);
    if (seen.has(id)) continue;
    seen.add(id);
    const result = find.get(id, d.version) as any;
    if (!result) continue;
    tagged++;
    const tags = json<any[]>(result.tags_json, []),
      answers = json<Record<string, any>>(result.answers_json, {});
    if (
      Object.values(answers).some(
        (a) => a.choice === "unknown" || (typeof a.confidence === "number" && a.confidence < 0.5),
      )
    )
      uncertain++;
    for (const tag of new Set<string>(tags.map((t) => t.tag))) facets.set(tag, (facets.get(tag) || 0) + 1);
    if (!tag || tags.some((t) => t.tag === tag))
      rows.push({
        ...ref,
        tags,
        answers,
        evidence: json(result.evidence_json, {}),
        model: result.model_key,
        classified_at: result.classified_at,
      });
  }
  return {
    scope: { account, folder, total: seen.size },
    tagged,
    untagged: seen.size - tagged,
    with_unknown_answers: uncertain,
    facets: [...facets].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count),
    messages: rows.slice(offset, offset + limit),
    matching: rows.length,
    next_offset: offset + limit < rows.length ? offset + limit : null,
    definition: { id: d.id, name: d.name, version: d.version },
  };
}
export function benchmarkTagging(commandId: string, options: Partial<Options> = {}) {
  const opts = taggingOptionsSchema.parse(options),
    d = { ...DEFAULT_TAG_DEFINITION, version: definitionVersion(DEFAULT_TAG_DEFINITION) };
  const samples = [
    {
      sender: "shop@example.test",
      subject: "Payment received",
      body_text: "We received your payment. This is your receipt; no further action is required.",
      expected_kind: "receipt",
    },
    {
      sender: "news@example.test",
      subject: "Weekly editorial roundup",
      body_text: "Your weekly newsletter of public articles. Optional reading, no reply requested.",
      expected_kind: "newsletter",
    },
    {
      sender: "person@example.test",
      subject: "Please confirm",
      body_text: "Please reply to confirm whether you approve the attached proposal by Friday.",
      expected_kind: "request",
    },
    {
      sender: "security@example.test",
      subject: "New device login",
      body_text:
        "A new device signed into your account. If this was not you, review your account access. Recognition is unknown.",
      expected_kind: "security",
    },
  ];
  const steps = [1, 4, 8].map((size) => ({
    synthetic: Array.from({ length: size }, (_, i) => ({
      ...samples[i % samples.length],
      id: `m${i}`,
      date: "2026-01-01",
      evidence: { mode: "synthetic", partial: false },
    })),
    refs: [],
    readBodies: false,
    options: opts,
    definition: d,
  }));
  const j = enqueueBackgroundJob(
    "tagging",
    `tag-benchmark:${commandId}`,
    { options: opts, definition: d, scope: { synthetic: true, count: 13 }, benchmark: true },
    steps,
    "Synthetic tagging benchmark",
  );
  kickBackgroundJobs();
  return j;
}
