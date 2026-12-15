// Tool call (DESIGN-SPEC 5.1): one row «› tool args … result» without a frame; a click opens the
// arguments the row does not show and the output. A failed call opens by itself, red cross, «error»
// lines red. A running call shows an accent ring and the time since it started. Images a tool saved in the session
// (`image_generate`, IMG-203: they carry a name) show as thumbnails under the row whether it is open or not.
import { useEffect, useLayoutEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, ChevronRight, Globe, Square, X } from "lucide-react";
import type { ToolResultImage } from "@code-gremlin/client";
import { useDaemonState } from "@code-gremlin/client/react";
import { useOpenSessionStore } from "@/app/openSession";
import { openInBrowserTab } from "@/features/browser/open";
import { browserAvailable } from "@/features/browser/store";
import { GitMissing, saysGitMissing } from "@/features/terminal/GitMissing";
import { useFormat } from "@/i18n/format";
import { Icon, IconButton } from "@/ui";
import { outputLines, type McpRef, type ToolCallView } from "./model";
import { ImageThumbs, type SessionPicture } from "./UserImages";
import { useImageMenu } from "./ImageCopy";
import s from "./Transcript.module.css";

export interface ToolCallRowProps {
  call: ToolCallView;
  /** `Date.now()` when the call started running, for «идёт · N s». */
  startedAt?: number;
  /** Result text after the status sign, instead of the one the row derives (the stand's design text). */
  summary?: string;
  /** `Date.now()` when this window saw an interrupted call end: «прерван на N s» with `startedAt`. */
  stoppedAt?: number;
  /** Open at first (the stand shows the output). */
  defaultExpanded?: boolean;
}

export function ToolCallRow({ call, startedAt, summary, stoppedAt, defaultExpanded }: ToolCallRowProps) {
  const { t } = useTranslation();
  const [toggled, setToggled] = useState<boolean | null>(defaultExpanded ? true : null);
  // A call that fails opens, whatever the user did with it while it ran; they can close it again.
  useEffect(() => {
    if (call.status === "error") setToggled(null);
  }, [call.status]);
  const [clipped, subjectRef] = useClipped(call.subject);
  // The row cuts its subject: the expanded part shows the whole argument (unless a detail has it).
  const details = clipped && !call.details.some((d) => d.name === call.subjectArg.name) ? [call.subjectArg, ...call.details] : call.details;
  const expanded = toggled ?? (call.status === "error" && !call.interrupted);
  const saved = savedImages(call.images);
  const canExpand = call.output !== undefined || details.length > 0 || (call.images?.length ?? 0) > saved.length;
  const result =
    summary ??
    (call.status === "error" && call.exitCode !== undefined
      ? t("transcript.tool.exitCode", { code: call.exitCode })
      : call.status === "done" && call.found !== undefined
        ? call.found === 0
          ? t("mcpCall.notFound")
          : t("mcpCall.found", { count: call.found })
        : call.status === "done" && call.images?.length
          ? t("toolResult.images", { count: call.images.length })
          : "");

  const head = (
    <button
      type="button"
      className={s.toolHead}
      aria-expanded={canExpand ? expanded : undefined}
      onClick={canExpand ? () => setToggled(!expanded) : undefined}
    >
      <span className={s.dim}>
        <Icon icon={expanded && canExpand ? ChevronDown : ChevronRight} size={14} />
      </span>
      <ToolName name={call.name} mcp={call.mcp} />
      <span ref={subjectRef} className={s.toolArgs}>
        {call.subject}
      </span>
      {call.interrupted ? (
        <>
          <span className={s.interrupted}>
            <Icon icon={Square} size={12} />
          </span>
          <span className={s.dim}>{summary ?? (startedAt !== undefined && stoppedAt !== undefined ? t("chips.interruptedFor", { seconds: Math.max(0, Math.round((stoppedAt - startedAt) / 1000)) }) : t("chips.interrupted"))}</span>
        </>
      ) : call.status === "running" ? (
        <>
          <Spinner />
          <span className={s.dim}>{summary ?? <Elapsed since={startedAt} />}</span>
        </>
      ) : (
        <>
          <span className={call.status === "done" ? s.ok : s.fail} aria-label={t(call.status === "done" ? "transcript.tool.done" : "transcript.tool.failed")}>
            <Icon icon={call.status === "done" ? Check : X} size={14} />
          </span>
          {result && <span className={s.dim}>{result}</span>}
          {call.truncated && <span className={s.cutBadge}>{t("toolResultCut.badge")}</span>}
        </>
      )}
    </button>
  );

  return (
    <div className={s.tool}>
      {call.devServerUrl && browserAvailable() ? (
        <div className={s.toolLine}>
          {head}
          <DevServerOpen id={call.devServerId ?? ""} url={call.devServerUrl} />
        </div>
      ) : (
        head
      )}
      {saved.length > 0 && <SavedImages images={saved} />}
      {expanded && canExpand && <ToolOutput call={call} details={details} />}
      {call.status === "error" && !call.mcp && saysGitMissing(call.name, call.output) && <GitMissing />}
    </div>
  );
}

