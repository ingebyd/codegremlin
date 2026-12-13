// «Командная строка» of the settings (CLI-237): the `gremlin` command in ~/.local/bin. The state, the path and the
// version of an installed command, «Установить» / «Удалить», a note with the line for ~/.zshrc when the folder is not
// on the PATH of the user's shell. A dev run (or an app run from a disk image) shows the section off with the reason.
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { CliCommandResult, CliCommandState } from "../../../../../shared/api";
import { Button } from "@/ui";
import { SettingsBlock, SettingsError, SettingsPage, SettingsRow, TextValue } from "../SettingsRows";
import rs from "../SettingsRows.module.css";
import s from "./Cli.module.css";

export interface CliViewProps {
  /** Null while main has not answered yet. */
  state: CliCommandState | null;
  busy?: "install" | "remove" | null;
  /** The last failed install or remove. */
  error?: Extract<CliCommandResult, { ok: false }> | null;
  onInstall(): void;
  onRemove(): void;
}

function statusText(t: TFunction, state: CliCommandState | null): string {
  if (!state) return t("cliCommand.states.loading");
  switch (state.state) {
    case "disabled":
      return t(`cliCommand.disabled.${state.reason}`);
    case "absent":
      return t("cliCommand.states.absent");
    case "foreign":
      return t("cliCommand.states.foreign", { path: state.path });
    case "installed":
      return state.current ? t("cliCommand.states.installed") : t("cliCommand.states.stale");
  }
}

export function CliView({ state, busy = null, error = null, onInstall, onRemove }: CliViewProps) {
  const { t } = useTranslation();
  const ready = state !== null && state.state !== "disabled";
  const installed = state?.state === "installed";
  return (
    <SettingsPage title={t("settings.sections.cli")} subtitle={t("cliCommand.subtitle")}>
      <SettingsBlock>
        <SettingsRow label={t("cliCommand.command")}>
          <span className={s.mono}>{t("cliCommand.name")}</span>
        </SettingsRow>
        <SettingsRow label={t("cliCommand.status")}>
          <span data-cli-status={state?.state ?? "loading"}>
            <TextValue>{statusText(t, state)}</TextValue>
          </span>
        </SettingsRow>
        {ready && (
          <SettingsRow label={t("cliCommand.path")}>
            <span className={s.mono} data-cli-path="">
              {state.path}
            </span>
          </SettingsRow>
        )}
        {installed && (
          <>
            <SettingsRow label={t("cliCommand.version")}>
              <TextValue>{state.version}</TextValue>
            </SettingsRow>
            <SettingsRow label={t("cliCommand.app")}>
              <span className={s.mono}>{state.appPath}</span>
            </SettingsRow>
          </>
        )}
      </SettingsBlock>
      {ready && state.onPath !== true && (
        <div className={s.note} data-cli-path-note="">
          <p className={s.noteText}>{state.onPath === false ? t("cliCommand.pathMissing", { dir: state.binDir }) : t("cliCommand.pathUnknown")}</p>
          <pre className={s.code}>{state.pathLine}</pre>
        </div>
      )}
      {ready && state.state !== "foreign" && (
        <div className={rs.actions}>
          <Button size="sm" variant={installed ? undefined : "primary"} disabled={busy !== null} onClick={onInstall}>
            {installed ? t("cliCommand.reinstall") : t("cliCommand.install")}
          </Button>
          {installed && (
            <Button size="sm" disabled={busy !== null} onClick={onRemove}>
              {t("cliCommand.remove")}
            </Button>
          )}
        </div>
      )}
      {error && <SettingsError>{t(`cliCommand.errors.${error.code}`, { detail: error.detail ?? "" })}</SettingsError>}
      {ready && <p className={s.usage}>{t("cliCommand.usage")}</p>}
    </SettingsPage>
  );
}
