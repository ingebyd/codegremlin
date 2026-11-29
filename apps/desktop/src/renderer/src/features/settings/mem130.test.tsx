// MEM-130: «Память» of the settings (the view, wired to a scripted daemon behind the real client), the embedding
// models it offers and its suggestion, the «Запомнил» line and the pieces of past chats in the transcript, the
// memory's share in «Контекст».
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ChatMessage, ConnectionInfo, ContextUsage, ServerMessage } from "@code-gremlin/client";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { useOpenSessionStore } from "@/app/openSession";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { ContextBlock } from "@/features/right-panel/ContextBlock";
import { Transcript } from "@/features/transcript/Transcript";
import { createI18n } from "@/i18n";
import type { AgentApi } from "../../../../shared/api";
import { hintOf } from "./hint.test-util";
import { embeddingOptions, isEmbeddingModel } from "./memory/embeddingModels";
import { MemoryView, type MemoryViewProps } from "./memory/MemoryView";
import { useSettingsStore, settingsActions } from "./settingsStore";

const ru = createI18n("ru");
const en = createI18n("en");
const wrap = (node: ReactNode, lng = ru) => <I18nextProvider i18n={lng}>{node}</I18nextProvider>;

beforeEach(() => {
  useOpenSessionStore.setState({ openSessionId: null });
  useSettingsStore.setState({ open: false, section: "connections", profile: null });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.agent;
});

const conn = (id: string, type: ConnectionInfo["type"], displayName: string) => ({ id, type, displayName }) as ConnectionInfo;

describe("embedding models", () => {
  test("only embedding models: by the scan's type, else by `embed` in the name; not Anthropic, not unservable", () => {
    expect(isEmbeddingModel({ id: "nomic-embed-text", type: "embedding" })).toBe(true);
    expect(isEmbeddingModel({ id: "text-embedding-qwen3", type: "llm" })).toBe(false);
    expect(isEmbeddingModel({ id: "bge-m3-embed" })).toBe(true);
    expect(isEmbeddingModel({ id: "x", name: "Qwen3 Embedding 0.6B" })).toBe(true);
    expect(isEmbeddingModel({ id: "qwen3.8-27b" })).toBe(false);
    const options = embeddingOptions([conn("local", "lmstudio", "LM Studio"), conn("claude", "anthropic", "Anthropic"), conn("llama", "llama.app", "llama")], {
      local: { id: "local", online: true, reachable: true, canLoad: true, models: [
        { id: "qwen3.8-27b", contextWindow: 1, type: "llm" },
        { id: "nomic-embed", contextWindow: 1, type: "embedding" },
        { id: "cold-embed", contextWindow: 1, type: "embedding", servable: false },
      ] },
      claude: { id: "claude", online: true, reachable: true, canLoad: false, models: [{ id: "embed-like", contextWindow: 1 }] },
      llama: { id: "llama", online: true, reachable: true, canLoad: false, models: [{ id: "qwen3-embedding-0.6b", contextWindow: 1 }] },
    });
    expect(options).toEqual([
      { connectionId: "local", connection: "LM Studio", modelId: "nomic-embed" },
      { connectionId: "llama", connection: "llama", modelId: "qwen3-embedding-0.6b" },
    ]);
  });
});

function viewProps(over: Partial<MemoryViewProps> = {}): MemoryViewProps {
  return {
    files: { "owner.md": { text: "## Кратко\n- Пишет по-русски\n", limit: 8000, revision: "r0" }, "projects.md": { text: "", limit: 16000 } },
    onSave: vi.fn(async () => true),
    onReload: vi.fn(),
    settings: { embeddings: null },
    index: { chats: 12, chunks: 340, vectors: 0 },
    models: [{ connectionId: "local", connection: "LM Studio", modelId: "nomic-embed" }],
    onEmbeddings: vi.fn(),
    onReindex: vi.fn(),
    onReveal: vi.fn(),
    ...over,
  };
}