/** Images a tool saved in the session's images folder (protocol 49): they have a name, read with `image.read`. */
export function savedImages(images: readonly ToolResultImage[] | undefined): SessionPicture[] {
  const out: SessionPicture[] = [];
  for (const img of images ?? []) if (img.name) out.push({ name: img.name, mimeType: img.mimeType, ...(img.data ? { data: img.data } : {}) });
  return out;
}

/**
 * The images an `image_generate` call saved (IMG-203): the user-image thumbnails and viewer. No «to canvas» action: the
 * canvas has no image node yet (user decision 2026-12-07).
 */
export function SavedImages({ images }: { images: readonly SessionPicture[] }) {
  return (
    <div className={s.savedImages} data-saved-images="">
      <ImageThumbs images={images} className={s.savedThumbs} />
    </div>
  );
}

/**
 * A `dev_server start` line's button (BRW-158): the server's address in the «Браузер» tab, while that server (its id and
 * address, in the session the transcript shows) still runs; a stopped one shows none, even when another server took
 * its port since.
 */
function DevServerOpen({ id, url }: { id: string; url: string }) {
  const { t } = useTranslation();
  const sessionId = useOpenSessionStore((st) => st.openSessionId);
  const running = useDaemonState((st) => {
    const list = sessionId && Object.hasOwn(st.devServers, sessionId) ? st.devServers[sessionId] : undefined;
    return Array.isArray(list) && list.some((d) => d.id === id && d.url === url && d.status === "running");
  });
  if (!running) return null;
  const label = t("devServerCall.open", { url });
  return <IconButton icon={Globe} size={22} label={label} title={label} data-dev-server-open="" onClick={() => openInBrowserTab(url)} />;
}

/** The tool's name; an MCP tool as its server (a tag) and its own name. */
export function ToolName({ name, mcp }: { name: string; mcp?: McpRef }) {
  const { t } = useTranslation();
  if (!mcp) return <span className={s.dim}>{name}</span>;
  return (
    <span className={s.mcpName} aria-label={t("mcpCall.label", { server: mcp.server, tool: mcp.tool })} title={name}>
      <span className={s.mcpServer} aria-hidden>
        {mcp.server}
      </span>
      <span className={s.dim} aria-hidden>
        {mcp.tool}
      </span>
    </span>
  );
}

export function ToolOutput({ call, details }: { call: ToolCallView; details: ToolCallView["details"] }) {
  return (
    <>
      {call.truncated && <CutNote cut={call.truncated} />}
      {details.map((d) => (
        <div key={d.name} className={s.output} data-stroke="line">
          <div className={s.outScroll}>
            <div className={s.outLabel}>{d.name}</div>
            {d.text.split("\n").map((line, i) => (
              <div key={i} className={`${s.outLine} ${s.outDetail}`}>
                {line}
              </div>
            ))}
          </div>
        </div>
      ))}
      {call.output !== undefined && (
        <div className={s.output} data-stroke="line">
          <div className={s.outScroll}>
            {outputLines(call.output, call.status === "error").map((line, i) => (
              <div key={i} className={line.error ? `${s.outLine} ${s.outError}` : s.outLine}>
                {line.text}
              </div>
            ))}
          </div>
        </div>
      )}
      {call.images && call.images.some((img) => !img.name) && <ResultImages images={call.images.filter((img) => !img.name)} tool={call.mcp?.tool ?? call.name} />}
    </>
  );
}

