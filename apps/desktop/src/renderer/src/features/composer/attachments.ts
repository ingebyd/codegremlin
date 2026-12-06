// Pictures of a composer draft (POLISH-176): pasted with ⌘V, dropped onto the box or picked with «+». Each draft has its
// own (the new session screen's and one per session), like its text (GUI-019): switching sessions keeps them, a restart
// brings them back (`ui-state.json`, with the drafts). A large picture is downscaled to `MAX_IMAGE_SIDE` on its long
// side before it is kept, so the draft holds what the daemon will get.
import { create } from "zustand";
import { MAX_PROMPT_IMAGE_BASE64, MAX_PROMPT_IMAGES, PROMPT_IMAGE_TYPES, type PromptImage } from "@code-gremlin/client";
import type { DraftImagePrefs, DraftPrefs } from "../../../../shared/api";

/** Longest side of a picture sent with a message, px. */
export const MAX_IMAGE_SIDE = 1280;

/** A picture in a draft: what `prompt` sends, with an id for the chip. */
export interface Attachment extends PromptImage {
  id: number;
}

interface AttachmentsState {
  /** The new session screen's pictures. */
  newSession: readonly Attachment[];
  /** Per session id; a session without pictures has no key. */
  sessions: Readonly<Record<string, readonly Attachment[]>>;
}

/** Which draft: a session id, or null for the new session screen. */
export type DraftKey = string | null;

const EMPTY: readonly Attachment[] = [];
let nextId = 1;

export const useAttachmentsStore = create<AttachmentsState>(() => ({ newSession: EMPTY, sessions: {} }));

/** The pictures of a draft (own keys only: a session id may be «constructor»). */
export function attachmentsOf(state: AttachmentsState, key: DraftKey): readonly Attachment[] {
  if (key === null) return state.newSession;
  return Object.hasOwn(state.sessions, key) ? state.sessions[key]! : EMPTY;
}

export function useAttachments(key: DraftKey): readonly Attachment[] {
  return useAttachmentsStore((s) => attachmentsOf(s, key));
}

/** Replaces the pictures of a draft. */
export function setAttachments(key: DraftKey, list: readonly PromptImage[]): void {
  const next = list.map((x) => ("id" in x && typeof x.id === "number" ? (x as Attachment) : { ...x, id: nextId++ }));
  useAttachmentsStore.setState((s) => {
    if (key === null) return { newSession: next.length > 0 ? next : EMPTY };
    if (next.length > 0) return { sessions: { ...s.sessions, [key]: next } };
    if (!Object.hasOwn(s.sessions, key)) return s;
    const { [key]: _gone, ...rest } = s.sessions;
    return { sessions: rest };
  });
}

/** Adds pictures to a draft, at most `MAX_PROMPT_IMAGES` in all; returns how many did not fit. */
export function addAttachments(key: DraftKey, images: readonly PromptImage[]): number {
  const cur = attachmentsOf(useAttachmentsStore.getState(), key);
  const room = Math.max(0, MAX_PROMPT_IMAGES - cur.length);
  setAttachments(key, [...cur, ...images.slice(0, room)]);
  return Math.max(0, images.length - room);
}

export function removeAttachment(key: DraftKey, id: number): void {
  setAttachments(
    key,
    attachmentsOf(useAttachmentsStore.getState(), key).filter((x) => x.id !== id),
  );
}

// ---- pictures being prepared ----

/** Pictures of each draft still decoded or downscaled: they hold places in the draft and keep it from being sent. */
export const usePreparingStore = create<{ counts: Readonly<Record<string, number>> }>(() => ({ counts: {} }));

const preparingKey = (key: DraftKey) => (key === null ? "\u0000new" : `s:${key}`);

/** How many pictures of draft `key` are being prepared. */
export function preparingOf(key: DraftKey): number {
  return usePreparingStore.getState().counts[preparingKey(key)] ?? 0;
}

/** Whether pictures of draft `key` are being prepared: send waits until they are in. */
export function usePreparing(key: DraftKey): boolean {
  return usePreparingStore((s) => (s.counts[preparingKey(key)] ?? 0) > 0);
}

/** Holds `n` places of draft `key` while their pictures are prepared (negative: gives them back). */
export function holdPreparing(key: DraftKey, n: number): void {
  usePreparingStore.setState((s) => {
    const k = preparingKey(key);
    const next = Math.max(0, (s.counts[k] ?? 0) + n);
    const { [k]: _old, ...rest } = s.counts;
    return { counts: next > 0 ? { ...rest, [k]: next } : rest };
  });
}

