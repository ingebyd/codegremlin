// Turn error (DESIGN-SPEC 5.6, screen 14): a block with a red stroke at the end of the turn: title,
// the code in mono on the right, an explanation from i18n by code. The model server did not answer
// (`llm_unreachable`, 9.2, screen 15): the block is «llama.app не отвечает» with «Повторить» while it
// ends the transcript (GUI-015), «Сменить модель» (POLISH-085) and «Подключения» (CHAT-096). Any other
// turn error that ends the transcript gets «Повторить ход» (CHAT-096, 5.6). «Показать конфликт» is not
// here: no turn error tells an edit conflict.
import { createContext, useContext, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { ClientError } from "@code-gremlin/client";
import { connectionAddress, connectionName } from "@/features/composer/connection";
import { SCRIPT } from "./model";
import { Button } from "@/ui";
import s from "./Transcript.module.css";

export interface TurnErrorBlockProps {
  /** Title; «Ход прервался» by default. */
  title?: string;
  /** Mono note on the right (the error code). */
  meta: string;
  children: ReactNode;
  /** Buttons under the text. */
  actions?: ReactNode;
}

/** The block itself: the stand fills it with the design's text and buttons. */
export function TurnErrorBlock({ title, meta, children, actions }: TurnErrorBlockProps) {
  const { t } = useTranslation();
  return (
    <div className={s.turnError} data-stroke="" role="alert">
      <div className={s.turnHead}>
        <span className={s.turnDot} />
        <span className={s.turnTitle}>{title ?? t("transcript.turnError.title")}</span>
        <span className={s.turnMeta}>{meta}</span>
      </div>
      <div className={s.turnBody}>{children}</div>
      {actions && <div className={s.turnActions}>{actions}</div>}
    </div>
  );
}

/** Explanations by code; codes without one get the generic text. */
const KNOWN = ["llm_unreachable", "llm_error", "internal", "save_failed", "shutting_down", "context_overflow"] as const;
type Known = (typeof KNOWN)[number];
const isKnown = (code: string): code is Known => (KNOWN as readonly string[]).includes(code);

/**
 * What the turn error block can do (GUI-015, CHAT-096), given by the connected transcript: the buttons
 * show on the block with key `itemKey` only, the last turn's error.
 */
export interface TurnErrorActions {
  itemKey: string;
  /**
   * «Повторить» (model server block) or «Повторить ход» (any other): sends the last user message again;
   * absent while it cannot (a turn is under way).
   */
  onRetry?(): void;
  /**
   * «Сменить модель» (POLISH-085): opens the composer's model menu; absent (no button) when the daemon cannot
   * change the model of an open session (older than protocol 6) or the link is down.
   */
  onChangeModel?(): void;
  /** «Подключения» of the model server block (CHAT-096): opens that settings section. */
  onOpenConnections?(): void;
}

export const TurnErrorContext = createContext<TurnErrorActions | null>(null);

/** The actions of the block with key `itemKey`, or null when they are another block's. */
function useMine(itemKey: string | undefined): TurnErrorActions | null {
  const actions = useContext(TurnErrorContext);
  return actions && itemKey !== undefined && actions.itemKey === itemKey ? actions : null;
}

/** The explanation of a turn error by its code (the generic one for codes without their own). */
export function turnErrorText(t: TFunction, error: Pick<ClientError, "code" | "params">): string {
  if (error.code === "tool_loop") return toolLoopText(t, error.params) ?? t("transcript.turnError.body.other");
  if (error.code === "text_loop") return textLoopText(t, error.params);
  return isKnown(error.code) ? t(`transcript.turnError.body.${error.code}`, { ...error.params }) : t("transcript.turnError.body.other");
}

/**
 * A turn the daemon stopped for repeats (`tool_loop`, POLISH-068): which tool and how many times; a direct
 * MCP call by its server and its own name, `script` as a script; or how many replies in a row the length limit cut. `null` when the params do not say.
 */
function toolLoopText(t: TFunction, params: ClientError["params"]): string | null {
  const tool = params?.tool;
  const count = params?.count;
  // A reply may be cut before the call has its name.
  if (params?.reason === "length" && typeof count === "number") return t("toolLoop.cut", { count });
  if (typeof tool !== "string" || !tool || typeof count !== "number") return null;
  const { server, mcpTool } = params ?? {};
  if (typeof server === "string" && server && typeof mcpTool === "string" && mcpTool) return t("toolLoop.mcp", { count, server, mcpTool });
  if (tool === SCRIPT) return t("toolLoop.script", { count });
  return t("toolLoop.tool", { count, tool });
}

/** A reply the daemon stopped because its text repeated itself (`text_loop`, POLISH-088), with the start of it. */
function textLoopText(t: TFunction, params: ClientError["params"]): string {
  const sample = typeof params?.sample === "string" ? params.sample.trim() : "";
  return sample ? t("textLoop.sample", { sample }) : t("textLoop.plain");
}

export function TurnError({ error, itemKey }: { error: ClientError; itemKey?: string }) {
  const { t } = useTranslation();
  if (error.code === "llm_unreachable") return <ModelDownError error={error} itemKey={itemKey} />;
  return <PlainTurnError error={error} itemKey={itemKey} />;
}

function PlainTurnError({ error, itemKey }: { error: ClientError; itemKey?: string }) {
  const { t } = useTranslation();
  const mine = useMine(itemKey);
  return (
    <TurnErrorBlock
      meta={error.code}
      actions={
        mine && (
          <Button variant="inverse" size="sm" disabled={!mine.onRetry} onClick={mine.onRetry}>
            {t("chat096.retryTurn")}
          </Button>
        )
      }
    >
      {turnErrorText(t, error)}
    </TurnErrorBlock>
  );
}

/** System error name in the daemon's detail of a failed connection («connect ECONNREFUSED …»). */
const ERRNO = /\b(E[A-Z]{3,})\b/;

/**
 * The note on the right of the model server block: the system error and the server address
 * («ECONNREFUSED 127.0.0.1:9931», screen 15) when the daemon's detail names one, else the code.
 */
export function modelDownMeta(error: ClientError): string {
  const url = typeof error.params?.url === "string" ? error.params.url : null;
  const errno = error.detail?.match(ERRNO)?.[1];
  return errno && url ? `${errno} ${connectionAddress(url)}` : error.code;
}

function ModelDownError({ error, itemKey }: { error: ClientError; itemKey?: string }) {
  const { t } = useTranslation();
  const mine = useMine(itemKey);
  const url = typeof error.params?.url === "string" ? error.params.url : null;
  const connection = connectionName(url) || t("modelDown.server");
  return (
    <TurnErrorBlock
      title={t("modelDown.title", { connection })}
      meta={modelDownMeta(error)}
      actions={
        mine && (
          <>
            <Button variant="inverse" size="sm" disabled={!mine.onRetry} onClick={mine.onRetry}>
              {t("modelDown.retry")}
            </Button>
            {mine.onChangeModel && (
              <Button variant="secondary" size="sm" onClick={mine.onChangeModel}>
                {t("modelChange.button")}
              </Button>
            )}
            {mine.onOpenConnections && (
              <Button variant="secondary" size="sm" onClick={mine.onOpenConnections}>
                {t("chat096.connections")}
              </Button>
            )}
          </>
        )
      }
    >
      {t("transcript.turnError.body.llm_unreachable", { ...error.params })}
    </TurnErrorBlock>
  );
}

/** The session could not be opened: the same block, with the code and a text of its own. */
export function OpenError({ error }: { error: ClientError }) {
  const { t } = useTranslation();
  return <TurnErrorBlock meta={error.code}>{t("transcript.openError")}</TurnErrorBlock>;
}

export function Stopped() {
  const { t } = useTranslation();
  return <div className={s.stopped}>{t("transcript.stopped")}</div>;
}
