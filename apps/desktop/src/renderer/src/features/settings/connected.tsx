// The settings wired to the window (CONN-039): the menu in the sidebar, the section in the card,
// esc and «Назад к сессиям» back to the sessions.
import { useEffect } from "react";
import { supportsConnectors } from "@code-gremlin/client";
import { useDaemonState } from "@code-gremlin/client/react";
import { useLinkLost } from "@/features/connection/connected";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { useOpenSessionId } from "@/app/openSession";
import { ConnectedConnections } from "./connections/connected";
import { ConnectedDefaults } from "./defaults/connected";
import { ConnectedToolGroups } from "./toolGroups/connected";
import { ConnectedGeneralSection, NotificationsSection } from "./sections";
import { ConnectedAutoRules } from "./autoRules/connected";
import { ConnectedProfiles } from "./profiles/connected";
import { ConnectedMcp } from "./mcp/connected";
import { ConnectedCompaction } from "./compaction/connected";
import { ConnectedMemory } from "./memory/connected";
import { ConnectedWeb } from "./web/connected";
import { ConnectedImages } from "./images/connected";
import { ConnectedCli } from "./cli/connected";
import { ConnectedConnectors } from "./connectors/connected";
import { SettingsCard } from "./SettingsCard";
import { SettingsSidebar } from "./SettingsSidebar";
import { settingsActions, useSettingsStore } from "./settingsStore";

export function ConnectedSettingsSidebar() {
  const section = useSettingsStore((x) => x.section);
  const offline = useLinkLost();
  const status = useDaemonStatusStore((x) => x.status);
  const pid = status?.state === "ready" ? status.connection.pid : undefined;
  const version = window.agent?.appVersion;
  const connectors = useConnectorsSupported();
  return (
    <SettingsSidebar
      section={section}
      hidden={connectors ? undefined : HIDDEN_WITHOUT_CONNECTORS}
      onSelect={settingsActions.select}
      onBack={settingsActions.close}
      offline={offline}
      daemon={pid !== undefined && version ? { version, pid } : null}
    />
  );
}

/** Whether the daemon has connectors (protocol 15, LINK-105): an older one has no «Коннекторы». */
function useConnectorsSupported(): boolean {
  return useDaemonState((x) => supportsConnectors(x.protocol));
}
const HIDDEN_WITHOUT_CONNECTORS = ["connectors"] as const;

export function ConnectedSettings() {
  const picked = useSettingsStore((x) => x.section);
  // «Коннекторы» left open with a daemon that has none (an older one came back): «MCP» instead.
  const supported = useConnectorsSupported();
  const section = picked === "connectors" && !supported ? "mcp" : picked;
  const offline = useLinkLost();
  return (
    <SettingsCard offline={offline}>
      {section === "connections" ? (
        <ConnectedConnections
          defaults={
            <>
              <ConnectedDefaults />
              {/* TOOL-173: the tool groups a new session starts with, next to the other defaults of new sessions. */}
              <ConnectedToolGroups />
            </>
          }
        />
      ) : section === "general" ? (
        <ConnectedGeneralSection version={window.agent?.appVersion || undefined} />
      ) : section === "profiles" ? (
        <ConnectedProfiles />
      ) : section === "autoRules" ? (
        <ConnectedAutoRules />
      ) : section === "mcp" ? (
        <ConnectedMcp />
      ) : section === "connectors" ? (
        <ConnectedConnectors />
      ) : section === "compaction" ? (
        <ConnectedCompaction />
      ) : section === "memory" ? (
        <ConnectedMemory />
      ) : section === "web" ? (
        <ConnectedWeb />
      ) : section === "images" ? (
        <ConnectedImages />
      ) : section === "cli" ? (
        <ConnectedCli />
      ) : (
        <NotificationsSection />
      )}
    </SettingsCard>
  );
}

/**
 * Window behaviour of the settings: esc closes them (unless a menu, dialog or field took the key),
 * and opening a session from elsewhere (a notification) closes them too.
 */
export function useSettingsBehaviour() {
  const open = useSettingsStore((x) => x.open);
  const openId = useOpenSessionId();
  useEffect(() => {
    settingsActions.close();
  }, [openId]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      const el = e.target;
      if (el instanceof Element && el.closest("input, textarea, select")) return;
      // A dialog or menu open anywhere takes esc first, wherever the focus is.
      // (Not one in the sessions' view hidden under the settings.)
      if ([...document.querySelectorAll("[role='dialog'], [role='menu']")].some((x) => !x.closest("[inert]"))) return;
      e.preventDefault();
      settingsActions.close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
}
