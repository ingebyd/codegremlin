// The user's PATH as text (WIN-249): one folder goes in or out, and every other character stays as it was: entries in
// quotes, with variables, empty ones, a `;` at the end.

/** The longest value of a variable Windows takes. */
export const MAX_VARIABLE = 32_767;

const clean = (entry: string) => entry.trim().replace(/^"(.*)"$/, "$1").replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();

export const pathHasFolder = (value: string, folder: string): boolean => value.split(";").some((e) => clean(e) === clean(folder));

/** `value` with `folder` at its end. Throws when the result would not be a PATH with that folder in it. */
export function addToPath(value: string, folder: string): string {
  if (pathHasFolder(value, folder)) return value;
  // `;` separates entries, `%` names a variable.
  if (/[;%"]/.test(folder)) throw new Error(`a folder with ; % or " in its name cannot be in PATH: ${folder}`);
  const added = value === "" ? folder : value.endsWith(";") ? `${value}${folder};` : `${value};${folder}`;
  if (added.length >= MAX_VARIABLE) throw new Error("PATH is too long for one more folder");
  return added;
}

export const removeFromPath = (value: string, folder: string): string =>
  pathHasFolder(value, folder)
    ? value
        .split(";")
        .filter((e) => clean(e) !== clean(folder))
        .join(";")
    : value;
