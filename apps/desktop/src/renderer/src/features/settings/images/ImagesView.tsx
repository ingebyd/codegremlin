// «Картинки» of the settings (IMG-203; not in design.pen, built from screen 5's rows like «Web»): the image servers
// found on this Mac with their state and «Запустить» / «Остановить» (stop only for a server Code Gremlin started),
// servers someone else started, the folder of a git ComfyUI (`imageGen.comfyuiPath`) and how to turn on the Draw
// Things HTTP API. Presentational: data and actions come through props (connected.tsx).
import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { ClientError, ImageGenSettings, ImageInstallInfo, ImageModelInfo, ImageServerInfo, ImageServersState } from "@code-gremlin/client";
import { Button } from "@/ui";
import { SettingsBlock, SettingsError, SettingsInput, SettingsLink, SettingsPage, SettingsRow } from "../SettingsRows";
import c from "../connections/Connections.module.css";
import s from "./Images.module.css";

/** A start or stop the user asked for that has not ended yet, by install id. */
export type ImagesBusy = Record<string, "start" | "stop">;

export interface ImagesViewProps {
  /** The daemon has no image servers in the settings (before protocol 50): only a note. */
  unsupported?: boolean;
  /** Null until the daemon sent them. */
  settings: ImageGenSettings | null;
  /** Null until the first answer. */
  servers: ImageServersState | null;
  /** A refresh is under way. */
  refreshing?: boolean;
  busy?: ImagesBusy;
  /** The last failed start or stop, by install id. */
  failures?: Record<string, ClientError>;
  /** A refused folder or a failed refresh. */
  error?: ClientError | null;
  savingFolder?: boolean;
  onRefresh(): void;
  onStart(id: string): void;
  onStop(id: string): void;
  /** Saves the folder ("" clears it); resolves true when saved. */
  onSaveFolder(path: string): Promise<boolean> | boolean;
  /** The folder field changed: an earlier error no longer applies. */
  onDraft?(): void;
}

/** Text of an error of this section. */
export function imagesErrorText(t: TFunction, error: ClientError): string {
  switch (error.code) {
    case "image_server_failed":
      return t("settingsImages.errors.image_server_failed", {
        detail: error.detail ?? error.code,
      });
    case "image_gen_settings_invalid":
    case "config_write_failed":
    case "unsupported_by_daemon":
    case "not_connected":
      return t(`settingsImages.errors.${error.code}`);
    case "connection_lost":
      return t("settingsImages.errors.not_connected");
    default:
      return t("settingsImages.errors.other", { code: error.code });
  }
}

const DOT: Record<ImageInstallInfo["status"], string> = {
  running: "online",
  starting: "off",
  stopped: "",
};

/**
 * Servers that answer but are no listed install's running server: started by someone else, or by Code Gremlin from an
 * install no longer listed (a git ComfyUI whose folder left the settings), which can still be stopped by `ownedBy`.
 */
export function otherServers(state: ImageServersState): ImageServerInfo[] {
  const taken = new Set(state.installs.filter((i) => i.status === "running" && i.url).map((i) => i.url));
  const listed = new Set(state.installs.map((i) => i.id));
  return state.servers.filter((x) => !taken.has(x.url) && (x.ownedBy === undefined || !listed.has(x.ownedBy)));
}

/** The kind of server an install runs. */
const serverKind = (inst: ImageInstallInfo): ImageServerInfo["kind"] => (inst.kind === "drawthings" ? "drawthings" : "comfyui");

