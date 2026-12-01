// A sent preview comments message in the transcript (DES-146): compact, the file and the comments numbered, each
// anchor one muted line (its full text in the tooltip). Since DES-149 the text the user typed comes first, and one
// message may carry the comments of several files. The model reads the plain text (`composeMessage`).
import type { ReactNode } from "react";
import { MessageSquareText } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Icon } from "@/ui";
import { fileName } from "../path";
import type { ParsedComments } from "./model";
import s from "./PreviewComments.module.css";

/** `typed`: the typed text before the comments as the transcript draws a message's text (none without one). */
export function CommentsMessage({ parsed, typed }: { parsed: ParsedComments; typed?: ReactNode }) {
  const { t } = useTranslation();
  return (
    <div className={s.message} data-comments-message="">
      {typed && (
        <div className={s.messageTyped} data-comments-typed="">
          {typed}
        </div>
      )}
      <div className={s.messageFiles}>
        {parsed.files.map((file, f) => (
          <div key={f} className={s.messageBlock} data-comments-file={file.path}>
            <div className={s.messageHead}>
              <Icon icon={MessageSquareText} size={14} />
              <span>{t("htmlComments.messageHead", { count: file.items.length })}</span>
              <span className={s.messageFile} title={file.path}>
                {fileName(file.path)}
              </span>
            </div>
            <ol className={s.messageList}>
              {file.items.map((item, i) => (
                <li key={i}>
                  <span className={s.messageText}>{item.text}</span>
                  <span className={s.messageAnchor} title={item.anchor}>
                    {item.area !== null ? `${t("htmlComments.area", { count: item.area })}: ` : ""}
                    {item.anchor.split(" | ")[0]}
                  </span>
                </li>
              ))}
            </ol>
          </div>
        ))}
      </div>
    </div>
  );
}
