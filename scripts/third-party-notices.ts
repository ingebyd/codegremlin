#!/usr/bin/env bun
// Third-party notices of the packaged app (REL-130): `THIRD_PARTY_NOTICES` at the repository root lists
// every third-party package that ships in `Code Gremlin.app` with its name, version, license and the
// text of its license files. The list comes from what the builds really put into the app, not from
// package.json: dev dependencies, and dependencies the bundler dropped, are not in it.
//
//   bun scripts/third-party-notices.ts           write THIRD_PARTY_NOTICES (`pnpm notices` builds first)
//   bun scripts/third-party-notices.ts --check   stop with an error if the committed file is out of date
//   ... --daemon=win-x64                         with the daemon built for that target instead of arm64 (WIN-245)
//
// Sources, all made by a build:
//   - packages/daemon/dist/arm64/bundled-inputs.json (or the target of --daemon): the files `Bun.build` compiled into the daemon
//     (packages/daemon/scripts/compile.ts, from the bundler's metafile);
//   - apps/desktop/out/inputs/{main,preload,renderer}.json: the modules electron-vite bundled
//     (apps/desktop/electron.vite.config.ts, plugin bundledInputs);
//   - packages shipped as they are: Electron (its runtime is the app) and node-pty (electron-builder.yml);
//   - the Geist fonts in the renderer's assets and the Bun runtime inside the daemon executable (its
//     LICENSE.md of the same version is kept in scripts/licenses/bun-<version>-LICENSE.md).
// Each file is mapped to the nearest package.json with a name and a version; a file outside any package
// stops the script. The bundler's virtual modules (`\0rolldown/runtime.js`) belong to the bundler. A
// package's license files are those at its top and those in folders of the bundled files (code a package
// vendors, such as `qs` in the OpenAI SDK, with its license under `src/`). Code Gremlin's own packages are
// under the root LICENSE and are not listed; the vendored ones (pi-ai, pi-agent-core, fast-jev-compaction)
// keep their own licenses and are.

import { existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const OUT = join(ROOT, "THIRD_PARTY_NOTICES");
const DESKTOP = join(ROOT, "apps/desktop");
const DAEMON_TARGET = process.argv.find((a) => a.startsWith("--daemon="))?.slice("--daemon=".length) || "arm64";

/** Covered by the root LICENSE. */
const OWN = new Set(["@code-gremlin/daemon", "@code-gremlin/client", "@code-gremlin/desktop"]);

const LICENSE_FILE = /^(licen[cs]e|copying|notice)([.\-_].*)?$/i;

type Part = "daemon" | "app";
type Entry = {
  name: string;
  version: string;
  license: string;
  url?: string;
  parts: Set<Part>;
  texts: string[];
  note?: string;
  dir?: string;
  /** Bundled files, relative to `dir`. */
  files: Set<string>;
};

function fail(msg: string): never {
  console.error(`third-party-notices: ${msg}`);
  process.exit(1);
}

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

/** The list of bundled files a build wrote, or a stop that says which build to run. */
function inputs(file: string, build: string): string[] {
  if (!existsSync(file)) fail(`${relative(ROOT, file)} is missing: run ${build} first (or \`pnpm notices\`, which builds)`);
  const list = readJson<unknown>(file);
  if (!Array.isArray(list) || list.length === 0) fail(`${relative(ROOT, file)} lists no files`);
  return list as string[];
}

type Pkg = { name?: string; version?: string; license?: unknown; licenses?: unknown; repository?: unknown; homepage?: string };

const pkgCache = new Map<string, string | null>();

/** The folder of the package a file belongs to: the nearest package.json with a name and a version (or one of OWN). */
function packageDir(file: string): string | null {
  let dir = dirname(file);
  const seen: string[] = [];
  while (dir !== dirname(dir)) {
    const cached = pkgCache.get(dir);
    if (cached !== undefined) {
      for (const d of seen) pkgCache.set(d, cached);
      return cached;
    }
    seen.push(dir);
    const pj = join(dir, "package.json");
    if (existsSync(pj)) {
      const p = readJson<Pkg>(pj);
      // Code Gremlin's own packages have no version.
      if (p.name && (p.version || OWN.has(p.name))) {
        for (const d of seen) pkgCache.set(d, dir);
        return dir;
      }
    }
    dir = dirname(dir);
  }
  for (const d of seen) pkgCache.set(d, null);
  return null;
}

function licenseOf(p: Pkg): string {
  const one = (l: unknown): string | undefined =>
    typeof l === "string" ? l : l && typeof l === "object" && typeof (l as { type?: unknown }).type === "string" ? (l as { type: string }).type : undefined;
  const direct = one(p.license);
  if (direct) return direct;
  if (Array.isArray(p.licenses)) {
    const all = p.licenses.map(one).filter((x): x is string => !!x);
    if (all.length) return all.length === 1 ? all[0]! : `(${all.join(" OR ")})`;
  }
  return "UNKNOWN";
}

function urlOf(p: Pkg): string | undefined {
  const r = p.repository;
  let url = typeof r === "string" ? r : r && typeof r === "object" ? (r as { url?: string }).url : undefined;
  url ??= p.homepage;
  if (!url) return undefined;
  url = url.replace(/^git\+/, "").replace(/\.git$/, "").replace(/^git:\/\//, "https://").replace(/^ssh:\/\/git@/, "https://");
  if (/^[\w.-]+\/[\w.-]+$/.test(url)) url = `https://github.com/${url}`;
  if (url.startsWith("github:")) url = `https://github.com/${url.slice(7)}`;
  return url;
}

function text(file: string): string {
  return readFileSync(file, "utf8").replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();
}

const byKind = (a: string, b: string) => Number(/^notice/i.test(a)) - Number(/^notice/i.test(b)) || a.localeCompare(b);

/** The license and notice files at the top of a package folder, LICENSE first. */
function licenseTexts(dir: string): string[] {
  const files = readdirSync(dir)
    .filter((f) => LICENSE_FILE.test(f) && statSync(join(dir, f)).isFile())
    .sort(byKind);
  return files.map((f) => text(join(dir, f)));
}

/** License files below the top of a package folder (not in its node_modules), relative to it. */
function nestedLicenseFiles(dir: string, rel = "", out: string[] = []): string[] {
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const path = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory() && entry.name !== "node_modules") nestedLicenseFiles(dir, path, out);
    else if (rel && entry.isFile() && LICENSE_FILE.test(entry.name)) out.push(path);
  }
  return out;
}

/**
 * Nested license files that cover bundled code: those whose folder (without a leading `src/`, where
 * packages keep the sources of their built files) holds a bundled file. Each comes with its path.
 */
