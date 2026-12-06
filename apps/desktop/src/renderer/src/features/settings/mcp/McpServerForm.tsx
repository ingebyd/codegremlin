// Add or change a global MCP server (MCP-051; not drawn in design.pen, built from screen 5's rows and the
// connection form): name, type; stdio: command, arguments, environment variables; HTTP: address, headers,
// token; who gets it (MCP-181: «Глобальный» or chosen projects). A value marked «секрет» goes to the daemon's secrets.json and never comes back: a stored one is
// only «задан» with «Заменить» and «Убрать».
import { useId, useState, type ReactNode } from "react";
import { Check } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ClientError, McpServerInfo, McpServerInput, McpTransport } from "@code-gremlin/client";
import { Button, Icon, type MenuEntry } from "@/ui";
import { Dropdown } from "../Dropdown";
import { SettingsInput, SettingsLink, SettingsRow, TextValue } from "../SettingsRows";
import { AccessControl } from "./Access";
import { mcpErrorText } from "./errors";
import s from "./Mcp.module.css";

const TYPES: readonly McpTransport[] = ["stdio", "http", "sse"];
/** The header the token goes in. */
export const TOKEN_HEADER = "Authorization";

/**
 * A variable or header in the form. `stored`: a secret the daemon has (its value is not here) and that is
 * kept; `was`: the name had a stored secret when the form opened («Оставить» brings it back).
 */
interface Pair {
  id: number;
  name: string;
  value: string;
  secret: boolean;
  stored: boolean;
  was: boolean;
}

type TokenState = { kind: "keep" } | { kind: "new"; value: string } | { kind: "remove" };

export interface McpServerFormProps {
  /** The global server to change; absent: a new one. */
  server?: McpServerInfo;
  busy?: boolean;
  error?: ClientError | null;
  onSubmit(name: string, input: McpServerInput): void;
  onCancel(): void;
  /** «Удалить сервер» (change only). */
  onRemove?(): void;
  /** Projects to offer for «Доступ» (MCP-181): the folders sessions were made in. */
  projectChoices?: readonly string[];
  /** «Выбрать папку…» of «Доступ»: the folder picked, null when cancelled. */
  onPickFolder?(): Promise<string | null>;
  /** The daemon limits servers to projects (protocol 44): «Доступ» shown. Default true. */
  access?: boolean;
}

let nextId = 1;
const pair = (p: Partial<Pair> = {}): Pair => ({ id: nextId++, name: "", value: "", secret: false, stored: false, was: false, ...p });

function initialPairs(plain: Record<string, string> | undefined, secret: readonly string[] | undefined, skip?: string): Pair[] {
  return [
    ...Object.entries(plain ?? {}).map(([name, value]) => pair({ name, value })),
    ...(secret ?? []).filter((n) => n !== skip).map((name) => pair({ name, secret: true, stored: true, was: true })),
  ];
}

const sameMap = (a: Record<string, string>, b: Record<string, string> | undefined) => {
  const bb = b ?? {};
  const ka = Object.keys(a);
  return ka.length === Object.keys(bb).length && ka.every((k) => bb[k] === a[k]);
};
const sameList = (a: readonly string[], b: readonly string[] | undefined) => a.length === (b?.length ?? 0) && a.every((x, i) => b![i] === x);
/** The same access (MCP-181): both global, or the same projects in any order. */
const sameAccess = (a: readonly string[] | null, b: readonly string[] | undefined) => (a === null || b === undefined ? a === null && b === undefined : a.length === b.length && a.every((x) => b.includes(x)));

/** Plain values of the named rows. */
function plainMap(rows: readonly Pair[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows) if (r.name.trim() && !r.secret) out[r.name.trim()] = r.value;
  return out;
}

/**
 * Secret changes: a new value for a row typed in, `null` for a stored secret no longer kept (removed,
 * replaced without a value, made plain). With `all` (a new server or a changed type) only new values.
 */
function secretChanges(rows: readonly Pair[], before: readonly string[], all: boolean, extra: Record<string, string | null> = {}): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  const kept = new Set<string>();
  for (const r of rows) {
    const name = r.name.trim();
    if (!name || !r.secret) continue;
    if (r.stored) kept.add(name);
    else if (r.value) out[name] = r.value;
    // «Заменить» left empty keeps the stored value: only «Убрать» deletes it.
    else if (r.was) kept.add(name);
  }
  Object.assign(out, extra);
  if (!all) for (const name of before) if (!kept.has(name) && !(name in out)) out[name] = null;
  return out;
}

