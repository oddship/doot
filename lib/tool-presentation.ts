import { mailActionLabel } from "@/lib/mail-actions";

function detailsOf(result: any) {
  return result?.details && typeof result.details === "object" ? result.details : result;
}

export function compactEmailSearchResult(result: any) {
  return {
    messages: (result.messages || []).map((message: any) => ({
      account: message.account,
      uid: String(message.uid),
      folder: message.folder,
      sender: message.sender,
      subject: message.subject,
      date: message.date,
      unread: Boolean(message.unread),
    })),
    total: result.total,
    offset: result.offset,
    limit: result.limit,
    next_offset: result.next_offset,
    filters: result.filters,
  };
}

export function toolInputSummary(name: string, args: any = {}) {
  if (name === "codemode") return "Investigate and classify available evidence";
  if (name === "email_search")
    return [
      args.account && args.account !== "all" ? args.account : "all accounts",
      args.query || args.sender || args.domain || "all cached mail",
    ].join(" · ");
  if (name === "email_facets")
    return `Analyze ${args.query || "the complete cache"}${args.account && args.account !== "all" ? ` · ${args.account}` : ""}`;
  if (name === "email_suggest_flow")
    return `${args.action || args.actions?.length ? mailActionLabel({ ...args, action: args.action || args.actions.at(-1) }) : "review"} · ${args.query || "flow pattern"}`;
  if (name === "email_list_folders") return args.account || "Connected account";
  if (name === "email_request_body_access") {
    const count = Array.isArray(args.reference_groups)
      ? args.reference_groups.reduce(
          (sum: number, group: any) =>
            sum +
            (typeof group?.uid_csv === "string"
              ? group.uid_csv.split(",").filter((uid: string) => uid.trim()).length
              : 0),
          0,
        )
      : Array.isArray(args.messages)
        ? args.messages.length
        : 0;
    return `${args.scope === "current_search" ? "Selected Inbox search" : `${count} message(s)`} · ${args.reason || "approval needed"}`;
  }
  if (name === "email_read_selected")
    return `${Array.isArray(args.messages) && args.messages.length ? args.messages.length : "Approved"} body excerpts${args.offset ? ` · offset ${args.offset}` : ""}`;
  if (name === "email_list_flows") return args.search || args.account || "Saved Flow definitions";
  if (name === "email_get_flow" || name === "email_update_selected_flow") return `Flow ${args.id || ""}`;
  if (name.startsWith("memory_")) return [args.namespace, args.key].filter(Boolean).join(" / ") || "Durable memory";
  return "Working with local data…";
}

export function toolResultSummary(name: string, result: any, isError = false) {
  if (isError) return "Failed — open History for details";
  const value = detailsOf(result) || {};
  if (name === "codemode") {
    const text = (result?.content || []).find((part: any) => part.type === "text")?.text || "";
    return text.startsWith("Script failed")
      ? "Read-only script failed — open History for details"
      : "Read-only analysis completed";
  }
  if (name === "email_search")
    return `${Number(value.total || 0).toLocaleString()} matches · ${(value.messages || []).length} returned${value.next_offset != null ? " · more available" : ""}`;
  if (name === "email_facets")
    return `${Number(value.total || 0).toLocaleString()} analyzed · ${(value.top_senders || []).length} sender groups · ${(value.accounts || []).length} accounts`;
  if (name === "email_list_folders")
    return `${(value.folders || []).length} ${value.provider === "gmail" ? "labels" : "folders"} discovered`;
  if (name === "email_suggest_flow")
    return `Disabled flow saved · ${value.name || "ready for review"}${value.action ? ` · ${mailActionLabel(value)}` : ""}`;
  if (name === "email_propose_organization")
    return `Proposal ${value.id || ""} created · ${(value.items || []).length} messages${value.action ? ` · ${mailActionLabel(value)}` : ""}`;
  if (name === "render_workspace") return `Workspace ${value.workspace_id || ""} rendered`;
  if (name === "update_workspace") return `Dashboard updated · ${value.operations_applied || 0} changes`;
  if (name === "get_current_workspace") return `Loaded dashboard ${value.id || ""}`;
  if (name === "email_read_selected") {
    const timing = value.metrics;
    const performance = timing
      ? ` · ${timing.cache_hits || 0} cached / ${timing.network_messages || 0} fetched · ${Math.round(timing.total_ms || 0)} ms`
      : "";
    return `${(value.messages || []).length} approved body excerpts${performance}${value.next_offset != null ? " · more approved bodies available" : ""}`;
  }
  if (name === "email_list_flows") return `${value.total || 0} saved Flows · ${(value.flows || []).length} returned`;
  if (name === "email_get_flow")
    return `Flow ${value.id || ""} inspected${value.editable ? " · editable in this conversation" : " · select to edit"}`;
  if (name === "email_update_selected_flow")
    return `Flow ${value.id || ""} updated · disabled for review${value.action ? ` · ${mailActionLabel(value)}` : ""}`;
  if (name === "email_request_body_access")
    return `${value.requested_count ?? (value.messages || []).length} message body request awaiting approval`;
  if (name === "memory_namespaces") return `${(value.namespaces || []).length} memory namespaces`;
  if (name === "memory_list") return `${(value.items || []).length} memory entries`;
  if (name === "memory_get") return value.found ? "Memory retrieved" : "No matching memory";
  if (name === "memory_set") return value.created ? "Memory saved" : "Memory updated";
  if (name === "memory_delete") return value.deleted ? "Memory removed" : "Memory was already absent";
  return "Completed";
}