function vendoredTexts(e: Entry): string[] {
  if (!e.dir || e.files.size === 0) return [];
  const bundled = [...e.files];
  const texts: string[] = [];
  for (const lic of nestedLicenseFiles(e.dir).sort(byKind)) {
    const folder = dirname(lic).replace(/^src\//, "");
    if (bundled.some((f) => f.startsWith(`${folder}/`))) texts.push(`${e.name}/${lic}:\n\n${text(join(e.dir, lic))}`);
  }
  return texts;
}

const entries = new Map<string, Entry>();

function addPackage(dir: string, part: Part, note?: string): Entry | undefined {
  const p = readJson<Pkg>(join(dir, "package.json"));
  if (!p.name || !p.version || OWN.has(p.name)) return undefined;
  const key = `${p.name}@${p.version}`;
  const known = entries.get(key);
  if (known) {
    known.parts.add(part);
    return known;
  }
  const e: Entry = { name: p.name, version: p.version, license: licenseOf(p), url: urlOf(p), parts: new Set([part]), texts: licenseTexts(dir), note, dir, files: new Set() };
  entries.set(key, e);
  return e;
}

/** Virtual modules of the bundler, by id prefix, mapped to the package that provides them. */
const VIRTUAL: { prefix: string; pkg: () => string }[] = [
  {
    // Rolldown, the bundler of Vite 8, puts its runtime helpers into every bundle.
    prefix: "\0rolldown/",
    pkg: () => dirname(createRequire(join(realpathSync(join(DESKTOP, "node_modules/vite")), "package.json")).resolve("rolldown/package.json")),
  },
];

function addFiles(files: string[], part: Part) {
  for (const f of files) {
    if (f.startsWith("\0")) {
      const v = VIRTUAL.find((x) => f.startsWith(x.prefix));
      if (!v) fail(`a bundled virtual module of unknown origin: ${JSON.stringify(f)} (add it to VIRTUAL)`);
      addPackage(realpathSync(v.pkg()), part);
      continue;
    }
    if (!existsSync(f)) fail(`a bundled file no longer exists: ${f} (rebuild)`);
    const real = realpathSync(f);
    const dir = packageDir(real);
    if (!dir) fail(`a bundled file is outside any package: ${f}`);
    addPackage(dir, part)?.files.add(relative(dir, real).split(sep).join("/"));
  }
}

// ---------------------------------------------------------------- collect

addFiles(inputs(join(ROOT, "packages/daemon/dist", DAEMON_TARGET, "bundled-inputs.json"), `\`pnpm --filter @code-gremlin/daemon compile ${DAEMON_TARGET}\``), "daemon");
for (const name of ["main", "preload", "renderer"])
  addFiles(inputs(join(DESKTOP, "out/inputs", `${name}.json`), "`pnpm --filter @code-gremlin/desktop build`"), "app");

// Shipped as they are, not bundled.
const electronDir = realpathSync(join(DESKTOP, "node_modules/electron"));
addPackage(
  electronDir,
  "app",
  "Electron includes Chromium, Node.js and other components; their licenses are in LICENSES.chromium.html next to this file.",
);
const nodePty = realpathSync(join(DESKTOP, "node_modules/node-pty"));
addPackage(nodePty, "app");

// Only in the Windows app (WIN-249). The file is one for both systems, so they are in the macOS app's list too.
{
  const lic = (name: string) => text(join(ROOT, "scripts/licenses", name));
  const [console_] = readdirSync(join(nodePty, "third_party/conpty"));
  if (!console_?.startsWith("1.23.")) fail(`node-pty carries the Windows console host ${console_}: save the LICENSE and NOTICE.md of that version of microsoft/terminal in scripts/licenses`);
  const windowsOnly: Omit<Entry, "parts" | "files">[] = [
    {
      name: "winpty (in the Windows app, with node-pty)",
      version: text(join(nodePty, "deps/winpty/VERSION.txt")),
      license: "MIT",
      url: "https://github.com/rprichard/winpty",
      texts: [text(join(nodePty, "deps/winpty/LICENSE"))],
    },
    {
      name: "Windows console host: conpty.dll and OpenConsole.exe (in the Windows app, with node-pty)",
      version: console_,
      license: "MIT",
      url: "https://github.com/microsoft/terminal",
      texts: [lic("windows-terminal-1.23-LICENSE"), lic("windows-terminal-1.23-NOTICE")],
    },
    {
      // The version is that of the makensis apps/desktop/scripts/win-build.ts takes.
      name: "NSIS (the installer and the uninstaller of the Windows app)",
      version: "3.12",
      license: "Zlib (its LZMA module: CPL-1.0)",
      url: "https://github.com/NSIS-Dev/nsis/tree/v312",
      note: "The installer is compressed with the LZMA module of NSIS; the source code of the module is at the address above.",
      texts: [lic("nsis-3.12-LICENSE")],
    },
  ];
  for (const e of windowsOnly) entries.set(e.name, { ...e, parts: new Set(["app"]), files: new Set() });
}

// The Geist fonts are copied into the renderer's sources (with their license), not imported from a package.
const assets = join(DESKTOP, "out/renderer/assets");
if (existsSync(assets) && readdirSync(assets).some((f) => /^Geist.*\.woff2$/.test(f))) {
  entries.set("Geist fonts", {
    // Version and copyright as the name tables of the shipped .woff2 files give them.
    name: "Geist and Geist Mono fonts",
    version: "1.900",
    license: "OFL-1.1",
    url: "https://github.com/vercel/geist-font",
    parts: new Set(["app"]),
    note: "The font files: Copyright 2024 The Geist Project Authors (https://github.com/vercel/geist-font).",
    texts: [text(join(DESKTOP, "src/renderer/src/assets/fonts/LICENSE-Geist.txt"))],
    files: new Set(),
  });
}

// Drawing knowledge (DES-142): text taken from open-design into packages/daemon/src/drawing/kb and embedded in the
// daemon (craft rules, design systems, templates; list and changes in kb/SOURCES.md). Not a package, so listed here.
const DRAWING_KB = "packages/daemon/src/drawing/kb";
if (existsSync(join(ROOT, DRAWING_KB, "index.ts"))) {
  const lic = (name: string) => text(join(ROOT, "scripts/licenses", name));
  entries.set("open-design drawing knowledge", {
    name: "Open Design (drawing knowledge: craft rules, design systems, templates)",
    version: "74c02fa27b57cbcc7450308eede0fa6ef01b8803",
    license: "Apache-2.0",
    url: "https://github.com/nexu-io/open-design/tree/74c02fa27b57cbcc7450308eede0fa6ef01b8803",
    parts: new Set(["daemon"]),
    note:
      "Copyright 2026 Open Design contributors. Changed by Code Gremlin: craft rules and template guides rewritten and " +
      "trimmed; DESIGN.md files trimmed to a few sections; comments removed from tokens.css; data-od-* attributes " +
      `removed from the example pages; em dashes replaced by hyphens. Each changed file says so; sources in ${DRAWING_KB}/SOURCES.md.`,
    texts: [lic("open-design-74c02fa-LICENSE")],
    files: new Set(),
  });
  entries.set("refero_skill", {
    name: "refero_skill (via Open Design craft rules: color, typography, anti AI-slop)",
    version: "89174b88275f271584e65c6ee121252de818e5a8",
    license: "MIT",
    url: "https://github.com/referodesign/refero_skill",
    parts: new Set(["daemon"]),
    texts: [lic("refero_skill-LICENSE")],
    files: new Set(),
  });
  entries.set("awesome-design-md", {
    name: "awesome-design-md (via Open Design: the DESIGN.md format and brand design systems derived from it)",
    version: "fcc70284932276d085f01ef9f83edde90b1258cb",
    license: "MIT",
    url: "https://github.com/VoltAgent/awesome-design-md",
    parts: new Set(["daemon"]),
    texts: [lic("awesome-design-md-LICENSE")],
    files: new Set(),
  });
}
// The HTML linter of drawings (DES-143) is ported from open-design into the daemon's sources, not imported.
entries.set("open-design HTML linter", {
  name: "open-design (HTML linter, packages/daemon/src/html-lint.ts)",
  version: "74c02fa",
  license: "Apache-2.0",
  url: "https://github.com/nexu-io/open-design/blob/74c02fa27b57cbcc7450308eede0fa6ef01b8803/apps/daemon/src/lint-artifact.ts",
  parts: new Set(["daemon"]),
  note:
    "Copyright 2026 Open Design contributors. packages/daemon/src/html-lint.ts is ported from " +
    "apps/daemon/src/lint-artifact.ts of open-design at commit 74c02fa27b57cbcc7450308eede0fa6ef01b8803 and modified " +
    "by Code Gremlin (rules dropped and added, output for the model rewritten; the changes are listed at the top of the file).",
  texts: [text(join(ROOT, "scripts/licenses/open-design-74c02fa-LICENSE"))],
  files: new Set(),
});

// The comment bridge of the HTML preview (DES-146) is partly ported from open-design into the app's sources.
entries.set("open-design comment bridge", {
  name: "open-design (comment bridge of the HTML preview, apps/desktop/src/shared/commentBridge.ts)",
  version: "74c02fa",
  license: "Apache-2.0",
  url: "https://github.com/nexu-io/open-design/blob/74c02fa27b57cbcc7450308eede0fa6ef01b8803/apps/web/src/runtime/comment-bridge.ts",
  parts: new Set(["app"]),
  note:
    "Copyright 2026 Open Design contributors. apps/desktop/src/shared/commentBridge.ts is partly ported from " +
    "apps/web/src/runtime/comment-bridge.ts and the stroke geometry of apps/web/src/components/FileViewer.tsx of " +
    "open-design at commit 74c02fa27b57cbcc7450308eede0fa6ef01b8803 and modified by Code Gremlin (structural selectors " +
    "for any element, the stroke resolved in the frame, anchors followed by the frame, checked messages; the changes are " +
    "listed at the top of the file).",
  texts: [text(join(ROOT, "scripts/licenses/open-design-74c02fa-LICENSE"))],
  files: new Set(),
});

// Role texts and skills of PM and Designer (ROLE-189): text adapted from these sources into
// packages/daemon/src/prompts/roles/skills/{pm,designer}-*.md, embedded in the daemon. Each file's header comment names
// its sources and says it was changed. Not packages, so listed here.
{
  const lic = (name: string) => text(join(ROOT, "scripts/licenses", name));
  const SKILL_FILES = "packages/daemon/src/prompts/roles/skills";
  const changed = (files: string) =>
    `Changed by Code Gremlin: rewritten and shortened for small local models and the app's tools, in ${files} ` +
    `(under ${SKILL_FILES}); each file's header says what it is adapted from.`;
  const role189: [string, Entry][] = [
    ["spec-kit (PM skills, ROLE-189)", {
      name: "spec-kit (PM skills: clarify, write the spec)",
      version: "be0c8d65066b576ddf734ea7a58db0b45c0e0b0f",
      license: "MIT",
      url: "https://github.com/github/spec-kit/tree/be0c8d65066b576ddf734ea7a58db0b45c0e0b0f/templates",
      parts: new Set(["daemon"]),
      note: `Copyright GitHub, Inc. Adapted: templates/commands/clarify.md, templates/spec-template.md. ${changed("pm-clarify.md, pm-write-spec.md")}`,
      texts: [lic("spec-kit-LICENSE")],
      files: new Set(),
    }],
    ["agent-skills (PM and Designer skills, ROLE-189)", {
      name: "agent-skills (PM and Designer skills: interview, spec, task breakdown, accessibility)",
      version: "57d90c8b288b6d87787e6451f24af6e095ef4488",
      license: "MIT",
      url: "https://github.com/addyosmani/agent-skills",
      parts: new Set(["daemon"]),
      note:
        "Copyright (c) 2025 Addy Osmani. Adapted: skills/interview-me, skills/spec-driven-development, " +
        `skills/planning-and-task-breakdown, references/accessibility-checklist.md. ${changed("pm-*.md, designer-a11y-check.md")}`,
      texts: [lic("agent-skills-LICENSE")],
      files: new Set(),
    }],
    ["superpowers (PM skill, ROLE-189)", {
      name: "superpowers (PM skill: task breakdown)",
      version: "22f0b463e7a5e579904dd6211a520321035526f7",
      license: "MIT",
      url: "https://github.com/obra/superpowers",
      parts: new Set(["daemon"]),
      note: `Copyright (c) 2025 Jesse Vincent. Adapted: skills/writing-plans. ${changed("pm-task-breakdown.md")}`,
      texts: [lic("superpowers-LICENSE")],
      files: new Set(),
    }],
    ["anthropics/skills frontend-design (Designer skill, ROLE-189)", {
      name: "anthropics/skills frontend-design (Designer skill: design workflow)",
      version: "c82f95bc9d46711013adb11f692bcd915f559ce0",
      license: "Apache-2.0",
      url: "https://github.com/anthropics/skills/tree/c82f95bc9d46711013adb11f692bcd915f559ce0/skills/frontend-design",
      parts: new Set(["daemon"]),
      note: `By Anthropic. Adapted: skills/frontend-design/SKILL.md. ${changed("designer-design-workflow.md")}`,
      texts: [lic("anthropic-skills-frontend-design-LICENSE")],
      files: new Set(),
    }],
    ["open-design (Designer skills, ROLE-189)", {
      name: "Open Design (Designer skills: direction, self-check, accessibility, screen states)",
      version: "de4359c6ee6b4f36f9585b7d6c146e26ccb7f2bf",
      license: "Apache-2.0",
      url: "https://github.com/nexu-io/open-design/tree/de4359c6ee6b4f36f9585b7d6c146e26ccb7f2bf",
      parts: new Set(["daemon"]),
      note:
        "Copyright 2026 Open Design contributors. Adapted: plugins/_official/atoms/direction-picker, " +
        "plugins/_official/atoms/critique-theater, craft/accessibility-baseline.md, craft/state-coverage.md. " +
        changed("designer-design-workflow.md, designer-a11y-check.md"),
      texts: [lic("open-design-74c02fa-LICENSE")],
      files: new Set(),
    }],
    ["refero_skill (Designer skills, ROLE-189)", {
      name: "refero_skill (via Open Design: Designer skills)",
      version: "89174b88275f271584e65c6ee121252de818e5a8",
      license: "MIT",
      url: "https://github.com/referodesign/refero_skill",
      parts: new Set(["daemon"]),
      note: "Copyright (c) 2026 Refero. Open Design's craft rules are adapted from it; see the Open Design entry for the Designer skills.",
      texts: [lic("refero_skill-LICENSE")],
      files: new Set(),
    }],
    ["web-interface-guidelines (Designer skill, ROLE-189)", {
      name: "web-interface-guidelines (Designer skill: UI checklist)",
      version: "434b7f91364665f2f733b310ec54809bf8f37937",
      license: "MIT",
      url: "https://github.com/vercel-labs/web-interface-guidelines/blob/434b7f91364665f2f733b310ec54809bf8f37937/command.md",
      parts: new Set(["daemon"]),
      note: `Copyright (c) 2025 Vercel Labs. Adapted: command.md. ${changed("designer-ui-checklist.md")} React, hydration and performance rules dropped.`,
      texts: [lic("web-interface-guidelines-LICENSE")],
      files: new Set(),
    }],
  ];
  for (const [key, entry] of role189) entries.set(key, entry);
}

// Role texts and skills of Orchestrator and Reviewer (ROLE-188): text adapted from these sources into
// packages/daemon/src/prompts/roles/{orchestrator,reviewer}.md and skills/{orchestrator,reviewer}-*.md, embedded in the
// daemon. Each file's header comment names its sources and says it was changed. Not packages, so listed here.
{
  const lic = (name: string) => text(join(ROOT, "scripts/licenses", name));
  const ROLE_FILES = "packages/daemon/src/prompts/roles";
  const changed = (files: string) =>
    `Changed by Code Gremlin: rewritten and shortened for small local models and the app's tools, in ${files} ` +
    `(under ${ROLE_FILES}); each file's header says what it is adapted from.`;
  const role188: [string, Entry][] = [
    ["superpowers (role texts and skills, ROLE-188)", {
      name: "superpowers (Orchestrator and Reviewer role texts and skills)",
      version: "22f0b463e7a5e579904dd6211a520321035526f7",
      license: "MIT",
      url: "https://github.com/obra/superpowers",
      parts: new Set(["daemon"]),
      note: `Copyright (c) 2025 Jesse Vincent. Adapted: subagent-driven-development, handling-reports, verification-before-completion, requesting-code-review/code-reviewer.md. ${changed("orchestrator.md, reviewer.md, skills/orchestrator-*.md, skills/reviewer-report.md")}`,
      texts: [lic("superpowers-LICENSE")],
      files: new Set(),
    }],
    ["agent-skills (Orchestrator skill, ROLE-188)", {
      name: "agent-skills (Orchestrator role text and skill: planning and task breakdown)",
      version: "57d90c8b288b6d87787e6451f24af6e095ef4488",
      license: "MIT",
      url: "https://github.com/addyosmani/agent-skills",
      parts: new Set(["daemon"]),
      note: `Copyright (c) 2025 Addy Osmani. Adapted: skills/planning-and-task-breakdown. ${changed("orchestrator.md, skills/orchestrator-plan.md")}`,
      texts: [lic("agent-skills-LICENSE")],
      files: new Set(),
    }],
    ["OpenAI Codex (Reviewer, ROLE-188)", {
      name: "OpenAI Codex (Reviewer role text and skills: review rubric)",
      version: "4a7cc49a2350e06aed1fcda8125a043bc18ed36b",
      license: "Apache-2.0",
      url: "https://github.com/openai/codex/blob/4a7cc49a2350e06aed1fcda8125a043bc18ed36b/codex-rs/prompts/templates/review/rubric.md",
      parts: new Set(["daemon"]),
      note: `Copyright 2025 OpenAI. Adapted: codex-rs/prompts/templates/review/rubric.md. ${changed("reviewer.md, skills/reviewer-report.md, skills/reviewer-checklist.md")} The project's NOTICE file and license:`,
      texts: [lic("openai-codex-NOTICE"), lic("openai-codex-LICENSE")],
      files: new Set(),
    }],
    ["open-code-review (Reviewer, ROLE-188)", {
      name: "open-code-review (Reviewer skill: checklists by language)",
      version: "22cfc246eec3436e19716c3f2af8a3d7a4bbbf38",
      license: "Apache-2.0",
      url: "https://github.com/alibaba/open-code-review/tree/22cfc246eec3436e19716c3f2af8a3d7a4bbbf38/internal/config/rules/rule_docs",
      parts: new Set(["daemon"]),
      note: `Copyright 2026 alibaba/open-code-review Contributors. Adapted: internal/config/rules/rule_docs/default.md and ts_js_tsx_jsx.md. ${changed("skills/reviewer-checklist.md")} Style rules dropped.`,
      texts: [lic("open-code-review-LICENSE")],
      files: new Set(),
    }],
    ["claude-code-security-review (Reviewer, ROLE-188)", {
      name: "claude-code-security-review (Reviewer skill: security review)",
      version: "0c6a49f1fa56a1d472575da86a94dbc1edb78eda",
      license: "MIT",
      url: "https://github.com/anthropics/claude-code-security-review",
      parts: new Set(["daemon"]),
      note: `Copyright (c) 2025 Anthropic. Adapted: .claude/commands/security-review.md. ${changed("skills/reviewer-security.md")}`,
      texts: [lic("claude-code-security-review-LICENSE")],
      files: new Set(),
    }],
    ["security-audit-skill (Reviewer, ROLE-188)", {
      name: "security-audit-skill (Reviewer skills: security review, agents and local apps)",
      version: "c1c8a8c1471069fb0e188eeaff69b8e8db6564a8",
      license: "MIT",
      url: "https://github.com/cloudflare/security-audit-skill",
      parts: new Set(["daemon"]),
      note: `Copyright (c) 2025-2026 Cloudflare, Inc. Adapted: skills/security-audit/SKILL.md (core principles, severity, anti-patterns), AI-AND-LLM.md, DESKTOP-MOBILE-AND-LOCAL-IPC.md. ${changed("skills/reviewer-security.md, skills/reviewer-security-agents.md")}`,
      texts: [lic("security-audit-skill-LICENSE")],
      files: new Set(),
    }],
  ];
  for (const [key, entry] of role188) entries.set(key, entry);
}

// The daemon is a Bun executable: the Bun runtime is inside it. Its version is the one that built it, and
// its LICENSE.md (Bun's own license and those of the libraries it links) must be kept for that version.
const bunLicense = join(ROOT, "scripts/licenses", `bun-${Bun.version}-LICENSE.md`);
if (!existsSync(bunLicense))
  fail(
    `${relative(ROOT, bunLicense)} is missing: the daemon is built with Bun ${Bun.version}. Save ` +
      `https://raw.githubusercontent.com/oven-sh/bun/bun-v${Bun.version}/LICENSE.md there (and drop the old one).`,
  );
// JavaScriptCore (LGPL-2) is linked statically into the Bun runtime, so the daemon carries a note on where
// its source is and how to rebuild the daemon. The WebKit commit is WEBKIT_VERSION in
// cmake/tools/SetupWebKit.cmake of Bun's source at the tag bun-v<version>.
const WEBKIT_COMMIT: Record<string, string> = { "1.3.11": "00e825523d549a556d75985f486e4954af6ab8c7" };
const webkit = WEBKIT_COMMIT[Bun.version];
if (!webkit)
  fail(
    `no WebKit commit for Bun ${Bun.version}: add WEBKIT_VERSION from ` +
      `https://github.com/oven-sh/bun/blob/bun-v${Bun.version}/cmake/tools/SetupWebKit.cmake to WEBKIT_COMMIT.`,
  );
const lgplNote = [
  "JavaScriptCore (LGPL-2): the daemon executable is built with Bun, which statically links",
  "JavaScriptCore from WebKit, licensed under LGPL-2. Its source is Bun's fork of WebKit at the commit",
  `${webkit}:`,
  `https://github.com/oven-sh/WebKit/tree/${webkit}`,
  "The daemon is built from the source of Code Gremlin with `pnpm --filter @code-gremlin/daemon compile`;",
  "you can rebuild it with another build of Bun and replace the file in",
  "`Code Gremlin.app/Contents/Resources/daemon/` (macOS) or in `resources\\daemon\\` and, as `gremlin.exe`, in `bin\\` of the",
  "app's folder (Windows).",
];
entries.set("Bun", {
  name: "Bun runtime",
  version: Bun.version,
  license: "MIT (with components under their own licenses)",
  url: `https://github.com/oven-sh/bun/tree/bun-v${Bun.version}`,
  parts: new Set(["daemon"]),
  note: "The daemon executable is built with `bun build --compile` and contains the Bun runtime. Bun's LICENSE.md of this version:",
  texts: [text(bunLicense)],
  files: new Set(),
});

for (const e of entries.values()) e.texts.push(...vendoredTexts(e));
const list = [...entries.values()].sort((a, b) => a.name.localeCompare(b.name, "en") || a.version.localeCompare(b.version, "en"));
const missing = list.filter((e) => e.license === "UNKNOWN" || e.texts.length === 0);
if (missing.length)
  fail(`packages without a license or a license file:\n  ${missing.map((e) => `${e.name}@${e.version} (${e.license})`).join("\n  ")}`);

// ---------------------------------------------------------------- render

const RULE = "=".repeat(78);
const partsOf = (e: Entry) => [...e.parts].sort().join(", ");
const out: string[] = [
  "THIRD-PARTY SOFTWARE NOTICES",
  "",
  "Code Gremlin is released under the MIT License (see LICENSE next to this file). It includes the third-party",
  "software listed below, each under its own license. \"daemon\" means the software is compiled into",
  "the daemon executable, \"app\" that it is part of the desktop app.",
  "",
  "This file is generated by scripts/third-party-notices.ts from the builds; do not edit it by hand.",
  "",
  ...lgplNote,
  "",
  `${list.length} components:`,
  "",
  ...list.map((e) => `  ${e.name} ${e.version} - ${e.license} (${partsOf(e)})`),
];
for (const e of list) {
  out.push("", RULE, `${e.name} ${e.version}`, `License: ${e.license}`, `Part of: ${partsOf(e)}`);
  if (e.url) out.push(`Source: ${e.url}`);
  if (e.note) out.push("", e.note);
  for (const t of e.texts) out.push("", t);
}
const result = `${out.join("\n")}\n`;

if (process.argv.includes("--check")) {
  const committed = existsSync(OUT) ? readFileSync(OUT, "utf8") : "";
  if (committed !== result) {
    const summary = (s: string) => new Set(s.split("\n").filter((l) => /^  \S/.test(l)));
    const was = summary(committed);
    const now = summary(result);
    const added = [...now].filter((l) => !was.has(l));
    const removed = [...was].filter((l) => !now.has(l));
    fail(
      "THIRD_PARTY_NOTICES is out of date with the build: run `pnpm notices` and commit it." +
        (added.length ? `\n  new:\n  ${added.join("\n  ")}` : "") +
        (removed.length ? `\n  gone:\n  ${removed.join("\n  ")}` : "") +
        (!added.length && !removed.length ? "\n  (the list is the same, a license text changed)" : ""),
    );
  }
  console.log(`THIRD_PARTY_NOTICES is up to date (${list.length} components)`);
} else {
  writeFileSync(OUT, result);
  console.log(`wrote THIRD_PARTY_NOTICES (${list.length} components)`);
}
