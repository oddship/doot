// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ classify: vi.fn(), read: vi.fn(), fail: false }));
const model = {
  type: "classifier",
  provider: "opencode",
  id: "jev-1.13-free",
  name: "Jev",
  api: "typesafe-system-one",
  input: ["text"],
  contextWindow: 32000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
vi.mock("@/lib/agent-runtime", () => ({
  getAgentModelRuntime: async () => ({
    getAvailableOfType: async () => [model],
    getModelsOfType: () => [model],
    classify: fake.classify,
  }),
}));
vi.mock("@/lib/imap", () => ({
  readMessages: fake.read,
  createMailboxActionSession: () => ({ close: async () => {} }),
  appendImapDraft: vi.fn(),
  applyMailboxActions: vi.fn(),
  mutateAccountFolder: vi.fn(),
}));
const dir = mkdtempSync(path.join(tmpdir(), "doot-tags-"));
process.env.DOOT_DATABASE_PATH = path.join(dir, "cache.db");
const { db } = await import("@/lib/database");
const { kickBackgroundJobs, recoverBackgroundJobs } = await import("@/lib/background-jobs");
const { benchmarkTagging, startTagging, saveTagDefinition, tagView, tagJob, resumeTagging, tagDefinitions } =
  await import("@/lib/tagging");
const { tagDefinitionSchema, definitionVersion, selectedQuestions, validTagAnswer } = await import(
  "@/lib/tagging-questions"
);
const pack = {
  name: "Intent lens",
  intent: "Find relevant content without performing any mailbox action",
  questions: [
    {
      id: "kind",
      tag: "content",
      type: "choice",
      instructions: "What kind of email?",
      criteria: { receipt: "Completed record", newsletter: "Optional reading", unknown: "Insufficient evidence" },
    },
    {
      id: "paid",
      tag: "payment",
      type: "choice",
      instructions: "Which state is explicitly described?",
      criteria: { confirmed: "Explicit completion", unknown: "Not established" },
      when: { question: "kind", values: ["receipt"] },
    },
  ],
};
function message(uid: string, folder = "INBOX", provider = "") {
  db.prepare(
    "INSERT INTO messages(account,account_email,uid,folder,sender,subject,date,provider_id,unread,present,fetched_at) VALUES('demo','demo@example.test',?,?, 'shop@example.test','Receipt','2026-01-01',?,1,1,'now')",
  ).run(uid, folder, provider);
}
beforeEach(async () => {
  await kickBackgroundJobs();
  db.exec(
    "DELETE FROM background_steps;DELETE FROM background_jobs;DELETE FROM agent_events;DELETE FROM agent_sessions;DELETE FROM tag_results;DELETE FROM tag_call_cache;DELETE FROM tag_question_sets;DELETE FROM messages;DELETE FROM sync_state;DELETE FROM app_state;DELETE FROM settings;",
  );
  fake.fail = false;
  fake.read.mockReset().mockImplementation(async (refs: any[]) => ({
    messages: refs.map((r) => ({
      ...r,
      body_text: "Payment completed. No further action required.",
      attachments: [],
    })),
  }));
  fake.classify.mockReset().mockImplementation(async (_m: any, c: any) => {
    if (fake.fail) throw new Error("Provider temporarily unavailable");
    return {
      stopReason: "stop",
      answers: Object.fromEntries(
        Object.entries(c.questions).map(([id, q]: [string, any]) => {
          const preferred = id.endsWith(".kind") ? "receipt" : "confirmed";
          const choice = Object.hasOwn(q.criteria, preferred) ? preferred : Object.keys(q.criteria)[0];
          return [
            id,
            {
              type: "choice",
              choice,
              confidence: 0.9,
              probabilities: Object.fromEntries(Object.keys(q.criteria).map((k) => [k, k === choice ? 1 : 0])),
            },
          ];
        }),
      ),
      usage: { cost: { total: 0 } },
    };
  });
  db.prepare("INSERT INTO sync_state(account,folder,uid_validity) VALUES('demo','INBOX','7')").run();
  saveTagDefinition(pack, "intent");
});
afterAll(() => {
  db.close();
  delete (globalThis as any).__emailAgentDatabase;
  delete process.env.DOOT_DATABASE_PATH;
  rmSync(dir, { recursive: true, force: true });
});
const run = (commandId: string, extra: any = {}) =>
  startTagging({
    commandId,
    definitionId: "intent",
    options: { batchSize: 2, concurrency: 1, maxQuestions: 32 },
    ...extra,
  });
describe("generic tag questions", () => {
  it("validates atomic condition dependencies and keeps versions independent of transport metadata", () => {
    expect(tagDefinitionSchema.safeParse(pack).success).toBe(true);
    expect(tagDefinitionSchema.safeParse({ ...pack, questions: [pack.questions[1], pack.questions[0]] }).success).toBe(
      false,
    );
    expect(definitionVersion(pack as any)).toBe(definitionVersion({ ...pack, id: "a", version: "transport" } as any));
    expect(selectedQuestions(pack.questions as any, { kind: { choice: "newsletter" } }).length).toBe(0);
    expect(
      validTagAnswer(pack.questions[0] as any, {
        type: "choice",
        choice: "invented",
        confidence: 1,
        probabilities: { invented: 1 },
      }),
    ).toBe(false);
  });
  it("uses editable question sets rather than a hardcoded result profile", () => {
    expect(tagDefinitions().some((d) => d.id === "intent")).toBe(true);
    saveTagDefinition({ ...pack, name: "New intent" }, "intent");
    expect(tagDefinitions().find((d) => d.id === "intent")?.name).toBe("New intent");
  });
});
it("withholds benchmark labels and keeps synthetic evaluation out of mailbox tags", async () => {
  const j = benchmarkTagging("held-out", { concurrency: 1 });
  await kickBackgroundJobs();
  expect(tagJob(j.id).status).toBe("complete");
  expect(JSON.stringify(fake.classify.mock.calls)).not.toContain("expected_kind");
  expect((db.prepare("SELECT COUNT(*) n FROM tag_results").get() as any).n).toBe(0);
  expect(fake.read).not.toHaveBeenCalled();
});
describe("application-owned snapshot tagging", () => {
  it("shares evidence across questions, saves conditional answers and probabilities, and preserves mail state", async () => {
    message("1");
    message("2");
    const job = run("one", { readBodies: true });
    message("3");
    await kickBackgroundJobs();
    const j = tagJob(job.id);
    expect(j.status).toBe("complete");
    expect(j.counts.tagged).toBe(2);
    expect(fake.classify).toHaveBeenCalledTimes(2);
    expect(Object.keys(fake.classify.mock.calls[0][1].questions)).toHaveLength(2);
    expect(fake.read.mock.calls.flatMap((x) => x[0]).map((r: any) => r.uid)).toEqual(["1", "2"]);
    const view = tagView("all", "INBOX", "intent");
    expect(view.tagged).toBe(2);
    expect(view.untagged).toBe(1);
    expect(view.messages[0].tags.map((t: any) => t.tag)).toContain("payment:confirmed");
    expect(view.messages[0].answers.kind.probabilities.receipt).toBe(1);
    expect(db.prepare("SELECT SUM(unread) unread,SUM(present) present FROM messages").get()).toEqual({
      unread: 3,
      present: 3,
    });
    expect((db.prepare("SELECT COUNT(*) n FROM actions").get() as any).n).toBe(0);
  });
  it("does not use cached bodies without explicit content consent", async () => {
    message("1");
    db.prepare("UPDATE messages SET body_text='secret cached content',body_fetched=1").run();
    const job = run("headers");
    await kickBackgroundJobs();
    expect(tagJob(job.id).status).toBe("complete");
    expect(fake.read).not.toHaveBeenCalled();
    expect(JSON.stringify(fake.classify.mock.calls)).not.toContain("secret cached content");
    expect(tagView("all", "INBOX", "intent").messages[0].evidence.mode).toBe("headers");
  });
  it("reuses unchanged answers and rejects command ID substitution", async () => {
    message("1");
    const first = run("first", { readBodies: true });
    await kickBackgroundJobs();
    const calls = fake.classify.mock.calls.length;
    const second = run("second", { readBodies: true });
    await kickBackgroundJobs();
    expect(tagJob(second.id).counts.reused).toBe(1);
    expect(fake.classify).toHaveBeenCalledTimes(calls);
    expect(run("first", { readBodies: true }).id).toBe(first.id);
    expect(() => run("first")).toThrow(/different tagging input/);
  });
  it("freezes questions while allowing new intent to evolve independently", async () => {
    message("1");
    const job = run("snapshot");
    saveTagDefinition({ ...pack, name: "Changed question set" }, "intent");
    await kickBackgroundJobs();
    expect(tagJob(job.id).definition.name).toBe("Intent lens");
    expect(tagView("all", "INBOX", "intent").tagged).toBe(0);
  });
  it("resumes read-only errors and survives app restart without replaying completed work", async () => {
    message("1");
    fake.fail = true;
    const job = run("resume");
    await kickBackgroundJobs();
    expect(tagJob(job.id).status).toBe("error");
    fake.fail = false;
    resumeTagging(job.id);
    await kickBackgroundJobs();
    expect(tagJob(job.id).status).toBe("complete");
    db.prepare("UPDATE background_jobs SET status='running',owner='old-process' WHERE id=?").run(job.id);
    recoverBackgroundJobs();
    await kickBackgroundJobs();
    expect(tagJob(job.id).status).toBe("complete");
    expect(tagJob(job.id).counts.tagged).toBe(1);
  });
  it("holds changed mailbox identities instead of classifying a reused UID", async () => {
    message("1");
    const job = run("changed", { readBodies: true });
    db.prepare("UPDATE sync_state SET uid_validity='8'").run();
    await kickBackgroundJobs();
    expect(tagJob(job.id).counts.unavailable).toBe(1);
    expect(fake.read).not.toHaveBeenCalled();
    expect(fake.classify).not.toHaveBeenCalled();
  });
  it("tags an empty Inbox without needing a model call", async () => {
    const job = run("zero");
    await kickBackgroundJobs();
    expect(tagJob(job.id).status).toBe("complete");
    expect(tagView("all", "INBOX", "intent").scope.total).toBe(0);
    expect(fake.classify).not.toHaveBeenCalled();
  });
  it("reuses stable provider identity across folder moves without transferring tags across accounts", async () => {
    message("1", "INBOX", "stable");
    const job = run("move");
    await kickBackgroundJobs();
    expect(tagJob(job.id).status).toBe("complete");
    db.prepare("UPDATE messages SET folder='Archive',uid='99'").run();
    db.prepare("INSERT INTO sync_state(account,folder,uid_validity) VALUES('demo','Archive','12')").run();
    expect(tagView("all", "Archive", "intent").tagged).toBe(1);
    db.prepare("UPDATE messages SET account='other'").run();
    db.prepare("INSERT INTO sync_state(account,folder,uid_validity) VALUES('other','Archive','12')").run();
    expect(tagView("all", "Archive", "intent").tagged).toBe(0);
  });
});