export function ImagesView(props: ImagesViewProps) {
  const { t } = useTranslation();
  const { unsupported, settings, servers, refreshing, busy = {}, failures = {}, error, onRefresh, onStart, onStop } = props;
  if (unsupported) {
    return (
      <SettingsPage title={t("settings.sections.images")} subtitle={t("settingsImages.subtitle")}>
        <p className={s.note}>{t("settingsImages.unsupported")}</p>
      </SettingsPage>
    );
  }
  const others = servers ? otherServers(servers) : [];
  return (
    <SettingsPage
      title={t("settings.sections.images")}
      subtitle={t("settingsImages.subtitle")}
      actions={
        <Button size="sm" variant="ghost" disabled={refreshing} onClick={onRefresh}>
          {t(refreshing ? "settingsImages.refreshing" : "settingsImages.refresh")}
        </Button>
      }
    >
      <SettingsBlock title={t("settingsImages.servers")}>
        {servers === null ? (
          <p className={s.note}>{t("settingsImages.loading")}</p>
        ) : servers.installs.length === 0 && others.length === 0 ? (
          <p className={s.note} data-images-empty="">
            {t("settingsImages.empty")}
          </p>
        ) : (
          <>
            {servers.installs.map((inst) => (
              <InstallRow
                key={inst.id}
                inst={inst}
                // A server of its kind answers already (another install's, or someone else's): a start would use it.
                other={inst.status === "stopped" && !inst.owned ? servers.servers.find((x) => x.kind === serverKind(inst) && x.url !== inst.url) : undefined}
                busy={busy[inst.id]}
                failure={failures[inst.id]}
                onStart={onStart}
                onStop={onStop}
              />
            ))}
            {others.map((x) => (
              <div key={x.url} className={s.install} data-stroke="line" data-edge="bottom" data-image-server={x.url}>
                <div className={s.server}>
                  <span className={c.dot} data-dot="online" />
                  <span className={s.name}>{t(`settingsImages.kinds.${x.kind}`)}</span>
                  <span className={s.meta}>
                    {[hostOf(x.url), x.version, t(x.ownedBy ? "settingsImages.owned" : "settingsImages.foreign")].filter(Boolean).join(" · ")}
                  </span>
                  <span className={s.spacer} />
                  {x.ownedBy && (
                    <Button size="sm" variant="ghost" disabled={busy[x.ownedBy] === "stop"} onClick={() => onStop(x.ownedBy!)}>
                      {t(busy[x.ownedBy] === "stop" ? "settingsImages.stopping" : "settingsImages.stop")}
                    </Button>
                  )}
                </div>
                {x.ownedBy && failures[x.ownedBy] && <SettingsError>{imagesErrorText(t, failures[x.ownedBy]!)}</SettingsError>}
              </div>
            ))}
          </>
        )}
      </SettingsBlock>
      {servers && <ComfyModels servers={servers.servers} />}
      <GitFolder {...props} />
      <SettingsBlock title={t("settingsImages.drawThings.title")}>
        <p className={s.hint} data-images-drawthings="">
          {t("settingsImages.drawThings.hint")}
        </p>
      </SettingsBlock>
      {error && <SettingsError>{imagesErrorText(t, error)}</SettingsError>}
    </SettingsPage>
  );
}