/**
 * What the model got of a result it got cut (COMPACT-063): the daemon's numbers, the words here. The output
 * below it is the whole result.
 */
export function CutNote({ cut }: { cut: NonNullable<ToolCallView["truncated"]> }) {
  const { t } = useTranslation();
  const { number } = useFormat();
  return (
    <div className={s.cutNote} role="note">
      {cut.removedChars > 0 && (
        <div>{t("toolResultCut.note", { window: number(cut.window), lines: number(cut.removedLines), chars: number(cut.removedChars), total: number(cut.totalChars) })}</div>
      )}
      {cut.removedImages > 0 && <div>{t("toolResultCut.noteImages", { count: cut.removedImages })}</div>}
    </div>
  );
}

/** A size in bytes as the language writes it: «740 КБ», «1,4 МБ». */
export function useBytes(): (bytes: number) => string {
  const { t } = useTranslation();
  const { number } = useFormat();
  return (bytes) => {
    if (bytes < 1024) return t("bytes.b", { value: number(bytes) });
    if (bytes < 1024 * 1024) return t("bytes.kb", { value: number(Math.round(bytes / 1024)) });
    return t("bytes.mb", { value: number(bytes / (1024 * 1024), { maximumFractionDigits: 1 }) });
  };
}

/**
 * Images of a tool result (MCP-055), in order: each the daemon sent is drawn from its base64 (raster types
 * only, checked by the daemon); one it held back is named with its type and size.
 */
export function ResultImages({ images, tool }: { images: readonly ToolResultImage[]; tool: string }) {
  const { t } = useTranslation();
  const bytes = useBytes();
  return (
    <div className={s.output} data-stroke="line">
      <div className={s.images}>
        {images.map((img, i) =>
          img.data ? (
            <ResultImage key={i} mimeType={img.mimeType} data={img.data} alt={t("toolResult.imageAlt", { n: i + 1, tool })} />
          ) : (
            <div key={i} className={`${s.outLine} ${s.outDetail} ${s.imageNote}`}>
              {t("toolResult.imageHidden", { type: img.mimeType || "?", size: bytes(img.bytes) })}
            </div>
          ),
        )}
      </div>
    </div>
  );
}

/** One image of a tool result drawn from its data, with «Скопировать картинку» on a right click (POLISH-212). */
function ResultImage({ mimeType, data, alt }: { mimeType: string; data: string; alt: string }) {
  const menu = useImageMenu({ name: "", mimeType, data });
  return (
    <>
      <img className={s.image} src={`data:${mimeType};base64,${data}`} alt={alt} onContextMenu={menu.onContextMenu} />
      {menu.layer}
    </>
  );
}

/** Whether the text of the element is cut by its width (ellipsis), checked on change and resize. */
export function useClipped(text: string): [boolean, (el: HTMLElement | null) => void] {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    if (!el) return;
    const check = () => setClipped(el.scrollWidth > el.clientWidth);
    check();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [el, text]);
  return [clipped, setEl];
}

/** «идёт · N s», ticking every second. */
export function Elapsed({ since }: { since: number | undefined }) {
  const { t } = useTranslation();
  const { number } = useFormat();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const seconds = since === undefined ? 0 : Math.max(0, Math.floor((now - since) / 1000));
  return <>{t("transcript.tool.running", { seconds: number(seconds) })}</>;
}

/**
 * Accent ring 12 with a 260° arc (design.pen: ellipse 12, start 90, sweep -260, stroke 2). The stroke
 * is centered on the 12px circle, so it reaches 1px past the box, like a design.pen stroke.
 */
export function Spinner() {
  const c = 2 * Math.PI * 6;
  return (
    <svg className={s.spinner} width={12} height={12} viewBox="0 0 12 12" overflow="visible" aria-hidden>
      <circle cx={6} cy={6} r={6} fill="none" stroke="currentColor" strokeWidth={2} strokeDasharray={`${(c * 260) / 360} ${c}`} transform="rotate(-90 6 6)" />
    </svg>
  );
}
