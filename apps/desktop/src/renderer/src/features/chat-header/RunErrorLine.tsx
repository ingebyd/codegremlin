// The line under the composer when «Остановить» or «Продолжить» failed (CHIP-025), styled like the
// `create` error of the new session (GUI-014).
import { useTranslation } from "react-i18next";
import cs from "@/features/composer/Composer.module.css";
import { runErrorKey, useRunErrors } from "./runErrors";

export function RunErrorLine({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const r = useRunErrors((x) => x.errors.get(sessionId));
  if (!r) return null;
  return (
    <div className={cs.error} role="alert">
      {t(runErrorKey(r), { code: r.error.code, path: r.error.params?.path ?? "" })}
    </div>
  );
}
