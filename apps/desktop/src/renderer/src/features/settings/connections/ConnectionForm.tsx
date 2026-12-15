// Add or change a connection (not drawn in design.pen; built from screen 5's rows, CONN-039): type,
// name, URL, key, format, «Проверить связь» with what the server answered per format. The key is
// never shown: an existing one is only «ключ задан» with «Заменить» and «Удалить». An OpenAI-compatible
// server is local or cloud (POLISH-066): by its address until the user picks one, which is then stored.
import { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { connectableUrl, isUnencrypted, isWildcardUrl, placeOf } from "@code-gremlin/client";
import type { ClientError, ConnectionInfo, ConnectionInput, ConnectionTestResult, ConnectionType, ConversationFormat } from "@code-gremlin/client";
import { Button, type MenuEntry } from "@/ui";
import { Dropdown } from "../Dropdown";
import { SettingsRow, TextValue } from "../SettingsRows";
import { errorText } from "./errors";
import s from "./ConnectionForm.module.css";

export const CONNECTION_TYPES: readonly ConnectionType[] = ["llama.app", "lmstudio", "omlx", "openai-compatible", "anthropic", "openai"];
const FORMATS: readonly ConversationFormat[] = ["chat", "responses", "messages"];

/** Formats a type allows and its default (the daemon's `formatsOf` / `defaultFormat`, SPEC 4.1). */
export function formatsOf(type: ConnectionType): ConversationFormat[] {
  if (type === "anthropic") return ["messages"];
  if (type === "openai") return ["responses"];
  return [...FORMATS];
}
const defaultFormat = (type: ConnectionType): ConversationFormat => formatsOf(type)[0]!;

/** URL a new connection of the type starts with; cloud types have the provider's own. */
export const DEFAULT_URLS: Record<ConnectionType, string> = {
  "llama.app": "http://127.0.0.1:9931/v1",
  lmstudio: "http://127.0.0.1:1234/v1",
  omlx: "http://127.0.0.1:8000/v1",
  "openai-compatible": "",
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com/v1",
};

export interface ConnectionFormProps {
  /** The connection to change; absent: a new one. */
  connection?: ConnectionInfo;
  busy?: boolean;
  error?: ClientError | null;
  /** The last check and whether one is under way. */
  test?: { running: boolean; result?: ConnectionTestResult; error?: ClientError } | null;
  onTest(input: ConnectionInput): void;
  /** Add: the fields; change: only what changed. */
  onSubmit(input: ConnectionInput): void;
  onCancel(): void;
  /** «Удалить подключение» (change only). */
  onRemove?(): void;
  /** A field changed: a check of the old values no longer describes the form. */
  onEdit?(): void;
  /** The daemon takes `kind` (protocol 2, POLISH-066): else the form has no «Где сервер». Default true. */
  knowsKind?: boolean;
  /** The daemon knows type `omlx` (protocol 43, CONN-169): else the type is not offered. Default true. */
  knowsOmlx?: boolean;
  /** The daemon takes a server at a private address for a local one (protocol 61, CONN-252). Default true. */
  knowsLan?: boolean;
  /**
   * A new connection starts with this type and address (CONN-169: a found server that wants a key), the focus in
   * the key field: the user types their own key.
   */
  initial?: { type: ConnectionType; url: string };
}

type ConnectionKind = "local" | "cloud";

/**
 * The kind the daemon gives an OpenAI-compatible server it has no kind for (`kindOf`): local on this Mac and on the
 * local network, where a daemon from before CONN-252 says cloud.
 */
export function addressKind(url: string, knowsLan = true): ConnectionKind {
  const place = placeOf(connectableUrl(url));
  return place === "internet" || (place === "network" && !knowsLan) ? "cloud" : "local";
}

type KeyState = { kind: "keep" } | { kind: "new"; value: string } | { kind: "remove" };

export function ConnectionForm({ connection: c, busy, error, test, onTest, onSubmit, onCancel, onRemove, onEdit, knowsKind = true, knowsOmlx = true, knowsLan = true, initial }: ConnectionFormProps) {
  const { t } = useTranslation();
  const ids = useId();
  const draft = c ? undefined : initial;
  const startType = c?.type ?? draft?.type ?? "openai-compatible";
  const [type, setTypeState] = useState<ConnectionType>(startType);
  const [name, setName] = useState(c?.name ?? "");
  const [url, setUrlState] = useState(c?.url ?? draft?.url ?? DEFAULT_URLS["openai-compatible"]);
  const [urlTouched, setUrlTouched] = useState(!!c || !!draft);
  // `0.0.0.0` was typed: the note about it stays after the field has become 127.0.0.1.
  const [wildcard, setWildcard] = useState(false);
  const [format, setFormatState] = useState<ConversationFormat>(c?.format ?? defaultFormat(startType));
  const [key, setKeyState] = useState<KeyState>(c?.hasKey ? { kind: "keep" } : { kind: "new", value: "" });
  // The kind picked in this form; until then the saved one, which the daemon drops with a new URL or type.
  const [kindPicked, setKindPicked] = useState<ConnectionKind | null>(null);
  // What a check sends (not the name): a change of it makes the shown check stale.
  const setType = (x: ConnectionType) => (setTypeState(x), onEdit?.());
  const setUrl = (x: string) => (setUrlState(x), onEdit?.());
  const setFormat = (x: ConversationFormat) => (setFormatState(x), onEdit?.());
  const setKey = (x: KeyState) => (setKeyState(x), onEdit?.());

  const formats = formatsOf(type);
  const kindRow = knowsKind && type === "openai-compatible";
  const savedKind = c && type === c.type && connectableUrl(url.trim().replace(/\/+$/, "")) === c.url ? c.ownKind : undefined;
  const kindSet = kindPicked ?? savedKind;
  const kind = kindSet ?? addressKind(url, knowsLan);
  const pickKind = (x: ConnectionKind) => (setKindPicked(x), onEdit?.());
  const pickType = (next: ConnectionType) => {
    setType(next);
    if (!urlTouched) setUrl(DEFAULT_URLS[next]);
    if (!formatsOf(next).includes(format)) setFormat(defaultFormat(next));
  };

  /** Everything for a new connection or a check; for a change, only what differs. */
  const input = (all: boolean): ConnectionInput => {
    const out: ConnectionInput = {};
    if (all || type !== c?.type) out.type = type;
    const nameNow = name.trim();
    if (all ? nameNow : nameNow !== (c?.name ?? "")) out.name = nameNow || null;
    const urlNow = connectableUrl(url.trim());
    if (all ? urlNow : urlNow !== c?.url) out.url = urlNow || null;
    if (all || format !== c?.format) out.format = format;
    // Only a pick goes out: the saved kind stays by itself, an address kind is the daemon's own default.
    if (kindRow && kindPicked && kindPicked !== savedKind) out.kind = kindPicked;
    if (key.kind === "new" && key.value) out.apiKey = key.value;
    if (key.kind === "remove" && !all) out.apiKey = null;
    return out;
  };

  const typeItems: MenuEntry[] = CONNECTION_TYPES.filter((x) => knowsOmlx || x !== "omlx" || type === "omlx").map((x) => ({ id: x, label: t(`settingsConnections.form.types.${x}`) }));
  const formatItems: MenuEntry[] = formats.map((x) => ({ id: x, label: t(`settingsConnections.form.formats.${x}`) }));
  const kindItems: MenuEntry[] = (["local", "cloud"] as const).map((x) => ({ id: x, label: t(`connectionKind.${x}`) }));

  let keyControl: ReactNode;
  if (key.kind === "keep") {
    keyControl = (
      <>
        <TextValue>{t("settingsConnections.form.keySet")}</TextValue>
        <button type="button" className={s.link} onClick={() => setKey({ kind: "new", value: "" })}>
          {t("settingsConnections.form.keyReplace")}
        </button>
        <button type="button" className={s.link2} onClick={() => setKey({ kind: "remove" })}>
          {t("settingsConnections.form.keyRemove")}
        </button>
      </>
    );
  } else if (key.kind === "remove") {
    keyControl = (
      <>
        <span className={s.muted}>{t("settingsConnections.form.keyRemoved")}</span>
        <button type="button" className={s.link} onClick={() => setKey({ kind: "keep" })}>
          {t("settingsConnections.form.keyKeep")}
        </button>
      </>
    );
  } else {
    keyControl = (
      <>
        <span className={s.box} data-stroke="line-strong">
          <input
            id={`${ids}-key`}
            className={s.input}
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder={t("settingsConnections.form.keyPlaceholder")}
            value={key.value}
            onChange={(e) => setKey({ kind: "new", value: e.target.value })}
            autoFocus={!!draft}
          />
        </span>
        {c?.hasKey && (
          <button type="button" className={s.link2} onClick={() => setKey({ kind: "keep" })}>
            {t("settingsConnections.form.keyKeep")}
          </button>
        )}
      </>
    );
  }

  const submit = () => onSubmit(input(!c));
  return (
    <form
      className={s.form}
      aria-label={t(c ? "settingsConnections.form.editTitle" : "settingsConnections.form.addTitle")}
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy) submit();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.defaultPrevented) {
          e.preventDefault();
          onCancel();
        }
      }}
    >
      {!c && <h2 className={s.title}>{t("settingsConnections.form.addTitle")}</h2>}
      <div className={s.rows}>
        <SettingsRow label={t("settingsConnections.form.type")}>
          <Dropdown
            label={t("settingsConnections.form.type")}
            items={typeItems}
            selected={type}
            onSelect={(id) => pickType(id as ConnectionType)}
            menuWidth={200}
          >
            <TextValue>{t(`settingsConnections.form.types.${type}`)}</TextValue>
          </Dropdown>
        </SettingsRow>
        <SettingsRow label={t("settingsConnections.form.name")} labelFor={`${ids}-name`}>
          <span className={s.box} data-stroke="line-strong">
            <input
              id={`${ids}-name`}
              className={s.input}
              placeholder={t("settingsConnections.form.namePlaceholder")}
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoFocus={!c && !draft}
            />
          </span>
        </SettingsRow>
        <SettingsRow
          label={t("settingsConnections.form.url")}
          labelFor={`${ids}-url`}
          error={
            wildcard ? (
              <span className={s.note} role="note">
                {t("lan.wildcard")}
              </span>
            ) : isUnencrypted(url) ? (
              <span className={s.note} data-warn role="note">
                {t("lan.unencrypted")}
              </span>
            ) : undefined
          }
        >
          <span className={s.box} data-stroke="line-strong">
            <input
              id={`${ids}-url`}
              className={`${s.input} ${s.mono}`}
              spellCheck={false}
              placeholder={t("settingsConnections.form.urlPlaceholder")}
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                setUrlTouched(true);
                setWildcard(isWildcardUrl(e.target.value));
              }}
              // The same server for a check: its answer stays.
              onBlur={() => setUrlState(connectableUrl(url))}
            />
          </span>
        </SettingsRow>
        {kindRow && (
          <SettingsRow label={t("connectionKind.label")} hint={t(kind === "local" ? "connectionKind.hintLocal" : "connectionKind.hintCloud")}>
            <Dropdown label={t("connectionKind.label")} items={kindItems} selected={kind} onSelect={(id) => pickKind(id as ConnectionKind)} menuWidth={200}>
              <TextValue>{t(`connectionKind.${kind}`)}</TextValue>
              {!kindSet && <span className={s.muted}>{t("connectionKind.byAddress")}</span>}
            </Dropdown>
          </SettingsRow>
        )}
        <SettingsRow label={t("settingsConnections.form.key")} labelFor={key.kind === "new" ? `${ids}-key` : undefined}>
          {keyControl}
        </SettingsRow>
        <SettingsRow label={t("settingsConnections.form.format")} hint={t("settingsConnections.form.formatHint")}>
          <Dropdown
            label={t("settingsConnections.form.format")}
            items={formatItems}
            selected={format}
            disabled={formats.length < 2}
            onSelect={(id) => setFormat(id as ConversationFormat)}
            menuWidth={200}
          >
            <TextValue>{t(`settingsConnections.form.formats.${format}`)}</TextValue>
          </Dropdown>
        </SettingsRow>
      </div>
      {test && (test.result || test.error) && <TestResult result={test.result} error={test.error} />}
      {error && (
        <p className={s.error} role="alert">
          {errorText(t, error)}
        </p>
      )}
      <div className={s.actions}>
        {onRemove && (
          <button type="button" className={s.danger} onClick={onRemove}>
            {t("settingsConnections.form.remove")}
          </button>
        )}
        <span className={s.spacer} />
        <Button size="sm" variant="ghost" className={s.testButton} disabled={test?.running} // A check of a change sends what Save would (a key marked for removal, a cleared URL) over the rest.
          onClick={() => onTest(c ? { ...input(true), ...input(false) } : input(true))}>
          {t(test?.running ? "settingsConnections.form.testing" : "settingsConnections.form.test")}
        </Button>
        <Button size="sm" onClick={onCancel}>
          {t("settingsConnections.form.cancel")}
        </Button>
        <Button size="sm" variant="primary" type="submit" disabled={busy}>
          {t(c ? "settingsConnections.form.save" : "settingsConnections.form.add")}
        </Button>
      </div>
    </form>
  );
}

