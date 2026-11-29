// POLISH-117: a settings row's hint lives in the tooltip of the «i» after its field. These open it the way
// a user does (hover) and read it back, for tests that used to find the hint under the field.
import { fireEvent } from "@testing-library/react";

/** The row of a control (an input, a switch, a dropdown's button) in a settings form. */
export function rowOf(control: HTMLElement): HTMLElement {
  const row = control.closest<HTMLElement>("[data-settings-row]");
  if (!row) throw new Error("not in a settings row");
  return row;
}

/** The hint icon of a control's row, or null when the row has no hint. */
export function hintIconOf(control: HTMLElement): HTMLElement | null {
  return rowOf(control).querySelector<HTMLElement>("[data-hint]");
}

/** The hint of a control's row as its tooltip shows it on hover, or null when the row has none. */
export function hintOf(control: HTMLElement): string | null {
  const icon = hintIconOf(control);
  if (!icon) return null;
  fireEvent.mouseEnter(icon);
  const id = icon.getAttribute("aria-describedby");
  const text = id ? (document.getElementById(id)?.textContent ?? null) : null;
  fireEvent.mouseLeave(icon);
  return text;
}
