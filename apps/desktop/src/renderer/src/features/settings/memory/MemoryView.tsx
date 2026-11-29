// «Память» (MEM-130; not drawn in design.pen, built from screen 5's rows like «Сжатие контекста»): the two memory
// files to read and edit, the embedding model of the chat search (only embedding models; with none chosen and one on
// a server, a suggestion with «Использовать <модель>», nothing picked on its own), the index's state, «Переиндексировать»
// and «Открыть в Finder». Presentational: data and actions come through props (connected.tsx).
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { ClientError, MemoryFileName, MemoryIndexState, MemorySettings } from "@code-gremlin/client";
import { Button, type MenuEntry } from "@/ui";
import { Dropdown } from "../Dropdown";
import { ModelValue, SettingsBlock, SettingsError, SettingsPage, SettingsRow, TextValue } from "../SettingsRows";
import { errorText } from "../connections/errors";
import { optionId, type EmbeddingOption } from "./embeddingModels";
import s from "./Memory.module.css";

/** A memory file as the section has it: null text while it loads. */
export interface MemoryFileView {
  text: string | null;
  limit: number;
  /** The last read or save failed. */
  error?: ClientError | null;
  /** A save is under way. */
  saving?: boolean;
  /** The file's revision as read (`MemoryFileState.revision`): an edit keeps the one it started from. */
  revision?: string;
}

export interface MemoryViewProps {
  /** The daemon has no memory commands (before protocol 27): only a note. */
  unsupported?: boolean;
  /** The daemon has the search settings but not `memory.file` (protocol 27): the files block is a note. */
  noFiles?: boolean;
  /** Asking the index's state again failed (shown until the next answer). */
  indexError?: ClientError | null;
  files: Record<MemoryFileName, MemoryFileView>;
  /**
   * Resolves true when saved (the edit then ends). `revision`: of the file the edit started from, so a file the agent
   * wrote meanwhile (also one read again after a reconnect) is refused, not overwritten.
   */
  onSave(file: MemoryFileName, text: string, revision: string | undefined): Promise<boolean> | boolean;
  /** Reads the file again (after a conflict). */
  onReload(file: MemoryFileName): void;
  /** Null until the daemon sent them. */
  settings: MemorySettings | null;
  /** Null until known; `undefined` in it: the daemon runs without the index. */
  index: MemoryIndexState | null;
  /** The daemon answered without an index. */
  noIndex?: boolean;
  /** Embedding models of the connected servers. */
  models: readonly EmbeddingOption[];
  /** The chosen model's connection name, when it is not among `models` (its server is off). */
  chosenConnection?: string;
  onEmbeddings(choice: { connectionId: string; modelId: string } | null): void;
  settingsError?: ClientError | null;
  reindexing?: boolean;
  onReindex(): void;
  /** «Открыть в Finder»; absent: the folder is not known or has no file yet. */
  onReveal?: () => void;
}

const FILES: readonly MemoryFileName[] = ["owner.md", "projects.md"];

/** The text as the daemon keeps it (packages/daemon/src/memory/store.ts `normalizeMemory`). */
export function normalizeMemory(text: string): string {
  const t = text.replace(/\r\n?/g, "\n").trimEnd();
  return t ? `${t}\n` : "";
}
const NONE = "none";

/** Text of an error of this section. */
export function memoryErrorText(t: TFunction, error: ClientError): string {
  const p = (error.params ?? {}) as Record<string, unknown>;
  switch (error.code) {
    case "memory_file_conflict":
    case "memory_file_invalid":
    case "memory_unavailable":
    case "memory_settings_invalid":
      return t(`settingsMemory.errors.${error.code}`);
    case "memory_file_too_long":
      return t("settingsMemory.errors.memory_file_too_long", { length: Number(p.length) || 0, limit: Number(p.limit) || 0 });
    case "memory_file_failed":
      return t("settingsMemory.errors.memory_file_failed", { detail: error.detail ?? "" });
    default:
      return errorText(t, error);
  }
}

export function MemoryView(p: MemoryViewProps) {
  const { t } = useTranslation();
  if (p.unsupported) {
    return (
      <SettingsPage title={t("settings.sections.memory")} subtitle={t("settingsMemory.subtitle")}>
        <p className={s.note}>{t("settingsMemory.unsupported")}</p>
      </SettingsPage>
    );
  }
  return (
    <SettingsPage title={t("settings.sections.memory")} subtitle={t("settingsMemory.subtitle")}>
      <SettingsBlock title={t("settingsMemory.files.title")}>
        {p.noFiles ? <p className={s.note}>{t("settingsMemory.unsupported")}</p> : FILES.map((f) => <FileEditor key={f} file={f} view={p.files[f]} onSave={p.onSave} onReload={p.onReload} />)}
      </SettingsBlock>
      <SearchBlock {...p} />
    </SettingsPage>
  );
}