export function McpServerForm({ server, busy, error, onSubmit, onCancel, onRemove, projectChoices = [], onPickFolder = async () => null, access = true }: McpServerFormProps) {
  // Changes are against the server as the form opened (a change from elsewhere meanwhile is not reverted).
  const [sv] = useState(server);
  const { t } = useTranslation();
  const ids = useId();
  const [name, setName] = useState(sv?.name ?? "");
  const [type, setType] = useState<McpTransport>(sv?.transport ?? "stdio");
  const [command, setCommand] = useState(sv?.command ?? "");
  const [args, setArgs] = useState<string[]>(sv?.args ?? []);
  const [env, setEnv] = useState<Pair[]>(() => initialPairs(sv?.env, sv?.secretEnv));
  const [url, setUrl] = useState(sv?.url ?? "");
  const [headers, setHeaders] = useState<Pair[]>(() => initialPairs(sv?.headers, sv?.secretHeaders, TOKEN_HEADER));
  const hadToken = !!sv?.secretHeaders?.includes(TOKEN_HEADER);
  const [token, setToken] = useState<TokenState>(hadToken ? { kind: "keep" } : { kind: "new", value: "" });
  const [projects, setProjects] = useState<string[] | null>(sv?.projects ? [...sv.projects] : null);
  const [missing, setMissing] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);

  const stdio = type === "stdio";
  const input = (): McpServerInput => {
    // Everything for a new server or a switch between stdio and HTTP (the daemon drops the other kind's
    // fields); between HTTP and SSE the fields stay, so only changes and removals go.
    const all = !sv || (sv.transport === "stdio") !== (type === "stdio");
    const out: McpServerInput = {};
    if (!sv || sv.transport !== type) out.type = type;
    if (stdio) {
      const cmd = command.trim();
      if (all || cmd !== sv?.command) out.command = cmd;
      // Arguments go as typed (spaces and empty ones count); a row goes only by «Убрать».
      const a = args;
      if (all ? a.length > 0 : !sameList(a, sv?.args)) out.args = a.length || all ? a : null;
      const e = plainMap(env);
      if (all ? Object.keys(e).length > 0 : !sameMap(e, sv?.env)) out.env = Object.keys(e).length || all ? e : null;
      const se = secretChanges(env, sv?.secretEnv ?? [], all);
      if (Object.keys(se).length) out.secretEnv = se;
    } else {
      const u = url.trim();
      if (all || u !== sv?.url) out.url = u;
      const h = plainMap(headers);
      if (all ? Object.keys(h).length > 0 : !sameMap(h, sv?.headers)) out.headers = Object.keys(h).length || all ? h : null;
      const tokenChange: Record<string, string | null> = {};
      const typed = token.kind === "new" ? token.value.trim() : "";
      if (typed) tokenChange[TOKEN_HEADER] = /^bearer\s/i.test(typed) ? typed : `Bearer ${typed}`;
      // The stored token goes only with «Убрать» (or a new one): «Заменить» left empty keeps it.
      const dropToken = token.kind === "remove" || !!typed;
      const before = (sv?.secretHeaders ?? []).filter((n) => n !== TOKEN_HEADER || dropToken);
      const sh = secretChanges(headers, before, all, tokenChange);
      if (Object.keys(sh).length) out.secretHeaders = sh;
    }
    // Who gets it goes when it changed (a new server: only when limited). Also after a reconnect to a daemon without
    // it (`access` false): the client refuses it then, rather than the server becoming global (codex round 2).
    if (!sv ? projects !== null : !sameAccess(projects, sv.projects)) out.projects = projects;
    return out;
  };

  const submit = () => {
    if (busy) return;
    // Plain variables and headers go as a whole map: a change made elsewhere since the form opened would be undone.
    // So does the project list (MCP-181) when it goes: a project removed elsewhere would come back.
    const accessGoes = access && !sameAccess(projects, sv?.projects);
    const changedElsewhere = (x: McpServerInfo) => [x.env, x.headers, x.secretEnv, x.secretHeaders, ...(accessGoes ? [x.projects] : [])];
    if (sv && server && JSON.stringify(changedElsewhere(server)) !== JSON.stringify(changedElsewhere(sv))) {
      setMissing(null);
      setConflict(true);
      return;
    }
    const need = !sv && !name.trim() ? "name" : stdio && !command.trim() ? "command" : !stdio && !url.trim() ? "url" : access && projects !== null && projects.length === 0 ? "projects" : null;
    setMissing(need);
    if (need) return;
    onSubmit(sv?.name ?? name.trim(), input());
  };

  const typeItems: MenuEntry[] = TYPES.map((x) => ({ id: x, label: t(`settingsMcp.form.types.${x}`) }));

  return (
    <form
      className={s.form}
      aria-label={sv ? sv.name : t("settingsMcp.form.addTitle")}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.defaultPrevented) {
          e.preventDefault();
          onCancel();
        }
      }}
    >
      {!sv && <h2 className={s.formTitle}>{t("settingsMcp.form.addTitle")}</h2>}
      <div className={s.formRows}>
        {!sv && (
          <SettingsRow label={t("settingsMcp.form.name")} labelFor={`${ids}-name`} hint={t("settingsMcp.form.nameHint")}>
            <span className={s.fieldLine}>
              <SettingsInput id={`${ids}-name`} mono width={240} placeholder={t("settingsMcp.form.namePlaceholder")} value={name} invalid={missing === "name"} autoFocus onChange={(e) => setName(e.target.value)} />
            </span>
          </SettingsRow>
        )}
        <SettingsRow label={t("settingsMcp.form.type")}>
          <Dropdown label={t("settingsMcp.form.type")} items={typeItems} selected={type} onSelect={(id) => setType(id as McpTransport)} menuWidth={200}>
            <TextValue>{t(`settingsMcp.form.types.${type}`)}</TextValue>
          </Dropdown>
        </SettingsRow>
        {stdio ? (
          <>
            <SettingsRow label={t("settingsMcp.form.command")} labelFor={`${ids}-command`}>
              <SettingsInput id={`${ids}-command`} mono placeholder={t("settingsMcp.form.commandPlaceholder")} value={command} invalid={missing === "command"} onChange={(e) => setCommand(e.target.value)} />
            </SettingsRow>
            <SettingsRow label={t("settingsMcp.form.args")}>
              <div className={s.stack}>
                {args.map((a, i) => (
                  <div key={i} className={s.pair}>
                    <SettingsInput
                      mono
                      aria-label={t("settingsMcp.form.argLabel", { n: i + 1 })}
                      placeholder={t("settingsMcp.form.argPlaceholder")}
                      value={a}
                      onChange={(e) => setArgs((xs) => xs.map((x, j) => (j === i ? e.target.value : x)))}
                    />
                    <SettingsLink quiet aria-label={t("settingsMcp.form.removeRow", { name: a || t("settingsMcp.form.argLabel", { n: i + 1 }) })} onClick={() => setArgs((xs) => xs.filter((_, j) => j !== i))}>
                      {t("settingsMcp.form.remove")}
                    </SettingsLink>
                  </div>
                ))}
                <SettingsLink onClick={() => setArgs((xs) => [...xs, ""])}>{t("settingsMcp.form.addArg")}</SettingsLink>
              </div>
            </SettingsRow>
            <SettingsRow label={t("settingsMcp.form.env")}>
              <PairList rows={env} setRows={setEnv} namePlaceholder={t("settingsMcp.form.envNamePlaceholder")} addLabel={t("settingsMcp.form.addEnv")} />
            </SettingsRow>
          </>
        ) : (
          <>
            <SettingsRow label={t("settingsMcp.form.url")} labelFor={`${ids}-url`}>
              <SettingsInput id={`${ids}-url`} mono width={420} placeholder={t("settingsMcp.form.urlPlaceholder")} value={url} invalid={missing === "url"} onChange={(e) => setUrl(e.target.value)} />
            </SettingsRow>
            <SettingsRow label={t("settingsMcp.form.headers")}>
              <PairList rows={headers} setRows={setHeaders} namePlaceholder={t("settingsMcp.form.headerNamePlaceholder")} addLabel={t("settingsMcp.form.addHeader")} />
            </SettingsRow>
            <SettingsRow label={t("settingsMcp.form.token")} labelFor={token.kind === "new" ? `${ids}-token` : undefined} hint={t("settingsMcp.form.tokenHint")}>
              <span className={s.fieldLine}>
                <TokenControl id={`${ids}-token`} token={token} hadToken={hadToken} setToken={setToken} />
              </span>
            </SettingsRow>
          </>
        )}
        {access && (
        <SettingsRow label={t("mcpAccess.row")} hint={t("mcpAccess.rowHint")}>
          <AccessControl
            projects={projects}
            choices={projectChoices}
            invalid={missing === "projects"}
            onChange={(next) => {
              setProjects(next);
              if (missing === "projects") setMissing(null);
            }}
            onPickFolder={onPickFolder}
          />
        </SettingsRow>
        )}
      </div>
      <p className={s.formNote}>{t("settingsMcp.form.secretHint")}</p>
      {missing && (
        <p className={s.error} role="alert">
          {missing === "projects" ? t("mcpAccess.required") : t("settingsMcp.form.required", { label: t(`settingsMcp.form.${missing as "name" | "command" | "url"}`) })}
        </p>
      )}
      {conflict && (
        <p className={s.error} role="alert">
          {t("settingsMcp.form.conflict")}
        </p>
      )}
      {error && !missing && !conflict && (
        <p className={s.error} role="alert">
          {mcpErrorText(t, error)}
        </p>
      )}
      <div className={s.actions}>
        {onRemove && (
          <button type="button" className={s.danger} onClick={onRemove}>
            {t("settingsMcp.form.removeServer")}
          </button>
        )}
        <span className={s.spacer} />
        <Button size="sm" onClick={onCancel}>
          {t("settingsMcp.form.cancel")}
        </Button>
        <Button size="sm" variant="primary" type="submit" disabled={busy}>
          {t(sv ? "settingsMcp.form.save" : "settingsMcp.form.addButton")}
        </Button>
      </div>
    </form>
  );
}

