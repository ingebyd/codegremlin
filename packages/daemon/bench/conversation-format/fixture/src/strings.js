/** "Hello World" -> "hello-world" */
export function slugify(text) {
  return text.trim().toLowerCase().replace(/ /g, "-");
}

// TODO: handle unicode letters
export function capitalize(word) {
  if (!word) return word;
  return word[0].toUpperCase() + word.slice(1);
}

export function truncate(text, max) {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
