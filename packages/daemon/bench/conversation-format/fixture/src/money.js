import { config } from "./config.js";

/** "12.50 EUR" for 1250 cents. */
export function formatPrice(cents, currency = config.currency) {
  return `${(cents / 100).toFixed(2)} ${currency}`;
}

export function parsePrice(text) {
  const match = /^(\d+)(?:\.(\d{1,2}))?/.exec(text.trim());
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? "0").padEnd(2, "0"));
}