/** One line: whether the server answers, the key, and each format. */
export function TestResult({ result, error }: { result?: ConnectionTestResult; error?: ClientError }) {
  const { t } = useTranslation();
  if (!result)
    return (
      <p className={s.result} data-bad role="status">
        {error ? errorText(t, error) : ""}
      </p>
    );
  if (!result.reachable) {
    return (
      <p className={s.result} data-bad role="status">
        {result.error ? errorText(t, result.error) : t("settingsConnections.form.result.unreachable")}
      </p>
    );
  }
  const parts: string[] = [t("settingsConnections.form.result.reachable")];
  if (result.auth === "ok") parts.push(t("settingsConnections.form.result.authOk"));
  if (result.auth === "failed") parts.push(t("settingsConnections.form.result.authFailed"));
  for (const f of FORMATS) {
    const v = result.formats[f];
    const format = t(`settingsConnections.form.formats.${f}`);
    parts.push(
      t(
        v === true
          ? "settingsConnections.form.result.formatYes"
          : v === false
            ? "settingsConnections.form.result.formatNo"
            : "settingsConnections.form.result.formatUnknown",
        {
          format,
        },
      ),
    );
  }
  return (
    <p className={s.result} data-bad={result.auth === "failed" || undefined} role="status">
      {parts.join(" · ")}
    </p>
  );
}
