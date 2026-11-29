// Number and date formatting for the active language (SPEC 8.1). Components call these instead of
// toLocaleString or hand-made formats, so a language switch changes every value at once.
import { useTranslation } from "react-i18next";

export interface Formatters {
  number(value: number, options?: Intl.NumberFormatOptions): string;
  percent(fraction: number, maximumFractionDigits?: number): string;
  time(date: Date): string;
  date(date: Date): string;
  dateTime(date: Date): string;
}

export function formatters(lng: string): Formatters {
  return {
    number: (value, options) => new Intl.NumberFormat(lng, options).format(value),
    percent: (fraction, maximumFractionDigits = 1) =>
      new Intl.NumberFormat(lng, { style: "percent", maximumFractionDigits }).format(fraction),
    time: (date) => new Intl.DateTimeFormat(lng, { hour: "2-digit", minute: "2-digit" }).format(date),
    date: (date) => new Intl.DateTimeFormat(lng, { day: "numeric", month: "long", year: "numeric" }).format(date),
    dateTime: (date) => new Intl.DateTimeFormat(lng, { dateStyle: "medium", timeStyle: "short" }).format(date),
  };
}

export function useFormat(): Formatters {
  const { i18n } = useTranslation();
  return formatters(i18n.language);
}
