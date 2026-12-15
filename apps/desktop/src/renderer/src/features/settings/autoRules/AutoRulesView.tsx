// «Правила Авто» (SPEC 7, CONN-040; compact since POLISH-119): the default mode (set in «Подключения / По
// умолчанию»), Auto's allowlist and denylist on two tabs with their counts, each a field «Добавить команду»
// over the commands as chips (built-in ones muted, «Вернуть по умолчанию» with a confirmation), and the
// projects' rules from «Всегда» with remove. Presentational: data and actions through props (connected.tsx,
// the stand).
import { useState, type FormEvent, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import type { ClientError, PermissionRulesState, ProjectRule } from "@code-gremlin/client";
import { useFormat } from "@/i18n/format";
import { Button, Dialog, Icon } from "@/ui";
import { lastPart } from "@/paths";
import { SettingsBlock, SettingsError, SettingsInput, SettingsLink, SettingsPage, SettingsRow, TextValue } from "../SettingsRows";
import { rulesErrorText } from "./errors";
import s from "./AutoRules.module.css";

export type AutoList = "allow" | "deny";

/** What is under way: buttons wait. Keys: `allow:<pattern>`, `deny:<pattern>`, `<list>:+`, `<list>:reset`, `<project>\n<ruleId>`. */
export type RulesBusy = ReadonlySet<string>;

export interface AutoRulesViewProps {
  /** Null while the daemon has not sent them (or sends none). */
  rules: PermissionRulesState | null;
  busy?: RulesBusy;
  /** The last failure of an add, by list. */
  addErrors?: Partial<Record<AutoList, ClientError>>;
  /** The last failure of a reset, by list (shown in its dialog). */
  resetErrors?: Partial<Record<AutoList, ClientError>>;
  /** The last failure of a remove (a list pattern or a project rule). */
  error?: ClientError | null;
  /** Folders as «~/dev/…». */
  tilde(path: string): string;
  onAdd(list: AutoList, pattern: string): Promise<boolean> | void;
  onRemove(list: AutoList, pattern: string): void;
  /** Puts a list back to its built-in patterns; offered only when the daemon sends them (protocol 19). */
  onReset?(list: AutoList): Promise<boolean> | void;
  onRemoveProjectRule(project: string, ruleId: string): void;
  /** «Подключения / По умолчанию»: where the default mode is set. */
  onOpenDefaults(): void;
  /** The tab shown first (the stand). */
  initialList?: AutoList;
}

const LISTS: readonly AutoList[] = ["allow", "deny"];

/** A pattern as the daemon stores it: words split by single spaces. */
const normalize = (text: string) => text.trim().replace(/\s+/g, " ");

export function AutoRulesView(p: AutoRulesViewProps) {
  const { t } = useTranslation();
  const rules = p.rules;
  const [list, setList] = useState<AutoList>(p.initialList ?? "allow");
  const onTabKey = (e: KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const next = list === "allow" ? "deny" : "allow";
    setList(next);
    document.getElementById(`auto-rules-tab-${next}`)?.focus();
  };
  return (
    <SettingsPage title={t("settings.sections.autoRules")} subtitle={t("settingsAutoRules.subtitle")}>
      <SettingsBlock>
        <SettingsRow label={t("settingsAutoRules.defaultMode")} hint={t("settingsAutoRules.defaultModeHint")}>
          <TextValue>{rules ? t(`settingsDefaults.modes.${rules.defaultMode}`) : "-"}</TextValue>
          <SettingsLink onClick={p.onOpenDefaults}>{t("settingsAutoRules.openDefaults")}</SettingsLink>
        </SettingsRow>
      </SettingsBlock>
      {rules ? (
        <>
          <div className={s.tabs} role="tablist" aria-label={t("settingsAutoRules.tabs")} onKeyDown={onTabKey} data-stroke="line" data-edge="bottom">
            {LISTS.map((x) => (
              <button
                key={x}
                id={`auto-rules-tab-${x}`}
                type="button"
                role="tab"
                aria-selected={x === list}
                aria-controls={`auto-rules-panel-${x}`}
                tabIndex={x === list ? 0 : -1}
                className={x === list ? `${s.tab} ${s.tabActive}` : s.tab}
                onClick={() => setList(x)}
              >
                <span>{t(`settingsAutoRules.${x}.title`)}</span>
                <span className={s.count}>{rules.auto[x].length}</span>
              </button>
            ))}
          </div>
          {/* Both stay mounted: a draft in one tab survives a look at the other. */}
          {LISTS.map((x) => (
            <PatternList key={x} list={x} hidden={x !== list} patterns={rules.auto[x]} defaults={rules.auto.defaults?.[x]} {...p} />
          ))}
          <ProjectRules projects={rules.projects} {...p} />
        </>
      ) : (
        <p className={s.empty}>{t("settingsAutoRules.noRules")}</p>
      )}
      {p.error && <SettingsError>{rulesErrorText(t, p.error)}</SettingsError>}
    </SettingsPage>
  );
}

function PatternList({
  list,
  hidden,
  patterns,
  defaults,
  busy,
  addErrors,
  resetErrors,
  onAdd,
  onRemove,
  onReset,
}: AutoRulesViewProps & { list: AutoList; hidden: boolean; patterns: readonly string[]; defaults?: readonly string[] }) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  /** Refused here, before the daemon: an empty line or a command already in the list. */
  const [local, setLocal] = useState<"empty" | "duplicate" | null>(null);
  const [confirming, setConfirming] = useState(false);
  const adding = busy?.has(`${list}:+`);
  const resetting = !!busy?.has(`${list}:reset`);
  const builtIn = new Set(defaults ?? []);
  const error = addErrors?.[list];
  const resetError = resetErrors?.[list];
  // A change the daemon holds but could not save (`config_write_failed`) can be sent again: it saves then.
  // So «Вернуть по умолчанию» is never disabled at the defaults: the list may be there only in memory.
  const unsaved = (e?: ClientError) => e?.code === "config_write_failed";
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (adding) return;
    const pattern = normalize(text);
    if (!pattern) return setLocal("empty");
    if (patterns.includes(pattern) && !unsaved(error)) return setLocal("duplicate");
    setLocal(null);
    // Only the submitted text goes: what was typed meanwhile stays.
    if ((await onAdd(list, pattern)) !== false) setText((cur) => (normalize(cur) === pattern ? "" : cur));
  };
  const reset = async () => {
    if (resetting || !onReset) return;
    if ((await onReset(list)) !== false) setConfirming(false);
  };
  const title = t(`settingsAutoRules.${list}.title`);
  return (
    <section id={`auto-rules-panel-${list}`} hidden={hidden} role="tabpanel" aria-labelledby={`auto-rules-tab-${list}`} className={s.panel}>
      <div className={s.panelHead}>
        <p className={s.note}>{t(`settingsAutoRules.${list}.note`)}</p>
        {defaults && onReset && (
          <SettingsLink quiet disabled={resetting} onClick={() => setConfirming(true)}>
            {t("settingsAutoRules.reset.action")}
          </SettingsLink>
        )}
      </div>
      <form className={s.add} onSubmit={(e) => void submit(e)}>
        <SettingsInput
          mono
          width={420}
          aria-label={t(`settingsAutoRules.${list}.add`)}
          placeholder={t(`settingsAutoRules.${list}.placeholder`)}
          value={text}
          invalid={!!error || !!local}
          onChange={(e) => {
            setText(e.target.value);
            setLocal(null);
          }}
        />
      </form>
      {local ? (
        <SettingsError>{t(`settingsAutoRules.errors.${local}`)}</SettingsError>
      ) : (
        error && <SettingsError>{rulesErrorText(t, error)}</SettingsError>
      )}
      {/* A reset that failed after its dialog was closed. */}
      {resetError && !confirming && <SettingsError>{rulesErrorText(t, resetError)}</SettingsError>}
      <ul className={s.chips} aria-label={title}>
        {patterns.length === 0 && <li className={s.emptyRow}>{t(`settingsAutoRules.${list}.empty`)}</li>}
        {patterns.map((pattern) => {
          const own = !builtIn.has(pattern);
          return (
            <li
              key={pattern}
              className={defaults && !own ? `${s.chip} ${s.builtIn}` : s.chip}
              data-builtin={defaults ? !own : undefined}
              title={defaults && !own ? `${pattern} · ${t("settingsAutoRules.builtIn")}` : pattern}
              data-stroke="line"
            >
              <span className={s.chipText}>{pattern}</span>
              <button
                type="button"
                className={s.chipRemove}
                disabled={busy?.has(`${list}:${pattern}`)}
                aria-label={t("settingsAutoRules.removeNamed", { name: pattern })}
                onClick={() => onRemove(list, pattern)}
              >
                <Icon icon={X} size={12} />
              </button>
            </li>
          );
        })}
      </ul>
      {defaults && patterns.some((x) => builtIn.has(x)) && <p className={s.legend}>{t("settingsAutoRules.builtInLegend")}</p>}
      {confirming && (
        <Dialog
          title={t("settingsAutoRules.reset.title", { list: title })}
          description={t("settingsAutoRules.reset.description")}
          onClose={() => setConfirming(false)}
          actions={
            <>
              <Button onClick={() => setConfirming(false)}>{t("settingsAutoRules.reset.cancel")}</Button>
              {/* Not `disabled` while busy: the focus stays in the dialog, so esc still closes it. */}
              <Button variant="primary" aria-disabled={resetting || undefined} onClick={() => void reset()}>
                {t("settingsAutoRules.reset.confirm")}
              </Button>
            </>
          }
        >
          {resetError && <SettingsError>{rulesErrorText(t, resetError)}</SettingsError>}
        </Dialog>
      )}
    </section>
  );
}

