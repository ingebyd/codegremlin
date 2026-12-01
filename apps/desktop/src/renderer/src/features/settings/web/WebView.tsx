// «Web» of the settings (WEB-136; not in design.pen, built from screen 5's rows like «Сжатие контекста»): the switch of
// the web tools, the user's SearXNG address with «Сохранить», and «Проверить» (one test search through `web.test`) with
// a result in words; a SearXNG that does not serve JSON gets the `settings.yml` lines to add. Presentational: data and
// actions come through props (connected.tsx).
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { ClientError, WebSettings, WebTest } from "@code-gremlin/client";
import { Button, Toggle } from "@/ui";
import { SettingsBlock, SettingsError, SettingsInput, SettingsPage, SettingsRow } from "../SettingsRows";
import s from "./Web.module.css";

export type WebBusy = "save" | "test";

/** A check's answer; `draft`: it checked the address in the field, not the saved one. */
export type WebCheck = WebTest & { draft?: boolean };

export interface WebViewProps {
  /** The daemon has no web settings (before protocol 30): only a note. */
  unsupported?: boolean;
  /** Null until the daemon sent them. */
  settings: WebSettings | null;
  busy?: WebBusy | null;
  check?: WebCheck | null;
  /** A refused change (a wrong address, a config that was not written). */
  error?: ClientError | null;
  onEnabled(on: boolean): void;
  /** Saves the address ("" clears it); resolves true when saved. */
  onSaveUrl(url: string): Promise<boolean> | boolean;
  /** Checks the address in the field (`draft`) or the saved one. */
  onCheck(url: string | undefined): void;
  /** The field changed: an earlier check or error no longer applies. */
  onDraft?(): void;
  /** Blocks after the section's own (BRW-154: «Очистить данные браузера»), shown whatever the daemon supports. */
  extra?: ReactNode;
}

/** What SearXNG's `settings.yml` needs for the JSON answers. */
export const SEARXNG_JSON_EXAMPLE = "search:\n  formats:\n    - html\n    - json";

/** Text of an error of this section (a refused change or a failed check). */
export function webErrorText(t: TFunction, error: ClientError): string {
  const p = (error.params ?? {}) as Record<string, unknown>;
  const str = (k: string) => (typeof p[k] === "string" || typeof p[k] === "number" ? String(p[k]) : "");
  switch (error.code) {
    case "web_settings_invalid":
      return t(p.field === "enabled" ? "settingsWeb.errors.enabledInvalid" : "settingsWeb.errors.urlInvalid");
    case "web_search_unreachable":
      return t("settingsWeb.errors.web_search_unreachable", { url: str("url"), detail: error.detail ? `: ${error.detail}` : "" });
    case "web_search_no_json":
      return t("settingsWeb.errors.web_search_no_json", { url: str("url") });
    case "web_search_error":
      return t("settingsWeb.errors.web_search_error", { status: str("status") || "?" });
    case "web_search_not_configured":
    case "config_write_failed":
    case "unsupported_by_daemon":
    case "not_connected":
      return t(`settingsWeb.errors.${error.code}`);
    case "connection_lost":
      return t("settingsWeb.errors.not_connected");
    default:
      return t("settingsWeb.errors.other", { code: error.code });
  }
}

export function WebView({ unsupported, settings, busy, check, error, onEnabled, onSaveUrl, onCheck, onDraft, extra }: WebViewProps) {
  const { t } = useTranslation();
  const saved = settings?.searxngUrl ?? "";
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? saved;
  const dirty = draft !== null && draft.trim() !== saved;
  // The saved address changed to the one in the field (here or in another window): the edit is done.
  useEffect(() => {
    if (draft !== null && draft.trim() === saved) setDraft(null);
  }, [draft, saved]);

  if (unsupported) {
    return (
      <SettingsPage title={t("settings.sections.web")} subtitle={t("settingsWeb.subtitle")}>
        <p className={s.note}>{t("settingsWeb.unsupported")}</p>
        {extra}
      </SettingsPage>
    );
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!dirty || busy) return;
    const sent = text.trim();
    if (await onSaveUrl(sent)) setDraft((cur) => (cur !== null && cur.trim() === sent ? null : cur));
  };
  const status = !settings ? null : !settings.enabled ? t("settingsWeb.off") : !settings.searxngUrl ? t("settingsWeb.notSet") : null;
  const checkUrl = text.trim();
  return (
    <SettingsPage title={t("settings.sections.web")} subtitle={t("settingsWeb.subtitle")}>
      <SettingsBlock>
        <SettingsRow label={t("settingsWeb.enabled")} hint={t("settingsWeb.enabledHint")}>
          <Toggle checked={settings?.enabled ?? false} disabled={!settings} onChange={onEnabled} label={t("settingsWeb.enabled")} />
        </SettingsRow>
        <SettingsRow label={t("settingsWeb.url")} labelFor="web-searxng-url" hint={t("settingsWeb.urlHint")}>
          <form className={s.urlForm} onSubmit={(e) => void submit(e)}>
            <SettingsInput
              id="web-searxng-url"
              mono
              width={280}
              inputMode="url"
              placeholder={t("settingsWeb.urlPlaceholder")}
              value={text}
              // Locked while a save is under way: an edit then would be taken for the saved address or lost.
              disabled={!settings || busy === "save"}
              invalid={error?.code === "web_settings_invalid" || check?.ok === false}
              onChange={(e) => {
                setDraft(e.target.value);
                onDraft?.();
              }}
            />
            <Button size="sm" type="submit" disabled={!settings || !dirty || !!busy}>
              {t(busy === "save" ? "settingsWeb.saving" : "settingsWeb.save")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              title={t("settingsWeb.testHint")}
              disabled={!settings || !checkUrl || !!busy}
              onClick={() => onCheck(dirty ? checkUrl : undefined)}
            >
              {t(busy === "test" ? "settingsWeb.testing" : "settingsWeb.test")}
            </Button>
          </form>
        </SettingsRow>
        {status && (
          <p className={s.note} data-web-status="">
            {status}
          </p>
        )}
      </SettingsBlock>
      {check && <CheckResult check={check} />}
      {error && <SettingsError>{webErrorText(t, error)}</SettingsError>}
      {extra}
    </SettingsPage>
  );
}

function CheckResult({ check }: { check: WebCheck }) {
  const { t } = useTranslation();
  if (check.ok) {
    const count = check.results ?? 0;
    return (
      <p className={s.ok} role="status" data-web-check="ok">
        {count > 0 ? t("settingsWeb.ok", { count }) : t("settingsWeb.okEmpty")}
        {check.draft ? ` · ${t("settingsWeb.okDraft")}` : ""}
      </p>
    );
  }
  const error = check.error ?? { code: "web_search_error" };
  return (
    <div className={s.failed} data-web-check={error.code}>
      <SettingsError>{webErrorText(t, error)}</SettingsError>
      {error.code === "web_search_no_json" && (
        <div className={s.example}>
          <span>{t("settingsWeb.jsonExample")}</span>
          <pre className={s.code}>{SEARXNG_JSON_EXAMPLE}</pre>
        </div>
      )}
    </div>
  );
}
