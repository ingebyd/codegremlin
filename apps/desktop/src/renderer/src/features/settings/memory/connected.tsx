// «Память» wired (MEM-130): the files through `memory.file` (read when the section opens and on each link to the
// daemon; a save sends the revision it was read at, so a line the agent wrote meanwhile is not lost), the settings
// and the index's state from the client's state (`memory.settings`, asked again every few seconds while the section
// is open: the vectors are made in the background), the embedding models from the connections' scans.
import { useEffect, useMemo, useRef, useState } from "react";
import { CommandError, supportsMemoryFiles, supportsMemorySearch, type ClientError, type MemoryFileName, type MemoryFileState } from "@code-gremlin/client";
import { useDaemonClient, useDaemonState } from "@code-gremlin/client/react";
import { embeddingOptions } from "./embeddingModels";
import { MemoryView, type MemoryFileView } from "./MemoryView";

const asError = (e: unknown): ClientError => (e instanceof CommandError ? e.error : { code: "internal", detail: String(e) });

/** How often the index's state is asked again while the section is open, ms. */
export const INDEX_REFRESH_MS = 5000;

const LIMITS: Record<MemoryFileName, number> = { "owner.md": 8000, "projects.md": 16000 };

interface FileState extends MemoryFileView {
  revision?: string;
}

export function ConnectedMemory() {
  const client = useDaemonClient();
  const linked = useDaemonState((s) => s.connection.status === "connected");
  const protocol = useDaemonState((s) => s.protocol);
  const memory = useDaemonState((s) => s.memory);
  const connections = useDaemonState((s) => s.connections.list);
  const connectionModels = useDaemonState((s) => s.connectionModels);
  const unsupported = protocol !== null && !supportsMemorySearch(protocol);
  const noFiles = protocol !== null && !supportsMemoryFiles(protocol);
  const [indexError, setIndexError] = useState<ClientError | null>(null);
  const [files, setFiles] = useState<Record<MemoryFileName, FileState>>({
    "owner.md": { text: null, limit: LIMITS["owner.md"] },
    "projects.md": { text: null, limit: LIMITS["projects.md"] },
  });
  const [dir, setDir] = useState<string | null>(null);
  const [asked, setAsked] = useState(false);
  const [settingsError, setSettingsError] = useState<ClientError | null>(null);
  const [reindexing, setReindexing] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const patch = (file: MemoryFileName, p: Partial<FileState>) => {
    if (alive.current) setFiles((cur) => ({ ...cur, [file]: { ...cur[file], ...p } }));
  };
  const took = (m: MemoryFileState) => {
    patch(m.file, { text: m.text, revision: m.revision, limit: m.limit, error: null, saving: false });
    if (alive.current) setDir(m.dir);
  };
  const read = (file: MemoryFileName) =>
    client.memoryFile(file).then(took, (e: unknown) => patch(file, { error: asError(e) }));

  useEffect(() => {
    if (!linked || unsupported) return;
    if (!noFiles) {
      void read("owner.md");
      void read("projects.md");
    }
    const ask = () =>
      client.memorySettings().then(
        () => {
          if (!alive.current) return;
          setAsked(true);
          setIndexError(null);
        },
        (e: unknown) => alive.current && setIndexError(asError(e)),
      );
    void ask();
    const timer = setInterval(() => void ask(), INDEX_REFRESH_MS);
    return () => clearInterval(timer);
    // `read` and `client` are stable for the section's life.
  }, [linked, unsupported, noFiles]);

  const models = useMemo(() => embeddingOptions(connections, connectionModels), [connections, connectionModels]);
  const chosen = memory.settings?.embeddings;
  const chosenConnection = chosen ? connections.find((c) => c.id === chosen.connectionId)?.displayName : undefined;
  // «Открыть в Finder» shows a file that is there (Finder opens its folder with it selected).
  const existing = (["owner.md", "projects.md"] as const).find((f) => files[f].revision);
  const reveal = dir && existing && window.agent?.reveal ? () => window.agent!.reveal(`${dir}/${existing}`) : undefined;

  return (
    <MemoryView
      unsupported={unsupported}
      noFiles={noFiles}
      indexError={indexError}
      files={files}
      onSave={async (file, text, rev) => {
        patch(file, { saving: true, error: null });
        try {
          took(await client.memoryFile(file, { content: text, ...(rev !== undefined ? { revision: rev } : {}) }));
          return true;
        } catch (e) {
          patch(file, { saving: false, error: asError(e) });
          return false;
        }
      }}
      onReload={(file) => {
        patch(file, { error: null });
        void read(file);
      }}
      settings={memory.settings}
      index={memory.index}
      noIndex={asked && memory.settings !== null && memory.index === null}
      models={models}
      {...(chosenConnection ? { chosenConnection } : {})}
      onEmbeddings={(embeddings) => {
        setSettingsError(null);
        client.memorySettings({ embeddings }).catch((e: unknown) => alive.current && setSettingsError(asError(e)));
      }}
      settingsError={settingsError}
      reindexing={reindexing}
      onReindex={() => {
        setReindexing(true);
        setSettingsError(null);
        client
          .reindexMemory()
          .catch((e: unknown) => alive.current && setSettingsError(asError(e)))
          .finally(() => alive.current && setReindexing(false));
      }}
      {...(reveal ? { onReveal: reveal } : {})}
    />
  );
}
