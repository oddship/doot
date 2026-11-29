"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Badge, Button, Card, Input, Label, PageHeader } from "@/components/ui";
import { saveAgentHandoff } from "@/lib/client-agent-handoff";
import { apiJson, errorMessage } from "@/lib/client-api";
import { navigateClient } from "@/lib/client-navigation";

export function TaggingClient() {
  const [data, setData] = useState<any>(null),
    [sets, setSets] = useState<any[]>([]),
    [setId, setSetId] = useState("general"),
    [folder, setFolder] = useState("INBOX"),
    [tag, setTag] = useState("");
  const [job, setJob] = useState<any>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [intent, setIntent] = useState("");
  const [readBodies, setReadBodies] = useState(false),
    [batchSize, setBatchSize] = useState(8),
    [concurrency, setConcurrency] = useState(2),
    [bodyChars, setBodyChars] = useState(4000),
    [maxQuestions, setMaxQuestions] = useState(192),
    [inputChars, setInputChars] = useState(96000),
    [costBudget, setCostBudget] = useState(1);
  const [selected, setSelected] = useState<any>(null);
  const [offset, setOffset] = useState(0);
  async function refresh() {
    const p = new URLSearchParams({
      definitionId: setId,
      folder,
      limit: "50",
      offset: String(offset),
      ...(tag ? { tag } : {}),
    });
    setData(await apiJson(`/api/v1/tagging?${p}`));
  }
  useEffect(() => {
    const run = new URLSearchParams(window.location.search).get("run");
    if (run)
      void apiJson<any>(`/api/v1/tagging/runs/${encodeURIComponent(run)}`)
        .then((d) => {
          const j = d.job;
          setJob(j);
          if (!j) return;
          setReadBodies(Boolean(j.readBodies));
          if (j.scope?.folder) setFolder(j.scope.folder);
          if (j.definition?.id) setSetId(j.definition.id);
          if (j.options) {
            setBatchSize(j.options.batchSize);
            setConcurrency(j.options.concurrency);
            setBodyChars(j.options.bodyChars);
            setMaxQuestions(j.options.maxQuestions);
            setInputChars(j.options.inputChars);
            setCostBudget(j.options.costBudget);
          }
        })
        .catch((e) => setError(errorMessage(e, "Could not restore saved run")));
  }, []);
  useEffect(() => {
    void apiJson<any>("/api/v1/tagging/definitions")
      .then((d) => setSets(d.definitions))
      .catch((e) => setError(errorMessage(e, "Could not load question sets")));
  }, []);
  useEffect(() => {
    let active = true;
    const p = new URLSearchParams({
      definitionId: setId,
      folder,
      limit: "50",
      offset: String(offset),
      ...(tag ? { tag } : {}),
    });
    void apiJson(`/api/v1/tagging?${p}`)
      .then((d) => {
        if (active) setData(d);
      })
      .catch((e) => {
        if (active) setError(errorMessage(e, "Could not load tags"));
      });
    return () => {
      active = false;
    };
  }, [setId, folder, tag, offset]);
  useEffect(() => setOffset(0), [setId, folder, tag]);
  useEffect(() => {
    if (!job || !["queued", "running"].includes(job.status)) return;
    let active = true;
    const poll = async () => {
      try {
        const d = await apiJson<any>(`/api/v1/tagging/runs/${job.id}`);
        if (active) {
          setJob(d.job);
          await refresh();
        }
      } catch (e) {
        if (active) setError(errorMessage(e, "Could not refresh progress"));
      }
    };
    const timer = setInterval(() => void poll(), 3000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [job?.id, job?.status, setId, folder, tag, offset]);
  async function start() {
    setBusy(true);
    setError("");
    try {
      const d = await apiJson<any>("/api/v1/tagging/runs", {
        method: "POST",
        json: {
          commandId: crypto.randomUUID(),
          folder,
          definitionId: setId,
          readBodies,
          options: { batchSize, concurrency, bodyChars, maxQuestions, inputChars, costBudget },
        },
      });
      setJob(d.job);
      window.history.replaceState(window.history.state, "", `/tags?run=${encodeURIComponent(d.job.id)}`);
    } catch (e) {
      setError(errorMessage(e, "Could not start tagging"));
    } finally {
      setBusy(false);
    }
  }
  async function control(action: "cancel" | "resume") {
    try {
      const d = await apiJson<any>(`/api/v1/tagging/runs/${job.id}/${action}`, {
        method: "POST",
        json: { confirm: true },
      });
      setJob(d.job);
    } catch (e) {
      setError(errorMessage(e, "Could not update job"));
    }
  }
  const current = sets.find((s) => s.id === setId);
  return (
    <main
      className="page-stack"
      style={{ maxWidth: 1280, margin: "0 auto", padding: "28px 24px 64px", display: "grid", gap: 20 }}
    >
      <PageHeader
        title="Tags"
        description="Ask reusable questions about your mail, then make decisions using the answers."
      />
      {error ? <p role="alert">{error}</p> : null}
      <Card style={{ padding: 20, display: "grid", gap: 14 }}>
        <h2>Tag a mailbox snapshot</h2>
        <div className="toolbar">
          <Label>
            Question set{" "}
            <select
              value={setId}
              onChange={(e) => {
                setSetId(e.target.value);
                setTag("");
              }}
            >
              {sets.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </Label>
          <Label>
            Folder <Input value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="INBOX" />
          </Label>
        </div>
        <p>
          {data
            ? `${data.scope.total} cached messages in this folder across connected accounts. ${data.tagged} have answers for this question set; ${data.untagged} remain.`
            : "Loading coverage…"}
        </p>
        <Label>
          <input type="checkbox" checked={readBodies} onChange={(e) => setReadBodies(e.target.checked)} /> Allow
          read-only email content access for this exact snapshot. Reads preserve unread state; available text is
          excerpted and attachment contents are not read.
        </Label>
        <details>
          <summary>Batch settings</summary>
          <div style={{ display: "flex", gap: 14, flexWrap: "wrap", paddingTop: 12 }}>
            <Label>
              Messages per batch{" "}
              <Input
                type="number"
                min={1}
                max={32}
                value={batchSize}
                onChange={(e) => setBatchSize(Number(e.target.value))}
              />
            </Label>
            <Label>
              Parallel batches{" "}
              <Input
                type="number"
                min={1}
                max={4}
                value={concurrency}
                onChange={(e) => setConcurrency(Number(e.target.value))}
              />
            </Label>
            <Label>
              Excerpt characters{" "}
              <Input
                type="number"
                min={500}
                max={16000}
                value={bodyChars}
                onChange={(e) => setBodyChars(Number(e.target.value))}
              />
            </Label>
            <Label>
              Questions per request{" "}
              <Input
                type="number"
                min={1}
                max={512}
                value={maxQuestions}
                onChange={(e) => setMaxQuestions(Number(e.target.value))}
              />
            </Label>
            <Label>
              Input character budget{" "}
              <Input
                type="number"
                min={8000}
                max={192000}
                value={inputChars}
                onChange={(e) => setInputChars(Number(e.target.value))}
              />
            </Label>
          </div>
          <Label>
            Estimated cost budget (USD)
            <Input
              type="number"
              min={0.01}
              max={10}
              step={0.01}
              value={costBudget}
              onChange={(e) => setCostBudget(Number(e.target.value))}
            />
          </Label>
        </details>
        <p>
          Uses your configured classifier. Questions and scope are frozen when the job starts. Matching saved answers
          are reused; no mailbox actions are applied.
        </p>
        <Button disabled={busy || !data || ["queued", "running"].includes(job?.status)} onClick={() => void start()}>
          {busy ? "Starting…" : readBodies ? "Tag snapshot with content" : "Tag headers only"}
        </Button>
        {job ? (
          <div role="status">
            <strong>{job.status}</strong> ·{" "}
            {job.counts
              ? `${job.counts.tagged} tagged, ${job.counts.unavailable} unavailable`
              : `${job.completed}/${job.total} batches`}{" "}
            <Link href={`/history/${job.history_id}`}>History</Link>
            {job.error ? <p>{job.error}</p> : null}
            {["queued", "running"].includes(job.status) ? (
              <Button variant="outline" onClick={() => void control("cancel")}>
                Stop
              </Button>
            ) : null}
            {["error", "cancelled"].includes(job.status) ? (
              <Button onClick={() => void control("resume")}>Resume saved snapshot</Button>
            ) : null}
          </div>
        ) : null}
      </Card>
      <Card style={{ padding: 20, display: "grid", gap: 12 }}>
        <h2>Turn intent into tag questions</h2>
        <Label>
          What would you like to understand?
          <Input
            value={intent}
            onChange={(e) => setIntent(e.target.value)}
            placeholder="For example: distinguish requests assigned to me from public project discussions"
          />
        </Label>
        <Button
          variant="outline"
          disabled={!intent.trim()}
          onClick={() => {
            saveAgentHandoff({
              prompt: `Create a reusable tag question set for this intent: ${intent}. Inspect email_tagging_definitions, then use email_tagging_define with atomic typed questions, explicit criteria and unknown where needed. Preserve room for new tags and conditional questions. Explain the set; do not read emails or start a tagging job.`,
            });
            navigateClient("/");
          }}
        >
          Refine with Doot
        </Button>
        {current ? (
          <details>
            <summary>Questions and criteria · {current.questions.length}</summary>
            <p>{current.intent}</p>
            {current.questions.map((q: any) => (
              <div key={q.id} style={{ marginTop: 12 }}>
                <strong>{q.tag}</strong>
                <p>{q.instructions}</p>
                <small>
                  {q.type} · {Array.isArray(q.criteria) ? q.criteria.join(" · ") : Object.keys(q.criteria).join(" · ")}
                  {q.when ? ` · when ${q.when.question}: ${q.when.values.join(", ")}` : ""}
                </small>
              </div>
            ))}
          </details>
        ) : null}
      </Card>
      <Card style={{ padding: 20 }}>
        <h2>Explore answers</h2>
        <p>
          Confidence is per judgment and is not calibrated for your mailbox. Body coverage and unknown answers remain
          visible.
        </p>
        <div className="toolbar">
          <select aria-label="Filter by tag" value={tag} onChange={(e) => setTag(e.target.value)}>
            <option value="">All tags</option>
            {data?.facets.map((f: any) => (
              <option key={f.tag} value={f.tag}>
                {f.tag} ({f.count})
              </option>
            ))}
          </select>
          <Button
            variant="outline"
            onClick={() => void refresh().catch((e) => setError(errorMessage(e, "Refresh failed")))}
          >
            Refresh
          </Button>
        </div>
        <p>
          {data?.matching || 0} matching tagged messages. Showing up to 50 from position {offset + 1}.
        </p>
        <div className="toolbar">
          <Button variant="outline" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>
            Previous
          </Button>
          <Button variant="outline" disabled={data?.next_offset == null} onClick={() => setOffset(data.next_offset)}>
            Next
          </Button>
        </div>
        {data?.messages.map((m: any) => (
          <div
            key={`${m.account}/${m.folder}/${m.uid}`}
            style={{ borderTop: "1px solid var(--border)", padding: "12px 0" }}
          >
            <button
              type="button"
              onClick={() => setSelected(selected?.uid === m.uid && selected?.account === m.account ? null : m)}
            >
              <strong>{m.subject || "(no subject)"}</strong>
            </button>
            <p>
              {m.sender} · {m.account} · {m.evidence.mode}
              {m.evidence.partial ? " · partial evidence" : ""}
            </p>
            <Link href={`/inbox?${new URLSearchParams({ account: m.account, open: m.uid, folder: m.folder })}`}>
              Open email
            </Link>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {m.tags.map((t: any) => (
                <Badge key={`${t.question || t.source || ""}:${t.tag}`}>
                  {t.tag}
                  {t.confidence !== null
                    ? ` · ${Math.round(t.confidence * 100)}% confidence`
                    : t.probability !== null
                      ? ` · ${Math.round(t.probability * 100)}% probability`
                      : ""}
                </Badge>
              ))}
            </div>
            {selected === m ? (
              <div>
                <p>
                  {m.model} · {m.classified_at}
                </p>
                <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                  {JSON.stringify(m.answers, null, 2)}
                </pre>
              </div>
            ) : null}
          </div>
        ))}
      </Card>
    </main>
  );
}
