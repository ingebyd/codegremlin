// The memory in the transcript (MEM-130, no design): the quiet line «Запомнил: …» after a `memory_write` (a click
// opens «Память» of the settings), and the pieces a `chats_search` found or the chat a `chat_read` read, compact:
// the date and the chat's title per piece, a click opens that chat (a chat that is gone is not a link).
import type { ReactNode } from "react";
import { BookmarkCheck, MessagesSquare } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ChatHit, MemoryWrite } from "@code-gremlin/client";
import { useFormat } from "@/i18n/format";
import { Icon } from "@/ui";
import { useChipData, useSessionMeta } from "@/features/chips/context";
import { settingsActions } from "@/features/settings/settingsStore";
import s from "./MemoryParts.module.css";

/** «Запомнил: …»: what the agent wrote to its memory. */
export function MemoryNote({ memory }: { memory: MemoryWrite }) {
  const { t } = useTranslation();
  const text = t("memoryNote.saved", { text: memory.text });
  return (
    <div className={s.note} data-memory-note={memory.file}>
      <button type="button" className={s.noteButton} title={`${memory.file} · ${t("memoryNote.open")}`} aria-label={`${text}. ${t("memoryNote.open")}`} onClick={() => settingsActions.open("memory")}>
        <Icon icon={BookmarkCheck} size={14} />
        <span className={s.noteText}>{text}</span>
      </button>
    </div>
  );
}

/** The pieces of past chats a search found, or the chat a read took. */
export function ChatFinds({ query, hits, read }: { query?: string; hits?: readonly ChatHit[]; read?: { chatId: string; title: string } }) {
  const { t } = useTranslation();
  if (read) {
    return (
      <div className={s.finds} data-chat-finds="read">
        <div className={s.head}>
          <Icon icon={MessagesSquare} size={14} />
          <ChatLink chatId={read.chatId} title={read.title}>
            {t("chatFinds.read", { title: read.title || t("chatFinds.untitled") })}
          </ChatLink>
        </div>
      </div>
    );
  }
  const list = hits ?? [];
  return (
    <div className={s.finds} data-chat-finds="search">
      <div className={s.head}>
        <Icon icon={MessagesSquare} size={14} />
        <span>
          {list.length > 0 ? t("chatFinds.found", { count: list.length }) : t("chatFinds.nothing")}
          {query ? ` ${t("chatFinds.query", { query })}` : ""}
        </span>
      </div>
      {list.length > 0 && (
        <ul className={s.hits}>
          {list.map((h, i) => (
            // A long message may give two pieces: the place in this result (it never changes) tells them apart.
            <Hit key={`${i}-${h.chatId}-${h.message}`} hit={h} />
          ))}
        </ul>
      )}
    </div>
  );
}

function Hit({ hit }: { hit: ChatHit }) {
  const { t } = useTranslation();
  const f = useFormat();
  const title = hit.title || t("chatFinds.untitled");
  return (
    <li className={s.hit} data-chat-hit={hit.chatId}>
      <ChatLink chatId={hit.chatId} title={title}>
        <span className={s.hitDate}>{f.date(new Date(hit.at))}</span>
        <span className={s.hitTitle}>{title}</span>
        <span className={s.hitText}>{hit.text.replace(/\s+/g, " ").trim()}</span>
      </ChatLink>
    </li>
  );
}

/** A chat that is still there opens on a click; one that is gone is plain text with a note. */
function ChatLink({ chatId, title, children }: { chatId: string; title: string; children: ReactNode }) {
  const { t } = useTranslation();
  const { onOpen } = useChipData();
  const meta = useSessionMeta(chatId);
  if (!onOpen || !meta) {
    return (
      <span className={s.link} data-gone={meta ? undefined : ""} title={meta ? undefined : t("chatFinds.gone")}>
        {children}
      </span>
    );
  }
  return (
    <button type="button" className={s.link} title={t("chatFinds.open", { title })} onClick={() => onOpen(chatId)}>
      {children}
    </button>
  );
}
