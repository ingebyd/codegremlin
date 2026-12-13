// electron-builder afterPack (REL-127): checks the packed app before zip and dmg are made.
// - The app is Apple Silicon only: every Mach-O in it must have an arm64 slice and no x86_64 one. An Intel
//   component makes macOS warn that the app "needs to be updated" (macOS 28 drops Rosetta).
// - The compiled daemon (with a valid signature) and node-pty's spawn-helper must be in it and executable
//   (a helper without the bit fails every shell with "posix_spawnp failed"); the bit is set here in case a
//   copy dropped it.
// - The app's LICENSE, the third-party notices (THIRD_PARTY_NOTICES, REL-130) and Electron's
//   LICENSES.chromium.html must be in Contents/Resources and not be empty.
// - No Info.plist of the app or its helpers may say "Electron" or keep Electron's "This app needs ..."
//   usage texts (POLISH-226): macOS shows them in permission prompts. electron-builder renames the helpers
//   but leaves their CFBundleName at "Electron Helper ...", so it is set here to the helper's display name.
const { execFileSync } = require("node:child_process");
const { chmodSync, closeSync, existsSync, openSync, readdirSync, readSync, statSync } = require("node:fs");
const { join } = require("node:path");
const { appInfoPlists, checkAppInfoPlists } = require("./info-plist.cjs");

/** electron-builder's Arch enum: 3 is arm64. */
const ARM64 = 3;

/** Mach-O and universal (fat) magic numbers, as the first four bytes read big-endian. */
const MACHO = new Set([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xcafebabf]);

/** @param {string} file */
function isMachO(file) {
  const fd = openSync(file, "r");
  try {
    const head = Buffer.alloc(4);
    return readSync(fd, head, 0, 4, 0) === 4 && MACHO.has(head.readUInt32BE(0));
  } finally {
    closeSync(fd);
  }
}

/** @param {string} dir @param {string[]} out */
function machOFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) machOFiles(path, out);
    else if (entry.isFile() && isMachO(path)) out.push(path);
  }
  return out;
}

/** @param {{ arch: number, appOutDir: string, packager: { appInfo: { productFilename: string } } }} context */
exports.default = async function afterPack(context) {
  if (context.arch !== ARM64) throw new Error(`the app is built for arm64 only, not for architecture ${context.arch}`);
  const app = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const wrong = [];
  for (const file of machOFiles(app)) {
    const archs = execFileSync("/usr/bin/lipo", ["-archs", file], { encoding: "utf8" }).trim().split(/\s+/);
    if (!archs.includes("arm64") || archs.includes("x86_64")) wrong.push(`${file}: ${archs.join(" ")}`);
  }
  if (wrong.length) throw new Error(`Mach-O files that are not arm64 only:\n${wrong.join("\n")}`);

  const resources = join(app, "Contents", "Resources");
  const prebuild = join(resources, "app.asar.unpacked", "node_modules", "node-pty", "prebuilds", "darwin-arm64");
  const files = [join(resources, "daemon", "code-gremlin-daemon"), join(prebuild, "spawn-helper")];
  for (const file of files) {
    if (!existsSync(file)) throw new Error(`missing in the packed app: ${file}`);
    if ((statSync(file).mode & 0o111) !== 0o111) chmodSync(file, 0o755);
  }
  // The daemon is signed ad hoc by its build (packages/daemon/scripts/compile.ts); a broken signature
  // would get it rejected on a Mac that checks the downloaded app.
  execFileSync("/usr/bin/codesign", ["--verify", "--strict", files[0]], { stdio: "inherit" });
  if (!existsSync(join(prebuild, "pty.node"))) throw new Error(`missing in the packed app: ${join(prebuild, "pty.node")}`);
  for (const name of ["LICENSE", "THIRD_PARTY_NOTICES", "LICENSES.chromium.html"]) {
    const file = join(resources, name);
    if (!existsSync(file) || !statSync(file).isFile() || statSync(file).size === 0) throw new Error(`missing or empty in the packed app: ${file}`);
  }
  // Info.plist edits come before electron-builder signs the app (after-sign.cjs), which binds each bundle's Info.plist.
  for (const plist of appInfoPlists(app).slice(1)) {
    const name = execFileSync("/usr/bin/plutil", ["-extract", "CFBundleDisplayName", "raw", "-o", "-", plist], { encoding: "utf8" }).trim();
    execFileSync("/usr/bin/plutil", ["-replace", "CFBundleName", "-string", name, plist]);
  }
  checkAppInfoPlists(app);
};
