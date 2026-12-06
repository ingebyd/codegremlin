// Pictures of the composer (POLISH-176): ⌘V of an image, a drop onto the box, «+» and its file picker; the thumbnails
// over the text with «×» and, for a model that does not see images, a mark (POLISH-180); a click opens the viewer.
import { useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { EyeOff, X } from "lucide-react";
import { MAX_PROMPT_IMAGES, PROMPT_IMAGE_TYPES, supportsImages, type PromptImage } from "@code-gremlin/client";
import { useDaemonState } from "@code-gremlin/client/react";
import { Icon } from "@/ui";
import { ImageViewer } from "@/ui/ImageViewer";
import {
  addAttachments,
  attachmentsOf,
  holdPreparing,
  ImagePrepError,
  isImageType,
  prepareImage,
  preparingOf,
  removeAttachment,
  useAttachments,
  useAttachmentsStore,
  usePreparing,
  type Attachment,
  type DraftKey,
  type ImageError,
} from "./attachments";
import { useModelCatalog, type ModelRef } from "./catalog";
import s from "./Composer.module.css";

/** Why the last files did not all become pictures of the draft. */
export type AttachError = ImageError | "count" | "unsupported";

/**
 * Whether a model sees images, as the daemon judges it for `browser_screenshot`: its scan says `vision`. Null: not known
 * (its connection is offline or does not list it); the mark then stays off.
 */
export function useModelSeesImages(ref: ModelRef | null | undefined): boolean | null {
  const catalog = useModelCatalog();
  const found = catalog.find(ref);
  if (!found) return null;
  return found.model.capabilities?.vision === true;
}

/** Whether the daemon takes pictures with a message (protocol 42). */
export function useImagesSupported(): boolean {
  return useDaemonState((st) => supportsImages(st.protocol));
}

export interface ImageAttach {
  attachments: readonly Attachment[];
  error: AttachError | null;
  /** The pointer drags files over the box. */
  dragging: boolean;
  onPaste(e: ClipboardEvent<HTMLTextAreaElement>): void;
  dropHandlers: {
    onDragEnter(e: DragEvent<HTMLElement>): void;
    onDragOver(e: DragEvent<HTMLElement>): void;
    onDragLeave(e: DragEvent<HTMLElement>): void;
    onDrop(e: DragEvent<HTMLElement>): void;
  };
  /** Opens the file picker («+»). */
  pick(): void;
  /** The hidden file input of «+»: render it once. */
  input: ReactNode;
  remove(id: number): void;
  /** Shows why pictures did not come in (e.g. «count» when a queued message cannot come back into the draft). */
  report(error: AttachError): void;
  /** Pictures still being prepared: the draft waits for them before it is sent. */
  preparing: boolean;
}

const hasFiles = (e: DragEvent<HTMLElement>) => [...(e.dataTransfer?.types ?? [])].includes("Files");

/** The pictures of draft `key` and the handlers that add them. `enabled: false`: nothing is taken (an older daemon). */
export function useImageAttach(key: DraftKey, enabled: boolean): ImageAttach {
  const attachments = useAttachments(key);
  const preparing = usePreparing(key);
  const [error, setError] = useState<AttachError | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const depth = useRef(0);

  const take = async (files: readonly File[]) => {
    if (files.length === 0) return;
    if (!enabled) {
      setError("unsupported");
      return;
    }
    let failed: AttachError | null = files.some((f) => !isImageType(f.type)) ? "type" : null;
    const images = files.filter((x) => isImageType(x.type));
    // Only as many as the draft has places for, those being prepared counted: the rest are not even decoded.
    const room = Math.max(0, MAX_PROMPT_IMAGES - attachmentsOf(useAttachmentsStore.getState(), key).length - preparingOf(key));
    const taken = images.slice(0, room);
    const over = images.length > room;
    holdPreparing(key, taken.length);
    const ready: PromptImage[] = [];
    try {
      for (const f of taken) {
        try {
          ready.push(await prepareImage(f, f.name));
        } catch (err) {
          failed = err instanceof ImagePrepError ? err.code : "decode";
        }
      }
    } finally {
      holdPreparing(key, -taken.length);
    }
    const left = addAttachments(key, ready);
    setError(over || left > 0 ? "count" : failed);
  };

  return {
    attachments,
    // Pictures kept from before, with a daemon that does not take them: the draft cannot go until they are removed.
    error: !enabled && attachments.length > 0 ? "unsupported" : error,
    dragging,
    onPaste: (e) => {
      const files = [...(e.clipboardData?.files ?? [])];
      // Text with it (a copy from a page, a cell of a table): the text goes in as usual, only a bare picture is taken.
      const text = typeof e.clipboardData?.getData === "function" ? e.clipboardData.getData("text/plain") : "";
      if (files.length === 0 || text.trim() !== "") return;
      // Files alone: checked as a drop or «+» checks them (another type gets its line).
      e.preventDefault();
      void take(files.map((f) => (f.name || !isImageType(f.type) ? f : new File([f], "image.png", { type: f.type }))));
    },
    dropHandlers: {
      onDragEnter: (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        depth.current++;
        setDragging(true);
      },
      onDragOver: (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      },
      onDragLeave: (e) => {
        if (!hasFiles(e)) return;
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setDragging(false);
      },
      onDrop: (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        depth.current = 0;
        setDragging(false);
        void take([...e.dataTransfer.files]);
      },
    },
    pick: () => fileInput.current?.click(),
    input: (
      <input
        ref={fileInput}
        type="file"
        accept={PROMPT_IMAGE_TYPES.join(",")}
        multiple
        hidden
        data-testid="composer-image-input"
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = "";
          void take(files);
        }}
      />
    ),
    remove: (id) => {
      removeAttachment(key, id);
      setError(null);
    },
    report: setError,
    preparing,
  };
}

