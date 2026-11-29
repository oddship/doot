import { db, now, settingsValue } from "@/lib/database";
import { normalizeMailActions } from "@/lib/mail-actions";
import { proposalItemLimit } from "@/lib/proposal-limits";
import { knownMoveDestination } from "@/lib/rules";

export function dismissMailboxProposal(id: number) {
  const updated = db.prepare("UPDATE actions SET status='dismissed' WHERE id=? AND status='proposed'").run(id);
  if (!updated.changes) {
    const row = db.prepare("SELECT status FROM actions WHERE id=?").get(id) as { status: string } | undefined;
    if (!row) throw new Error("Proposal not found");
    if (row.status !== "dismissed") throw new Error("action is missing or not pending");
  }
  return { proposal_id: id, status: "dismissed" };
}

export function createMailboxProposal(input: {
  action: string;
  items: any[];
  actions?: any;
  reason?: string;
  flowId?: number;
}) {
  const { action, items, actions, reason = "" } = input;
  const limit = proposalItemLimit(settingsValue().proposal_item_limit);
  if (
    !["mark_read", "archive", "move", "delete"].includes(action) ||
    !Array.isArray(items) ||
    !items.length ||
    items.length > limit
  )
    throw new Error(`Proposal must use a valid action and contain 1–${limit} items`);
  const plan = normalizeMailActions(actions, action);
  if (plan[plan.length - 1] !== action) throw new Error("Proposal action does not match its action sequence");
  for (const item of items) {
    if (
      !item?.account ||
      !/^\d+$/.test(String(item.uid || "")) ||
      typeof item.source_folder !== "string" ||
      !item.source_folder.trim()
    )
      throw new Error("every action item requires an exact source folder");
    if (
      !db
        .prepare("SELECT 1 FROM messages WHERE account=? AND folder=? AND uid=? AND present=1")
        .get(item.account, item.source_folder, String(item.uid))
    )
      throw new Error("proposal contains a message that is not in the local cache");
    if (action === "move" && (!item.folder || !knownMoveDestination(item.account, item.folder)))
      throw new Error("move destination was not found as a selectable IMAP folder");
  }
  const snapshot = items.map((item) => {
    const checkpoint = db
      .prepare("SELECT uid_validity FROM sync_state WHERE account=? AND folder=?")
      .get(item.account, item.source_folder) as any;
    return { ...item, ...(checkpoint?.uid_validity ? { uid_validity: String(checkpoint.uid_validity) } : {}) };
  });
  const info = db
    .prepare("INSERT INTO actions(action,items_json,reason,created_at,actions_json) VALUES(?,?,?,?,?)")
    .run(action, JSON.stringify(snapshot), reason, now(), JSON.stringify(plan));
  const id = Number(info.lastInsertRowid);
  if (input.flowId)
    db.prepare("INSERT INTO app_state(key,value_json) VALUES(?,?)").run(
      `proposal-source:${id}`,
      JSON.stringify({ flow_id: input.flowId }),
    );
  return { id, action, actions: plan, status: "proposed", items: snapshot, reason };
}