function FileEditor({ file, view, onSave, onReload }: { file: MemoryFileName; view: MemoryFileView; onSave: MemoryViewProps["onSave"]; onReload(file: MemoryFileName): void }) {
  const { t } = useTranslation();
  const key = file === "owner.md" ? "owner" : "projects";
  const [draft, setDraft] = useState<string | null>(null);
  // The revision the edit started from: kept with the draft until it is saved, cancelled or reloaded.
  const [base, setBase] = useState<string | undefined>(undefined);
  // The edit stays over a file read again; «Загрузить заново» after a conflict drops it.
  const text = draft ?? view.text ?? "";
  const dirty = draft !== null && draft !== (view.text ?? "");
  // What the daemon stores and checks against the limit (`normalizeMemory`): `\n` ends, one final newline.
  const stored = normalizeMemory(text);
  useEffect(() => {
    if (draft !== null && draft === view.text) setDraft(null);
  }, [draft, view.text]);
  const conflict = view.error?.code === "memory_file_conflict";
  const id = `memory-${key}`;
  return (
    <SettingsRow label={t(`settingsMemory.files.${key}`)} labelFor={id} hint={t(`settingsMemory.files.${key}Hint`)}>
      <div className={s.editor} data-memory-file={file}>
        <textarea
          id={id}
          className={s.area}
          data-invalid={view.error ? "" : undefined}
          spellCheck={false}
          rows={file === "owner.md" ? 8 : 6}
          // Locked while a save is under way: the edit after it would start from the old revision.
          disabled={view.text === null || view.saving}
          placeholder={view.text === null ? t("settingsMemory.files.loading") : t("settingsMemory.files.empty")}
          value={text}
          onChange={(e) => {
            if (draft === null) setBase(view.revision);
            setDraft(e.target.value);
          }}
        />
        <div className={s.editorBar}>
          <span className={s.count} data-over={stored.length > view.limit || undefined}>
            {t("settingsMemory.files.count", { count: stored.length, limit: view.limit })}
          </span>
          <span className={s.spacer} />
          {dirty && (
            <>
              <Button size="sm" variant="ghost" disabled={view.saving} onClick={() => setDraft(null)}>
                {t("settingsMemory.files.cancel")}
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={view.saving}
                onClick={async () => {
                  const sent = draft;
                  if (sent === null) return;
                  if (await onSave(file, sent, base)) setDraft((cur) => (cur === sent ? null : cur));
                }}
              >
                {t(view.saving ? "settingsMemory.files.saving" : "settingsMemory.files.save")}
              </Button>
            </>
          )}
        </div>
        {view.error && (
          <SettingsError>
            {memoryErrorText(t, view.error)}
            {conflict && (
              <>
                {" "}
                <button type="button" className={s.inlineLink} onClick={() => {
                    setDraft(null);
                    onReload(file);
                  }}
                >
                  {t("settingsMemory.files.reload")}
                </button>
              </>
            )}
          </SettingsError>
        )}
      </div>
    </SettingsRow>
  );
}

function SearchBlock({ indexError, settings, index, noIndex, models, chosenConnection, onEmbeddings, settingsError, reindexing, onReindex, onReveal }: MemoryViewProps) {
  const { t } = useTranslation();
  const chosen = settings?.embeddings ?? null;
  const items: MenuEntry[] = [
    { id: NONE, label: t("settingsMemory.search.none") },
    ...models.map((o) => ({ id: optionId(o), label: `${o.modelId} · ${o.connection}` })),
  ];
  const chosenOption = chosen ? models.find((o) => o.connectionId === chosen.connectionId && o.modelId === chosen.modelId) : undefined;
  // Nothing chosen and a server has an embedding model: suggest it (the user picks; nothing is set on its own).
  const suggestion = settings && !chosen ? models[0] : undefined;
  const below = suggestion ? (
    <span className={s.suggest} role="status" data-memory-suggest="">
      <span>{t("settingsMemory.search.suggest", { connection: suggestion.connection, model: suggestion.modelId })}</span>
      <Button size="sm" onClick={() => onEmbeddings({ connectionId: suggestion.connectionId, modelId: suggestion.modelId })}>
        {t("settingsMemory.search.use", { model: suggestion.modelId })}
      </Button>
    </span>
  ) : settings && !chosen && models.length === 0 ? (
    <span className={s.muted}>{t("settingsMemory.search.noModels")}</span>
  ) : undefined;
  return (
    <SettingsBlock title={t("settingsMemory.search.title")}>
      <SettingsRow label={t("settingsMemory.search.model")} hint={t("settingsMemory.search.modelHint")} error={below}>
        <Dropdown
          label={t("settingsMemory.search.model")}
          items={items}
          selected={chosen ? optionId(chosen) : NONE}
          disabled={!settings}
          menuWidth={320}
          onSelect={(id) => {
            if (id === NONE) return onEmbeddings(null);
            const o = models.find((x) => optionId(x) === id);
            if (o) onEmbeddings({ connectionId: o.connectionId, modelId: o.modelId });
          }}
        >
          {chosen ? <ModelValue model={chosen.modelId} connection={chosenOption?.connection ?? chosenConnection ?? chosen.connectionId} /> : <TextValue>{t("settingsMemory.search.none")}</TextValue>}
        </Dropdown>
      </SettingsRow>
      <SettingsRow label={t("settingsMemory.search.index")} hint={t("settingsMemory.search.indexHint")}>
        <span data-memory-index="">
          <TextValue>
            {noIndex
              ? t("settingsMemory.search.noIndex")
              : index
                ? t("settingsMemory.search.indexState", {
                    chats: t("settingsMemory.search.chats", { count: index.chats }),
                    chunks: t("settingsMemory.search.chunks", { count: index.chunks }),
                    vectors: t("settingsMemory.search.vectors", { count: index.vectors }),
                  })
                : t("settingsMemory.files.loading")}
          </TextValue>
        </span>
      </SettingsRow>
      {settingsError && <SettingsError>{memoryErrorText(t, settingsError)}</SettingsError>}
      {indexError && <SettingsError>{memoryErrorText(t, indexError)}</SettingsError>}
      <div className={s.actions}>
        <Button size="sm" disabled={reindexing || noIndex || !settings} onClick={onReindex}>
          {t(reindexing ? "settingsMemory.search.reindexing" : "settingsMemory.search.reindex")}
        </Button>
        <Button size="sm" variant="ghost" disabled={!onReveal} onClick={onReveal} title={t("settingsMemory.search.revealHint")}>
          {t("settingsMemory.search.reveal")}
        </Button>
      </div>
    </SettingsBlock>
  );
}
