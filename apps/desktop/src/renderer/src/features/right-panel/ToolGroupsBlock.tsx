// The «Группы инструментов» block of «Среда» (TOOL-173): the tool groups turned on in the session, in their order,
// each with what it costs in the context (its tool schemas and rules), as the daemon measured it. The head carries
// the total. Presentational: connected.tsx picks the groups (`sessionToolGroups`) and hides the block without any.
import { useTranslation } from "react-i18next";
import { useFormat } from "@/i18n/format";
import type { SessionToolGroup } from "@/features/tool-groups/groups";
import { formatTokens } from "./ContextBlock";
import { PanelBlock } from "./RightPanel";
import s from "./ToolGroupsBlock.module.css";

export interface ToolGroupsBlockProps {
  groups: readonly SessionToolGroup[];
  collapsed?: boolean;
  onToggle?(): void;
}

export function ToolGroupsBlock({ groups, collapsed, onToggle }: ToolGroupsBlockProps) {
  const { t } = useTranslation();
  const f = useFormat();
  const measured = groups.some((g) => g.tokens !== undefined);
  const total = groups.reduce((sum, g) => sum + (g.tokens ?? 0), 0);
  return (
    <PanelBlock title={t("toolGroups.block.title")} collapsed={collapsed} onToggle={onToggle} meta={measured ? formatTokens(f, total) : undefined}>
      <ul className={s.list}>
        {groups.map((g) => (
          <li key={g.name} className={s.row} data-group={g.name}>
            <span className={s.name}>{t(`toolGroups.names.${g.name}`)}</span>
            {g.tokens !== undefined && <span className={s.tokens}>{formatTokens(f, g.tokens)}</span>}
          </li>
        ))}
      </ul>
    </PanelBlock>
  );
}