function TokenControl({ id, token, hadToken, setToken }: { id: string; token: TokenState; hadToken: boolean; setToken(x: TokenState): void }) {
  const { t } = useTranslation();
  if (token.kind === "keep")
    return (
      <>
        <TextValue>{t("settingsMcp.form.secretSet")}</TextValue>
        <SettingsLink onClick={() => setToken({ kind: "new", value: "" })}>{t("settingsMcp.form.replace")}</SettingsLink>
        <SettingsLink quiet onClick={() => setToken({ kind: "remove" })}>
          {t("settingsMcp.form.remove")}
        </SettingsLink>
      </>
    );
  if (token.kind === "remove")
    return (
      <>
        <span className={s.muted}>{t("settingsMcp.form.removed")}</span>
        <SettingsLink onClick={() => setToken({ kind: "keep" })}>{t("settingsMcp.form.keep")}</SettingsLink>
      </>
    );
  return (
    <>
      <SettingsInput id={id} mono type="password" placeholder={t("settingsMcp.form.tokenPlaceholder")} value={token.value} onChange={(e) => setToken({ kind: "new", value: e.target.value })} />
      {hadToken && (
        <SettingsLink quiet onClick={() => setToken({ kind: "keep" })}>
          {t("settingsMcp.form.keep")}
        </SettingsLink>
      )}
    </>
  );
}

