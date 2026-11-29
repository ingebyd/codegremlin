const lines = [];

export const logger = {
  info(msg) {
    lines.push(`INFO ${msg}`);
  },
  warn(msg) {
    lines.push(`WARN ${msg}`);
  },
  history() {
    return lines.slice();
  },
};
