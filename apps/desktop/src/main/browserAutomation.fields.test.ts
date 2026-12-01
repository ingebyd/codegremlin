// BRW-156: the check of the fields the agent never types into (`SENSITIVE_FIELD_FN`, run in the page's isolated
// world by the automation), here on a jsdom page.
import { expect, test } from "vitest";
import { SENSITIVE_FIELD_FN } from "./browserAutomation";

test("the sensitive field check: type, autocomplete, names in any spelling, labels", () => {
  document.body.innerHTML = `<form>
    <input id="a" type="password"><input id="b" autocomplete="cc-number"><input id="c" name="pinCode">
    <input id="d" placeholder="Expiration date"><input id="e" name="card_number"><input id="f" aria-labelledby="lf"><span id="lf">CVV</span>
    <label>Пароль <input id="g"></label><label for="h">Security code</label><input id="h"><input id="i" name="exp-month">
    <input id="ok1" name="email"><input id="ok2" placeholder="Search"><input id="ok3" name="spinner"><input id="ok4" name="shipping">
  </form>`;
  const check = new window.Function(`return (${SENSITIVE_FIELD_FN})`)() as (this: unknown) => boolean;
  for (const id of ["a", "b", "c", "d", "e", "f", "g", "h", "i"]) expect([id, check.call(window.document.getElementById(id))]).toEqual([id, true]);
  for (const id of ["ok1", "ok2", "ok3", "ok4"]) expect([id, check.call(window.document.getElementById(id))]).toEqual([id, false]);
});