const hostOf = (url: string) => url.replace(/^https?:\/\//, "");

function InstallRow({
  inst,
  other,
  busy,
  failure,
  onStart,
  onStop,
}: {
  inst: ImageInstallInfo;
  /** A server of its kind that answers already: a start would use that one, so none is offered. */
  other?: ImageServerInfo;
  busy?: "start" | "stop";
  failure?: ClientError;
  onStart(id: string): void;
  onStop(id: string): void;
}) {
  const { t } = useTranslation();
  const status = busy === "start" && inst.status === "stopped" ? "starting" : inst.status;
  const noPython = inst.kind === "comfyui-git" && !inst.python;
  const state = [
    busy === "stop" ? t("settingsImages.stopping") : t(`settingsImages.status.${status}`),
    inst.url ? hostOf(inst.url) : undefined,
    inst.owned ? t("settingsImages.owned") : status === "running" ? t("settingsImages.foreign") : undefined,
    other && !busy ? t("settingsImages.usesOther", { kind: t(`settingsImages.kinds.${other.kind}`), url: hostOf(other.url) }) : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className={s.install} data-stroke="line" data-edge="bottom" data-image-install={inst.id} data-status={status}>
      <div className={s.server}>
        <span className={c.dot} data-dot={DOT[status] || undefined} />
        <span className={s.name}>{t(`settingsImages.kinds.${inst.kind}`)}</span>
        <span className={s.meta}>{state}</span>
        <span className={s.spacer} />
        {status === "stopped" && !inst.owned && !other && (
          <Button size="sm" disabled={!!busy || noPython} onClick={() => onStart(inst.id)}>
            {t("settingsImages.start")}
          </Button>
        )}
        {/* Its process may run with no server answering (a start that ran out of time): still stoppable. */}
        {inst.owned && (
          <Button size="sm" variant="ghost" disabled={busy === "stop"} onClick={() => onStop(inst.id)}>
            {t("settingsImages.stop")}
          </Button>
        )}
      </div>
      <span className={s.path} title={inst.path}>
        {inst.path}
      </span>
      {noPython && <p className={s.warn}>{t("settingsImages.noPython")}</p>}
      {failure && <SettingsError>{imagesErrorText(t, failure)}</SettingsError>}
    </div>
  );
}

/** ComfyUI's image models by kind (IMG-209), one block per ComfyUI that told them. */
function ComfyModels({ servers }: { servers: readonly ImageServerInfo[] }) {
  const { t } = useTranslation();
  const comfy = servers.filter((x): x is ImageServerInfo & { models: ImageModelInfo[] } => x.kind === "comfyui" && x.models !== undefined);
  // Every ComfyUI found, not only those that told their models: with two, the heading says whose files these are (REL-210).
  const found = servers.filter((x) => x.kind === "comfyui").length;
  return (
    <>
      {comfy.map((x) => (
        <SettingsBlock key={x.url} title={found > 1 ? t("settingsImageModels.titleAt", { url: hostOf(x.url) }) : t("settingsImageModels.title")}>
          <div data-comfy-models={x.url}>
            {x.models.length === 0 ? (
              <p className={s.note}>{t("settingsImageModels.empty")}</p>
            ) : (
              x.models.map((m) => (
                <div key={`${m.kind}:${m.name}`} className={s.model} data-stroke="line" data-edge="bottom" data-image-model={m.kind}>
                  <span className={s.modelName} title={m.name}>
                    {m.name}
                  </span>
                  <span className={s.meta}>
                    {m.kind === "checkpoint"
                      ? t("settingsImageModels.checkpoint")
                      : [t("settingsImageModels.diffusion"), m.family ?? t("settingsImageModels.unsupported")].join(" · ")}
                  </span>
                </div>
              ))
            )}
          </div>
        </SettingsBlock>
      ))}
    </>
  );
}

function GitFolder({ settings, servers, savingFolder, onSaveFolder, onDraft, error }: ImagesViewProps) {
  const { t } = useTranslation();
  const saved = settings?.comfyuiPath ?? "";
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? saved;
  const dirty = draft !== null && draft.trim() !== saved;
  // The saved folder changed to the one in the field (here or in another window): the edit is done.
  useEffect(() => {
    if (draft !== null && draft.trim() === saved) setDraft(null);
  }, [draft, saved]);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!dirty || savingFolder) return;
    const sent = text.trim();
    if (await onSaveFolder(sent)) setDraft((cur) => (cur !== null && cur.trim() === sent ? null : cur));
  };
  // A saved folder the daemon did not take for a ComfyUI checkout, once a list looked for with that folder came.
  const notFound =
    !!saved && !dirty && servers !== null && servers.comfyuiPath === saved && !servers.installs.some((i) => i.kind === "comfyui-git" && i.path === saved);
  return (
    <SettingsBlock title={t("settingsImages.git.title")}>
      <SettingsRow
        label={t("settingsImages.git.folder")}
        labelFor="images-comfyui-path"
        hint={t("settingsImages.git.hint")}
        error={
          notFound ? (
            <span className={s.warnInline} data-images-not-found="">
              {t("settingsImages.git.notFound")}
            </span>
          ) : undefined
        }
      >
        <form className={s.folderForm} onSubmit={(e) => void submit(e)}>
          <SettingsInput
            id="images-comfyui-path"
            mono
            width={280}
            placeholder={t("settingsImages.git.placeholder")}
            value={text}
            disabled={!settings || savingFolder}
            invalid={error?.code === "image_gen_settings_invalid"}
            onChange={(e) => {
              setDraft(e.target.value);
              onDraft?.();
            }}
          />
          <Button size="sm" type="submit" disabled={!settings || !dirty || savingFolder}>
            {t(savingFolder ? "settingsImages.git.saving" : "settingsImages.git.save")}
          </Button>
          {saved && !dirty && (
            <SettingsLink quiet disabled={savingFolder} onClick={() => void onSaveFolder("")}>
              {t("settingsImages.git.clear")}
            </SettingsLink>
          )}
        </form>
      </SettingsRow>
    </SettingsBlock>
  );
}