describe("the section", () => {
  test("the files, the index's state, the hints in tooltips; editing a file saves it", async () => {
    const p = viewProps();
    render(wrap(<MemoryView {...p} />));
    expect(screen.getByRole("heading", { name: "Память" })).toBeTruthy();
    const owner = screen.getByRole("textbox", { name: "О владельце" }) as HTMLTextAreaElement;
    expect(owner.value).toBe("## Кратко\n- Пишет по-русски\n");
    expect(hintOf(owner)).toMatch(/^owner\.md: кто вы/);
    expect(screen.getByRole("textbox", { name: "Проекты" })).toBeTruthy();
    expect(screen.getByText("12 чатов, 340 кусков, 0 векторов")).toBeTruthy();
    // No buttons until the text changes.
    expect(screen.queryByRole("button", { name: "Сохранить" })).toBeNull();
    fireEvent.change(owner, { target: { value: "- Любит чай" } });
    // Counted as the daemon stores it: with the final newline.
    expect(screen.getByText("12 из 8000 символов")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Сохранить" })));
    expect(p.onSave).toHaveBeenCalledWith("owner.md", "- Любит чай", "r0");
    fireEvent.click(screen.getByRole("button", { name: "Переиндексировать" }));
    expect(p.onReindex).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Открыть в Finder" }));
    expect(p.onReveal).toHaveBeenCalled();
  });

  test("an edit is saved against the revision it started from, also when the file was read again meanwhile", async () => {
    const p = viewProps();
    const { rerender } = render(wrap(<MemoryView {...p} />));
    fireEvent.change(screen.getByRole("textbox", { name: "О владельце" }), { target: { value: "- Старая правка" } });
    // A reconnect read the file again: the agent wrote it meanwhile.
    rerender(wrap(<MemoryView {...p} files={{ ...p.files, "owner.md": { text: "- Запись агента\n", limit: 8000, revision: "r9" } }} />));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Сохранить" })));
    expect(p.onSave).toHaveBeenCalledWith("owner.md", "- Старая правка", "r0");
  });

  test("a daemon of protocol 27: the files block is a note, the search stays", () => {
    render(wrap(<MemoryView {...viewProps({ noFiles: true })} />));
    expect(screen.queryByRole("textbox", { name: "О владельце" })).toBeNull();
    expect(screen.getByText(/Демон старой версии/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Модель эмбеддингов" })).toBeTruthy();
  });

  test("a conflict says so and «Загрузить заново» drops the edit", () => {
    const p = viewProps({ files: { "owner.md": { text: "a", limit: 8000, error: { code: "memory_file_conflict", params: { file: "owner.md" } } }, "projects.md": { text: "", limit: 16000 } } });
    render(wrap(<MemoryView {...p} />));
    const owner = screen.getByRole("textbox", { name: "О владельце" }) as HTMLTextAreaElement;
    fireEvent.change(owner, { target: { value: "ab" } });
    expect(screen.getByRole("alert").textContent).toMatch(/^Файл изменился, пока вы его правили/);
    fireEvent.click(screen.getByRole("button", { name: "Загрузить заново" }));
    expect(p.onReload).toHaveBeenCalledWith("owner.md");
    expect(owner.value).toBe("a");
  });

  test("no model chosen and one on a server: a suggestion with «Использовать <модель>», nothing picked on its own", () => {
    const p = viewProps();
    render(wrap(<MemoryView {...p} />));
    expect(screen.getByRole("button", { name: "Модель эмбеддингов" }).textContent).toBe("Не выбрана");
    const hint = screen.getByRole("status");
    expect(hint.textContent).toContain("На сервере «LM Studio» есть модель эмбеддингов nomic-embed");
    expect(p.onEmbeddings).not.toHaveBeenCalled();
    fireEvent.click(within(hint).getByRole("button", { name: "Использовать nomic-embed" }));
    expect(p.onEmbeddings).toHaveBeenCalledWith({ connectionId: "local", modelId: "nomic-embed" });
  });

  test("the picker lists only the embedding models and «Не выбрана»; a chosen model shows, no suggestion", () => {
    const p = viewProps({ settings: { embeddings: { connectionId: "local", modelId: "nomic-embed" } }, index: { chats: 1, chunks: 2, vectors: 2 } });
    render(wrap(<MemoryView {...p} />));
    expect(screen.queryByRole("status")).toBeNull();
    const picker = screen.getByRole("button", { name: "Модель эмбеддингов" });
    expect(picker.textContent).toBe("nomic-embedLM Studio");
    fireEvent.click(picker);
    expect(screen.getAllByRole("menuitem").map((x) => x.textContent)).toEqual(["Не выбрана", "nomic-embed · LM Studio"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Не выбрана" }));
    expect(p.onEmbeddings).toHaveBeenCalledWith(null);
    expect(screen.getByText("1 чат, 2 куска, 2 вектора")).toBeTruthy();
  });

  test("no embedding model anywhere says so; en", () => {
    render(wrap(<MemoryView {...viewProps({ models: [] })} />, en));
    expect(screen.getByRole("heading", { name: "Memory" })).toBeTruthy();
    expect(screen.getByText("The connected servers have no embedding models")).toBeTruthy();
    expect(screen.getByText("12 chats, 340 pieces, 0 vectors")).toBeTruthy();
  });
});

async function answer(d: FakeDaemon, t: Parameters<FakeDaemon["of"]>[0], reply: Record<string, unknown>, index = -1) {
  const sent = d.of(t).at(index) as { reqId: string };
  await d.push({ ...reply, reqId: sent.reqId } as ServerMessage);
}

describe("wired", () => {
  test("opens with the files and the index; a save sends the revision; the suggestion sets the model; Finder shows a file", async () => {
    const reveal = vi.fn();
    window.agent = { reveal, homeDir: "/Users/me", prefs: { load: async () => ({}), save: () => {} } } as unknown as AgentApi;
    const d = new FakeDaemon();
    render(wrap(<DaemonProvider client={d.client}><ConnectedMainWindow /></DaemonProvider>));
    await settle();
    await d.push({ t: "connections", connections: [conn("local", "lmstudio", "LM Studio")], defaultConnectionId: "local" });
    await d.push({ t: "connectionModels", id: "local", online: true, reachable: true, canLoad: true, models: [{ id: "qwen", contextWindow: 1 }, { id: "nomic-embed", contextWindow: 1, type: "embedding" }] });
    act(() => settingsActions.open("memory"));
    await settle();
    expect(screen.getByRole("button", { name: "Память" }).getAttribute("aria-current")).toBe("page");
    expect(d.of("memory.file").map((m) => m.file)).toEqual(["owner.md", "projects.md"]);
    const dir = "/tmp/gremlin/memory";
    await answer(d, "memory.file", { t: "memoryFile", memory: { file: "owner.md", text: "- Пишет по-русски\n", revision: "r1", limit: 8000, dir } }, 0);
    await answer(d, "memory.file", { t: "memoryFile", memory: { file: "projects.md", text: "", revision: "", limit: 16000, dir } }, 1);
    await answer(d, "memory.settings", { t: "memorySettings", settings: { embeddings: null }, index: { chats: 3, chunks: 7, vectors: 0 } });
    expect(screen.getByText("3 чата, 7 кусков, 0 векторов")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Открыть в Finder" }));
    expect(reveal).toHaveBeenCalledWith(`${dir}/owner.md`);

    fireEvent.change(screen.getByRole("textbox", { name: "О владельце" }), { target: { value: "- Пишет по-русски\n- Любит чай" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    expect(d.of("memory.file").at(-1)).toMatchObject({ file: "owner.md", content: "- Пишет по-русски\n- Любит чай", revision: "r1" });
    await answer(d, "memory.file", { t: "error", code: "memory_file_conflict", params: { file: "owner.md" } });
    expect(screen.getByRole("alert").textContent).toContain("Файл изменился");

    fireEvent.click(within(document.querySelector<HTMLElement>("[data-memory-suggest]")!).getByRole("button", { name: "Использовать nomic-embed" }));
    expect(d.of("memory.settings").at(-1)).toMatchObject({ changes: { embeddings: { connectionId: "local", modelId: "nomic-embed" } } });

    fireEvent.click(screen.getByRole("button", { name: "Переиндексировать" }));
    expect(d.of("memory.reindex")).toHaveLength(1);
  });

  test("a daemon before protocol 27 gets no memory commands, only a note", async () => {
    const d = new FakeDaemon({ protocolVersion: 26 });
    render(wrap(<DaemonProvider client={d.client}><ConnectedMainWindow /></DaemonProvider>));
    await settle();
    act(() => settingsActions.open("memory"));
    await settle();
    expect(screen.getByText(/Демон старой версии/)).toBeTruthy();
    expect(d.of("memory.file")).toHaveLength(0);
  });
});

describe("in the transcript", () => {
  const call = (id: string, name: string, args: Record<string, unknown>): ChatMessage => ({ role: "assistant", text: "", thinking: "", toolCalls: [{ id, name, args }], timestamp: 2 });
  const result = (id: string, name: string, extra: Partial<ChatMessage>): ChatMessage => ({ role: "toolResult", toolCallId: id, toolName: name, text: "ok", isError: false, timestamp: 3, ...extra }) as ChatMessage;
  const AT = new Date(2026, 10, 20, 12).getTime();
  const messages: ChatMessage[] = [
    { role: "user", text: "запомни: люблю чай; и что я спрашивал про кошку?", timestamp: 1 },
    call("w1", "memory_write", { file: "owner", content: "- Любит чай" }),
    result("w1", "memory_write", { memory: { file: "owner.md", mode: "append", text: "- Любит чай" } }),
    call("q1", "chats_search", { query: "кошка" }),
    result("q1", "chats_search", { chatHits: [
      { chatId: "c1", title: "Кошки", at: AT, message: 1, role: "user", text: "Расскажи про кошку\nпороды мейн-кун" },
      { chatId: "gone", title: "Удалённый", at: AT, message: 2, role: "assistant", text: "Про собак" },
    ] }),
    call("r1", "chat_read", { id: "c1", around: 1 }),
    result("r1", "chat_read", { chatRead: { chatId: "c1", title: "Кошки" } }),
    call("q2", "chats_search", { query: "жираф" }),
    result("q2", "chats_search", { chatHits: [] }),
    { role: "assistant", text: "Нашёл.", thinking: "", toolCalls: [], timestamp: 4 },
  ];

  async function mount() {
    vi.stubGlobal("ResizeObserver", undefined);
    const d = new FakeDaemon({ sessions: [session({ id: "s1", chat: true }), session({ id: "c1", chat: true, title: "Кошки" })], messages: { s1: messages } });
    d.client.start();
    render(wrap(<DaemonProvider client={d.client}><Transcript sessionId="s1" /></DaemonProvider>));
    await settle();
    await d.client.open("s1").catch(() => {});
    await settle();
    return d;
  }

  test("«Запомнил: …» after a memory write; a click opens «Память»", async () => {
    await mount();
    const note = screen.getByRole("button", { name: /^Запомнил: - Любит чай/ });
    fireEvent.click(note);
    expect(useSettingsStore.getState()).toMatchObject({ open: true, section: "memory" });
  });

  test("the pieces found with date and chat title; a click opens that chat; a gone chat is no link; nothing found says so", async () => {
    await mount();
    const search = document.querySelector<HTMLElement>("[data-chat-finds='search']")!;
    expect(search.textContent).toContain("Нашёл в прошлых чатах 2 куска по запросу «кошка»");
    const hit = within(search).getByRole("button", { name: /Кошки/ });
    expect(hit.textContent).toContain("20 ноября 2026 г.");
    expect(hit.textContent).toContain("Расскажи про кошку породы мейн-кун");
    fireEvent.click(hit);
    expect(useOpenSessionStore.getState().openSessionId).toBe("c1");
    const gone = search.querySelector("[data-chat-hit='gone']")!;
    expect(within(gone as HTMLElement).queryByRole("button")).toBeNull();
    expect(screen.getByRole("button", { name: "Прочитал чат «Кошки»" }).title).toBe("Открыть чат «Кошки»");
    expect(screen.getByText("В прошлых чатах ничего не нашёл по запросу «жираф»")).toBeTruthy();
  });
});

describe("«Контекст»", () => {
  const context: ContextUsage = { window: 100_000, tokens: 10_000, threshold: 80, autoCompactAt: 80_000, memory: 1_200, categories: { messages: 5_000, toolOutput: 0, tools: 2_000, mcpTools: 0, systemPrompt: 3_000, buffer: 0, free: 90_000 } };

  test("the memory as a part of the system prompt, a line under it; none without memory", () => {
    render(wrap(<ContextBlock context={context} />));
    const rows = [...document.querySelectorAll<HTMLElement>("li[data-category]")].map((x) => x.dataset.category);
    expect(rows.slice(rows.indexOf("systemPrompt"), rows.indexOf("systemPrompt") + 2)).toEqual(["systemPrompt", "memory"]);
    const memory = document.querySelector<HTMLElement>("li[data-category='memory']")!;
    expect(memory.textContent?.replace(/\s/g, " ")).toMatch(/^в т\. ч\. память1,2 тыс\.1,2 %$/);
    // Not another bar segment: it is inside the prompt's.
    expect(document.querySelector(".segment[data-category='memory'], [data-category='memory'][style]")).toBeNull();
    cleanup();
    const { memory: _m, ...without } = context;
    render(wrap(<ContextBlock context={without} />));
    expect(document.querySelector("li[data-category='memory']")).toBeNull();
  });
});