function ProjectRules({ projects, busy, tilde, onRemoveProjectRule }: AutoRulesViewProps & { projects: PermissionRulesState["projects"] }) {
  const { t } = useTranslation();
  const f = useFormat();
  const withRules = projects.filter((x) => x.rules.length > 0);
  // A chat's rule (POLISH-222) covers files anywhere on the disk: the chat has no worktree.
  const editText = (project: string) => t(project.startsWith("chat:") ? "settingsAutoRules.projects.editChat" : "settingsAutoRules.projects.edit");
  const ruleText = (r: ProjectRule, project: string) =>
    r.kind === "command" ? (
      <span className={s.pattern}>{r.prefix}</span>
    ) : r.kind === "edit" ? (
      <span className={s.text}>{editText(project)}</span>
    ) : r.kind === "mcpTool" ? (
      <span className={s.text}>{t(r.scope === "project" ? "settingsMcp.ruleProject" : "settingsMcp.rule", { server: r.server, tool: r.tool })}</span>
    ) : (
      <span className={s.text}>{t("settingsAutoRules.projects.tool", { tool: r.tool })}</span>
    );
  const name = (path: string) => lastPart(path);
  return (
    <SettingsBlock title={t("settingsAutoRules.projects.title")}>
      <p className={s.note}>{t("settingsAutoRules.projects.note")}</p>
      {withRules.length === 0 && <p className={s.emptyRow}>{t("settingsAutoRules.projects.empty")}</p>}
      {withRules.map((x) => (
        <section key={x.project} className={s.project} aria-label={name(x.project)}>
          <div className={s.projectHead}>
            <span className={s.projectName}>{name(x.project)}</span>
            <span className={s.projectPath}>{tilde(x.project)}</span>
          </div>
          <div className={s.rows} role="list" aria-label={name(x.project)}>
            {x.rules.map((r) => (
              <div key={r.id} className={s.row} role="listitem" data-stroke="line" data-edge="bottom">
                {ruleText(r, x.project)}
                <span className={s.date}>{t("settingsAutoRules.projects.added", { date: f.date(new Date(r.createdAt)) })}</span>
                <SettingsLink
                  quiet
                  disabled={busy?.has(`${x.project}\n${r.id}`)}
                  aria-label={t("settingsAutoRules.removeNamed", {
                    name:
                      r.kind === "command"
                        ? r.prefix
                        : r.kind === "tool"
                          ? r.tool
                          : r.kind === "mcpTool"
                            ? t("settingsMcp.rule", { server: r.server, tool: r.tool })
                            : editText(x.project),
                  })}
                  onClick={() => onRemoveProjectRule(x.project, r.id)}
                >
                  {t("settingsAutoRules.remove")}
                </SettingsLink>
              </div>
            ))}
          </div>
        </section>
      ))}
    </SettingsBlock>
  );
}
