// Strings of REL-220: a subagent named in its permission card and in its report's source (CHIP-217 review findings).
// Spread into ru.ts and en.ts under a key of their own.

export const rel220Ru = {
  rel220: {
    /** Before the tool of a subagent's permission card: whose call it is. */
    permissionBy: "Субагент «{{name}}»",
    /** The source of a subagent's report in its parent: not a chip, no session to open. */
    subagentSource: "От субагента «{{title}}»",
  },
};

export const rel220En: typeof rel220Ru = {
  rel220: {
    permissionBy: "Subagent “{{name}}”",
    subagentSource: "From subagent “{{title}}”",
  },
};