/** Rows «name, value, секрет, Убрать» and «Добавить …» under them. */
function PairList({ rows, setRows, namePlaceholder, addLabel }: { rows: Pair[]; setRows(f: (rows: Pair[]) => Pair[]): void; namePlaceholder: string; addLabel: string }) {
  const { t } = useTranslation();
  const change = (id: number, patch: Partial<Pair>) => setRows((xs) => xs.map((x) => (x.id === id ? { ...x, ...patch } : x)));
  return (
    <div className={s.stack}>
      {rows.map((r, i) => {
        const label = r.name.trim() || t("settingsMcp.form.rowName", { n: i + 1 });
        let value: ReactNode;
        if (r.stored) {
          value = (
            <>
              <TextValue>{t("settingsMcp.form.secretSet")}</TextValue>
              <SettingsLink onClick={() => change(r.id, { stored: false, value: "" })}>{t("settingsMcp.form.replace")}</SettingsLink>
            </>
          );
        } else {
          value = (
            <>
              <SettingsInput
                mono
                width={220}
                type={r.secret ? "password" : "text"}
                aria-label={t("settingsMcp.form.rowValue", { n: i + 1 })}
                placeholder={t("settingsMcp.form.valuePlaceholder")}
                value={r.value}
                onChange={(e) => change(r.id, { value: e.target.value })}
              />
              <SecretCheck
                checked={r.secret}
                label={t("settingsMcp.form.secret")}
                // A stored secret made plain needs its value typed in; made secret again it is kept.
                onChange={(secret) => change(r.id, secret && r.was && !r.value ? { secret, stored: true } : { secret })}
              />
              {r.was && r.secret && (
                <SettingsLink quiet onClick={() => change(r.id, { stored: true, value: "" })}>
                  {t("settingsMcp.form.keep")}
                </SettingsLink>
              )}
            </>
          );
        }
        return (
          <div key={r.id} className={s.pair}>
            <SettingsInput
              mono
              width={160}
              aria-label={t("settingsMcp.form.rowName", { n: i + 1 })}
              placeholder={namePlaceholder}
              value={r.name}
              readOnly={r.was}
              onChange={(e) => change(r.id, { name: e.target.value })}
            />
            {value}
            <SettingsLink quiet aria-label={t("settingsMcp.form.removeRow", { name: label })} onClick={() => setRows((xs) => xs.filter((x) => x.id !== r.id))}>
              {t("settingsMcp.form.remove")}
            </SettingsLink>
          </div>
        );
      })}
      <SettingsLink onClick={() => setRows((xs) => [...xs, pair()])}>{addLabel}</SettingsLink>
    </div>
  );
}

/** «секрет»: the dialogs' check (16 box, accent when on) with its word. */
function SecretCheck({ checked, label, onChange }: { checked: boolean; label: string; onChange(v: boolean): void }) {
  return (
    <label className={s.check}>
      <input type="checkbox" className={s.checkInput} checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className={s.checkBox} data-checked={checked || undefined} aria-hidden>
        {checked && <Icon icon={Check} size={12} />}
      </span>
      <span className={s.checkLabel}>{label}</span>
    </label>
  );
}