/** The thumbnails of the draft's pictures over the text, and the line of the last error. */
export function AttachmentStrip({ attach, noVision }: { attach: ImageAttach; noVision: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState<number | null>(null);
  if (attach.attachments.length === 0 && !attach.error) return null;
  const shown = attach.attachments.find((a) => a.id === open);
  return (
    <div className={s.images}>
      {attach.attachments.length > 0 && (
        <ul className={s.imageChips} aria-label={t("composer.attach")}>
          {attach.attachments.map((a) => (
            <AttachmentThumb key={a.id} attachment={a} noVision={noVision} onOpen={() => setOpen(a.id)} onRemove={() => attach.remove(a.id)} />
          ))}
        </ul>
      )}
      {shown && <ImageViewer src={dataUrl(shown)} name={shown.name} onClose={() => setOpen(null)} />}
      {attach.error && (
        <div className={s.imageError} role="alert">
          {attach.error === "count" ? t("images.errors.count", { max: MAX_PROMPT_IMAGES }) : t(`images.errors.${attach.error}`)}
        </div>
      )}
    </div>
  );
}

const dataUrl = (a: Attachment) => `data:${a.mimeType};base64,${a.data}`;

/**
 * One picture of the draft (POLISH-180, after Claude Code): the thumbnail alone, its name in the tooltip and the labels;
 * a click opens it in the viewer; «×» at its corner shows on hover or keyboard focus; a model without vision puts a
 * mark on it.
 */
function AttachmentThumb({ attachment: a, noVision, onOpen, onRemove }: { attachment: Attachment; noVision: boolean; onOpen(): void; onRemove(): void }) {
  const { t } = useTranslation();
  return (
    <li className={s.imageChip} data-testid="composer-image-chip" data-name={a.name}>
      <button
        type="button"
        className={s.imageOpen}
        aria-label={t("images.open", { name: a.name })}
        title={a.name}
        onClick={(e) => {
          // Focus comes back here when the viewer closes, a click on macOS does not always give it.
          e.currentTarget.focus();
          onOpen();
        }}
      >
        <img className={s.imageThumb} src={dataUrl(a)} alt={t("images.alt", { name: a.name })} />
      </button>
      {noVision && (
        <span className={s.imageNoVision} role="img" aria-label={t("images.noVision")} title={`${t("images.noVision")}. ${t("images.noVisionHint")}`} data-testid="composer-image-no-vision">
          <Icon icon={EyeOff} size={12} />
        </span>
      )}
      <button type="button" className={s.imageRemove} aria-label={t("images.remove", { name: a.name })} title={t("images.remove", { name: a.name })} onClick={onRemove}>
        <Icon icon={X} size={10} />
      </button>
    </li>
  );
}
