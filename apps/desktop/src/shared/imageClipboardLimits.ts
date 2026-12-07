// The bounds of «Скопировать картинку» (POLISH-212), shared by main (which enforces them) and the page (which checks
// them first, so a picture main would refuse is not decoded, encoded or sent over IPC).

/** The largest picture main takes, in decoded bytes (the daemon keeps pictures far smaller). */
export const MAX_CLIPBOARD_IMAGE_BYTES = 64 * 1024 * 1024;
/** The most pixels decoded (a 64-megapixel picture is about 256 MB of RGBA): a small file may hold a huge one. */
export const MAX_CLIPBOARD_IMAGE_PIXELS = 64 * 1024 * 1024;
