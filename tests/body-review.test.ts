// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const directory = mkdtempSync(path.join(tmpdir(), "doot-body-review-"));
process.env.DOOT_DATABASE_PATH = path.join(directory, "cache.sqlite");
const { db } = await import("@/lib/database");
const { createApprovedBodyReview, readReviewNext, recordReviewDecisions, reviewProgress } = await import(
  "@/lib/body-review"
);
const refs = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ account: "synthetic", folder: "INBOX", uid: String(index + 1) }));
function approve(count: number, id = "snapshot", headers = false) {
  const messages = headers
    ? refs(count).map((ref) => ({
        ...ref,
        sender: "Synthetic <sender@example.test>",
        subject: `Snapshot ${ref.uid}`,
        date: "Mon, 01 Jun 2026 00:00:00 +0000",
      }))
    : refs(count);
  db.prepare(
    "INSERT OR IGNORE INTO agent_sessions(id,title,started_at,updated_at) VALUES('session-test','Synthetic','now','now')",
  ).run();
  db.prepare(
    "INSERT INTO agent_events(session_id,event_type,metadata_json,created_at) VALUES('session-test','body_read_requested',?,'now')",
  ).run(JSON.stringify({ request: { id, messages } }));
  db.prepare("INSERT INTO app_state(key,value_json) VALUES(?,?)").run(
    `body-decision:session-test:${id}`,
    '{"status":"approved"}',
  );
  createApprovedBodyReview("session-test", id);
  return messages;
}
const reader = (length = 80) =>
  vi.fn(async (messages: any[]) => ({ messages: messages.map((ref) => ({ ...ref, body_text: "x".repeat(length) })) }));
beforeEach(() => {
  vi.useRealTimers();
  db.exec("DELETE FROM app_state; DELETE FROM agent_events; DELETE FROM agent_sessions; DELETE FROM messages;");
});
afterAll(() => {
  db.close();
  delete (globalThis as any).__emailAgentDatabase;
  delete process.env.DOOT_DATABASE_PATH;
  rmSync(directory, { recursive: true, force: true });
});

