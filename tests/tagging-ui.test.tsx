import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { TaggingClient } from "@/components/tagging-client";

const fake = vi.hoisted(() => ({ api: vi.fn(), handoff: vi.fn(), navigate: vi.fn() }));
vi.mock("@/lib/client-api", () => ({ apiJson: fake.api, errorMessage: (_e: any, f: string) => f }));
vi.mock("@/lib/client-agent-handoff", () => ({ saveAgentHandoff: fake.handoff }));
vi.mock("@/lib/client-navigation", () => ({ navigateClient: fake.navigate }));
beforeEach(() => {
  fake.api
    .mockReset()
    .mockImplementation(async (path: string) =>
      path.endsWith("/definitions")
        ? { definitions: [{ id: "general", name: "General questions", intent: "Understand mail", questions: [] }] }
        : path === "/api/v1/tagging/runs"
          ? { job: { id: "job-demo", status: "complete", completed: 1, total: 1, history_id: "history-demo" } }
          : { scope: { total: 3 }, tagged: 0, untagged: 3, facets: [], messages: [], matching: 0 },
    );
  fake.handoff.mockReset();
  fake.navigate.mockReset();
});
async function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  await act(async () => root.render(<TaggingClient />));
  return {
    el,
    close: async () => {
      await act(async () => root.unmount());
      el.remove();
      vi.unstubAllGlobals();
    },
  };
}
function click(el: HTMLElement, text: string) {
  [...el.querySelectorAll("button")].find((b) => b.textContent === text)!.click();
}
it("requires explicit content consent", async () => {
  const { el, close } = await mount();
  try {
    expect(el.textContent).toContain("3 cached messages");
    await act(async () => click(el, "Tag headers only"));
    expect(fake.api).toHaveBeenCalledWith(
      "/api/v1/tagging/runs",
      expect.objectContaining({ json: expect.objectContaining({ readBodies: false }) }),
    );
    await act(async () => el.querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
    await act(async () => click(el, "Tag snapshot with content"));
    expect(fake.api).toHaveBeenLastCalledWith(
      "/api/v1/tagging/runs",
      expect.objectContaining({
        json: expect.objectContaining({ readBodies: true, options: expect.objectContaining({ maxQuestions: 192 }) }),
      }),
    );
  } finally {
    await close();
  }
});
it("provides an intent handoff without granting email access", async () => {
  const { el, close } = await mount();
  try {
    const input = el.querySelector<HTMLInputElement>('input[placeholder^="For example"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "Find volunteer requests assigned to me",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => click(el, "Refine with Doot"));
    expect(fake.handoff).toHaveBeenCalledWith({
      prompt: expect.stringContaining("Find volunteer requests assigned to me"),
    });
    expect(fake.handoff.mock.calls[0][0].prompt).toContain("do not read emails or start a tagging job");
    expect(fake.navigate).toHaveBeenCalledWith("/");
    expect(fake.api).not.toHaveBeenCalledWith("/api/v1/tagging/runs", expect.anything());
  } finally {
    await close();
  }
});