/** What a message sends of a draft's pictures (no ids). */
export function promptImages(list: readonly Attachment[]): PromptImage[] {
  return list.map(({ name, mimeType, data }) => ({ name, mimeType, data }));
}

/** Drops the pictures of sessions that no longer exist. */
export function pruneSessionAttachments(exists: (sessionId: string) => boolean): void {
  useAttachmentsStore.setState((s) => {
    const gone = Object.keys(s.sessions).filter((id) => !exists(id));
    if (gone.length === 0) return s;
    const sessions = { ...s.sessions };
    for (const id of gone) delete sessions[id];
    return { sessions };
  });
}

/** Puts remembered pictures into the store (at launch, with the drafts). */
export function loadDraftImages(prefs: DraftPrefs["images"] | undefined): void {
  const sessions: Record<string, Attachment[]> = {};
  for (const [id, list] of Object.entries(prefs?.sessions ?? {})) if (list.length > 0) sessions[id] = list.map((x) => ({ ...x, id: nextId++ }));
  const newSession = (prefs?.newSession ?? []).map((x) => ({ ...x, id: nextId++ }));
  useAttachmentsStore.setState({ newSession: newSession.length > 0 ? newSession : EMPTY, sessions });
}

/** The pictures to remember with the drafts; none: undefined. */
export function draftImagesSnapshot(): DraftPrefs["images"] | undefined {
  const s = useAttachmentsStore.getState();
  const strip = (list: readonly Attachment[]): DraftImagePrefs[] => promptImages(list);
  const sessions = Object.fromEntries(Object.entries(s.sessions).map(([id, list]) => [id, strip(list)]));
  const out: NonNullable<DraftPrefs["images"]> = {};
  if (s.newSession.length > 0) out.newSession = strip(s.newSession);
  if (Object.keys(sessions).length > 0) out.sessions = sessions;
  return out.newSession || out.sessions ? out : undefined;
}

// ---- reading a picture ----

/** Why a file did not become a picture of the draft. */
export type ImageError = "type" | "decode" | "size";

export class ImagePrepError extends Error {
  constructor(readonly code: ImageError) {
    super(code);
  }
}

/** Whether a file type is a picture a message takes. */
export function isImageType(type: string): boolean {
  return PROMPT_IMAGE_TYPES.includes(type.toLowerCase());
}

/** The size a picture of `width` x `height` is drawn at: its long side at most `max`, never larger than it is. */
export function fitSize(width: number, height: number, max = MAX_IMAGE_SIDE): { width: number; height: number } {
  const long = Math.max(width, height);
  if (long <= max || long <= 0) return { width, height };
  const k = max / long;
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) };
}

function base64Of(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result ?? "");
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.readAsDataURL(blob);
  });
}

/** A canvas of the picture drawn at `size`, as a blob of `type`. */
async function redraw(bitmap: ImageBitmap, size: { width: number; height: number }, type: string, quality?: number): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new ImagePrepError("decode");
  ctx.drawImage(bitmap, 0, 0, size.width, size.height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
  if (!blob) throw new ImagePrepError("decode");
  return blob;
}

/**
 * A file as a picture of a message: PNG, JPEG, GIF or WebP; a larger one is downscaled to `MAX_IMAGE_SIDE` on its long
 * side (a GIF then becomes a PNG, its animation lost); one whose data is still over `MAX_PROMPT_IMAGE_BASE64` is
 * encoded as JPEG. Where the window cannot decode pictures (`createImageBitmap` missing) the file goes as it is.
 */
export async function prepareImage(file: Blob, name: string): Promise<PromptImage> {
  const type = file.type.toLowerCase();
  if (!isImageType(type)) throw new ImagePrepError("type");
  let blob: Blob = file;
  let mimeType = type;
  if (typeof createImageBitmap === "function") {
    let bitmap: ImageBitmap;
    try {
      bitmap = await createImageBitmap(file);
    } catch {
      throw new ImagePrepError("decode");
    }
    try {
      const size = fitSize(bitmap.width, bitmap.height);
      if (size.width !== bitmap.width || size.height !== bitmap.height) {
        mimeType = type === "image/gif" ? "image/png" : type;
        blob = await redraw(bitmap, size, mimeType, mimeType === "image/png" ? undefined : 0.9);
      }
      if (Math.ceil(blob.size / 3) * 4 > MAX_PROMPT_IMAGE_BASE64) {
        mimeType = "image/jpeg";
        blob = await redraw(bitmap, size, mimeType, 0.85);
      }
    } finally {
      bitmap.close();
    }
  }
  const data = await base64Of(blob);
  if (!data || data.length > MAX_PROMPT_IMAGE_BASE64) throw new ImagePrepError("size");
  return { name: name || "image.png", mimeType, data };
}