describe("application-managed approved body review", () => {
  it("returns immutable approved headers in ledger pages without reading bodies", () => {
    approve(2, "headers", true);
    const page = reviewProgress("session-test", "headers", 1, 1);
    expect(page.bodies_read).toBe(0);
    expect(page.messages).toHaveLength(1);
    expect(page.messages[0]).toMatchObject({
      uid: "2",
      sender: "Synthetic <sender@example.test>",
      subject: "Snapshot 2",
      date: "Mon, 01 Jun 2026 00:00:00 +0000",
      initial_read: false,
    });
    expect(page.messages[0]).not.toHaveProperty("body_text");
    db.prepare(
      "INSERT INTO messages(account,account_email,folder,uid,sender,subject,date,fetched_at) VALUES(?,?,?,?,?,?,?,?)",
    ).run(
      "synthetic",
      "synthetic@example.test",
      "INBOX",
      "2",
      "Changed <changed@example.test>",
      "New header",
      "Tue, 02 Jun 2026 00:00:00 +0000",
      "now",
    );
    expect(reviewProgress("session-test", "headers", 1, 1).messages[0]).toMatchObject({
      sender: "Synthetic <sender@example.test>",
      subject: "Snapshot 2",
      date: "Mon, 01 Jun 2026 00:00:00 +0000",
    });
    expect(() => reviewProgress("another-session", "headers")).toThrow("approval");
  });
  it("reads and records all 157 once with one exact approval, across turn boundaries", async () => {
    const messages = approve(157);
    const read = reader();
    const supplied: string[] = [];
    for (let call = 0; call < 40; call++) {
      const result = await readReviewNext(
        "session-test",
        "snapshot",
        `turn-${Math.floor(call / 10)}:call-${call}`,
        read,
      );
      if (!result.messages.length) break;
      supplied.push(...result.messages.map((message: any) => message.uid));
      recordReviewDecisions(
        "session-test",
        "snapshot",
        result.messages.map((message: any) => ({
          account: message.account,
          folder: message.folder,
          uid: message.uid,
          disposition: "delete",
          reason: "Synthetic bulk newsletter",
        })),
      );
    }
    expect(supplied).toEqual(messages.map((message) => message.uid));
    expect(new Set(supplied).size).toBe(157);
    expect(read).toHaveBeenCalledTimes(32);
    expect(reviewProgress("session-test", "snapshot")).toMatchObject({
      total: 157,
      bodies_read: 157,
      fully_read: 157,
      decided: 157,
      unread: 0,
      dispositions: { delete: 157 },
    });
    expect(db.prepare("SELECT count(*) count FROM actions").get()).toEqual({ count: 0 });
    expect(() => reviewProgress("another-session", "snapshot")).toThrow("approval");
  });

  it("follows long-body cursors, tracks contiguous ranges and stops on the final page", async () => {
    approve(1);
    const read = reader(35_246);
    const initial = await readReviewNext("session-test", "snapshot", "initial", read);
    expect(initial.messages[0]).toMatchObject({ body_offset: 0, body_next_offset: 2000, body_has_more: true });
    expect(initial.progress).toMatchObject({ bodies_read: 1, fully_read: 0 });
    expect((await readReviewNext("session-test", "snapshot", "initial-again", read)).messages).toEqual([]);
    const offsets: number[] = [];
    for (let call = 0; call < 10; call++) {
      const result = await readReviewNext("session-test", "snapshot", `full-${call}`, read, { depth: "full" });
      if (!result.messages.length) break;
      offsets.push(result.messages[0].body_offset);
      if (!result.messages[0].body_has_more) {
        expect(result.messages[0]).toMatchObject({
          body_truncated: true,
          body_next_offset: null,
          body_range_end: 35_246,
        });
      }
    }
    expect(offsets).toEqual([2000, 8000, 14000, 20000, 26000, 32000]);
    expect(reviewProgress("session-test", "snapshot").messages[0]).toMatchObject({
      fully_read: true,
      covered_ranges: [[0, 35_246]],
      next_body_offset: null,
    });
    expect(read).toHaveBeenCalledTimes(7);
  });

  it("recovers fully supplied but undecided evidence without inflating coverage or changing decisions", async () => {
    const messages = approve(2);
    const read = reader();
    await readReviewNext("session-test", "snapshot", "supplied", read);
    expect(reviewProgress("session-test", "snapshot")).toMatchObject({ fully_read: 2, decided: 0 });
    const result = await readReviewNext("session-test", "snapshot", "recover", read, {
      depth: "reread",
      messages: [messages[0]],
    });
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]).toMatchObject({ uid: "1", body_offset: 0, body_text: "x".repeat(80) });
    recordReviewDecisions("session-test", "snapshot", [
      { ...messages[0], disposition: "retain", reason: "Recovered synthetic evidence" },
    ]);
    const again = await readReviewNext("session-test", "snapshot", "reassess", read, {
      depth: "reread",
      messages: [messages[0]],
    });
    expect(again.progress).toMatchObject({ bodies_read: 2, fully_read: 2, decided: 1 });
    expect(reviewProgress("session-test", "snapshot").messages[0]).toMatchObject({
      covered_ranges: [[0, 80]],
      verdict: { disposition: "retain", reason: "Recovered synthetic evidence" },
    });
    expect(db.prepare("SELECT count(*) count FROM actions").get()).toEqual({ count: 0 });
  });

  it("can recover a specific long-body page after coverage is complete", async () => {
    const messages = approve(1);
    const read = reader(9000);
    await readReviewNext("session-test", "snapshot", "first", read, { depth: "full" });
    await readReviewNext("session-test", "snapshot", "tail", read, { depth: "full" });
    const result = await readReviewNext("session-test", "snapshot", "recover-page", read, {
      depth: "reread",
      messages,
      body_offset: 6000,
      chars: 1000,
    });
    expect(result.messages[0]).toMatchObject({ body_offset: 6000, body_next_offset: 7000, body_has_more: true });
    expect(result.progress).toMatchObject({ bodies_read: 1, fully_read: 1, decided: 0 });
    expect(reviewProgress("session-test", "snapshot").messages[0].covered_ranges).toEqual([[0, 9000]]);
  });

  it("requires explicit in-scope references and valid offsets for rereads before invoking its reader", async () => {
    const messages = approve(1);
    const read = reader();
    for (const options of [
      { depth: "reread" as const },
      { depth: "reread" as const, messages: [] },
      { depth: "reread" as const, messages, body_offset: -1 },
      { depth: "reread" as const, messages, body_offset: 0.5 },
      { depth: "initial" as const, messages, body_offset: 0 },
      { depth: "reread" as const, messages: [{ ...messages[0], uid: "999" }] },
      { depth: "reread" as const, messages: [{ ...messages[0], folder: "Archive" }] },
    ])
      await expect(readReviewNext("session-test", "snapshot", "invalid", read, options)).rejects.toThrow();
    await expect(
      readReviewNext("another-session", "snapshot", "other", read, { depth: "reread", messages }),
    ).rejects.toThrow("approval");
    expect(read).not.toHaveBeenCalled();
  });

  it("does not silently add new arrivals to a saved scope", async () => {
    approve(1);
    db.prepare("UPDATE agent_events SET metadata_json=? WHERE event_type='body_read_requested'").run(
      JSON.stringify({ request: { id: "snapshot", messages: refs(2) } }),
    );
    expect(createApprovedBodyReview("session-test", "snapshot").total).toBe(1);
    await expect(
      readReviewNext("session-test", "snapshot", "outside", reader(), { messages: [refs(2)[1]] }),
    ).rejects.toThrow("outside");
    await expect(
      readReviewNext("session-test", "snapshot", "wrong-folder", reader(), {
        messages: [{ ...refs(1)[0], folder: "Trash" }],
      }),
    ).rejects.toThrow("outside");
  });

  it("finds supplied undecided evidence beyond the first ledger page with global counters intact", async () => {
    approve(60);
    const read = reader();
    for (let batch = 0; batch < 11; batch++) {
      const result = await readReviewNext("session-test", "snapshot", `batch-${batch}`, read);
      if (batch < 10)
        recordReviewDecisions(
          "session-test",
          "snapshot",
          result.messages.map((ref: any) => ({ ...ref, disposition: "retain", reason: "Synthetic record" })),
        );
    }
    const calls = read.mock.calls.length;
    const pending = reviewProgress("session-test", "snapshot", 0, 2, "supplied_undecided");
    expect(pending).toMatchObject({
      total: 60,
      bodies_read: 55,
      fully_read: 55,
      decided: 50,
      pending_decisions: 10,
      filter: "supplied_undecided",
      filtered_total: 5,
      next_offset: 2,
    });
    expect(pending.messages.map((item) => item.uid)).toEqual(["51", "52"]);
    expect(
      reviewProgress("session-test", "snapshot", 2, 2, "supplied_undecided").messages.map((item) => item.uid),
    ).toEqual(["53", "54"]);
    expect(reviewProgress("session-test", "snapshot", 0, 50, "undecided")).toMatchObject({
      filtered_total: 10,
      next_offset: null,
    });
    recordReviewDecisions("session-test", "snapshot", [
      { ...refs(60)[50], disposition: "retain", reason: "Recovered synthetic record" },
    ]);
    expect(reviewProgress("session-test", "snapshot", 0, 50, "supplied_undecided")).toMatchObject({
      total: 60,
      filtered_total: 4,
      decided: 51,
    });
    expect(read).toHaveBeenCalledTimes(calls);
    expect(() => reviewProgress("another-session", "snapshot", 0, 5, "supplied_undecided")).toThrow("approval");
    expect(() => reviewProgress("session-test", "snapshot", 0, 5, "invalid" as any)).toThrow("page");
  });

  it("requires saved explicit approval and rolls back mixed invalid decisions", async () => {
    expect(() => createApprovedBodyReview("session-test", "absent")).toThrow("approval");
    approve(2);
    const verdict = { ...refs(2)[0], disposition: "delete" as const, reason: "Synthetic" };
    expect(() => recordReviewDecisions("session-test", "snapshot", [verdict])).toThrow("Read the initial");
    await readReviewNext("session-test", "snapshot", "read", reader());
    expect(() => recordReviewDecisions("session-test", "snapshot", [verdict, { ...verdict, uid: "999" }])).toThrow(
      "inside",
    );
    expect(reviewProgress("session-test", "snapshot").decided).toBe(0);
    recordReviewDecisions("session-test", "snapshot", [verdict]);
    recordReviewDecisions("session-test", "snapshot", [{ ...verdict, disposition: "uncertain" }]);
    expect(reviewProgress("session-test", "snapshot")).toMatchObject({
      decided: 1,
      dispositions: { delete: 0, uncertain: 1 },
    });
  });

  it("replays a completed call without advancing to different messages", async () => {
    approve(10);
    const read = reader();
    const first = await readReviewNext("session-test", "snapshot", "call", read);
    const replay = await readReviewNext("session-test", "snapshot", "call", read);
    expect(replay.messages).toEqual(first.messages);
    expect(replay.progress.bodies_read).toBe(5);
    const next = await readReviewNext("session-test", "snapshot", "next", read);
    expect(next.messages[0].uid).toBe("6");
  });

  it("reserves disjoint chunks for concurrent calls and releases failed reads", async () => {
    approve(10);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = readReviewNext("session-test", "snapshot", "first", async (messages) => {
      await gate;
      return reader()(messages);
    });
    const duplicate = await readReviewNext("session-test", "snapshot", "first", reader());
    expect(duplicate.status).toBe("busy");
    const second = await readReviewNext("session-test", "snapshot", "second", reader());
    expect(second.messages.map((message) => message.uid)).toEqual(["6", "7", "8", "9", "10"]);
    release();
    await first;
    expect(reviewProgress("session-test", "snapshot").bodies_read).toBe(10);
    approve(1, "failure");
    await expect(
      readReviewNext("session-test", "failure", "failed", async () => {
        throw Error("Synthetic transport failure");
      }),
    ).rejects.toThrow("transport");
    expect((await readReviewNext("session-test", "failure", "retry", reader())).messages[0].uid).toBe("1");
  });

  it("recovers an expired reservation without allowing its late response to corrupt the retry", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1000);
    approve(1);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stale = readReviewNext("session-test", "snapshot", "call", async (messages) => {
      await gate;
      return reader()(messages);
    });
    vi.mocked(Date.now).mockReturnValue(122000);
    const retried = await readReviewNext("session-test", "snapshot", "call", reader());
    expect(retried.progress.fully_read).toBe(1);
    release();
    await expect(stale).rejects.toThrow("reservation expired");
    expect((await readReviewNext("session-test", "snapshot", "call", reader())).messages[0].uid).toBe("1");
    vi.restoreAllMocks();
  });
});
