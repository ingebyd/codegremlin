// Signature and notarization of the packed app (POLISH-226), used by after-sign.cjs, checks/signature.test.ts
// and scripts/release.ts (through `node`).
//
// electron-builder signs the app with the "Developer ID Application" identity it finds in the keychain
// (CSC_NAME picks another one), with the hardened runtime and build/entitlements.mac*.plist. Before, the app
// was unsigned and its main executable kept Electron's linker signature, "Identifier=Electron": macOS named
// the app "Electron" in the permission prompts of commands the agent runs.
//
// Notarization runs only when GREMLIN_NOTARY_PROFILE names a notarytool keychain profile, which the user
// creates (`xcrun notarytool store-credentials <name>`); no password or key passes through here. The app
// is notarized in afterSign (after-sign.cjs), the dmg by scripts/release.ts once electron-builder made it.
const { execFileSync, spawnSync } = require("node:child_process");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

/** Environment variable with the name of the notarytool keychain profile. */
const NOTARY_PROFILE_ENV = "GREMLIN_NOTARY_PROFILE";

/**
 * `codesign -d --verbose=2` details of a bundle or binary. codesign writes them to stderr.
 * @param {string} path
 * @returns {string}
 */
function codesignDetails(path) {
  const r = spawnSync("/usr/bin/codesign", ["-d", "--verbose=2", path], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`cannot read the signature of ${path}: ${r.stderr.trim()}`);
  return r.stderr;
}

/**
 * The fields of codesign details that the checks use.
 * @param {string} details
 * @returns {{ identifier: string | null, authorities: string[], runtime: boolean, adhoc: boolean }}
 */
function parseCodesignDetails(details) {
  const identifier = /^Identifier=(.*)$/m.exec(details)?.[1] ?? null;
  const authorities = [...details.matchAll(/^Authority=(.*)$/gm)].map((m) => m[1]);
  const flags = /^CodeDirectory .*flags=\S+\(([^)]*)\)/m.exec(details)?.[1]?.split(",") ?? [];
  return { identifier, authorities, runtime: flags.includes("runtime"), adhoc: flags.includes("adhoc") };
}

/**
 * Keys set to true in an entitlements plist (XML); a key that is false or not a boolean is not enabled.
 * @param {string} xml
 * @returns {string[]}
 */
function enabledKeys(xml) {
  return [...xml.matchAll(/<key>([^<]+)<\/key>\s*<true\s*\/>/g)].map((m) => m[1]);
}

/**
 * Entitlements a signed binary has enabled (set to true).
 * @param {string} path
 * @returns {string[]}
 */
function enabledEntitlements(path) {
  const r = spawnSync("/usr/bin/codesign", ["-d", "--entitlements", "-", "--xml", path], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`cannot read the entitlements of ${path}: ${r.stderr.trim()}`);
  return enabledKeys(r.stdout);
}

/**
 * Whether the app's main executable carries a Developer ID signature. False for an unsigned build, whose
 * executable keeps Electron's linker signature: electron-builder found no identity in the keychain.
 * @param {string} app path to the .app
 * @returns {boolean}
 */
function hasDeveloperId(app) {
  return parseCodesignDetails(codesignDetails(app)).authorities.some((a) => a.startsWith("Developer ID Application:"));
}

/**
 * Throws unless the app is signed with a Developer ID as its bundle identifier, strictly valid as a whole,
 * and its main executable and daemon run with the hardened runtime and the JIT entitlement (the main
 * executable also with Apple Events).
 * @param {string} app path to the .app
 */
function checkSignedApp(app) {
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", app], { stdio: ["ignore", "ignore", "inherit"] });
  const bundleId = execFileSync("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", join(app, "Contents", "Info.plist")], { encoding: "utf8" }).trim();
  const main = parseCodesignDetails(codesignDetails(app));
  if (main.identifier !== bundleId) throw new Error(`${app} is signed as "${main.identifier}", expected its bundle identifier "${bundleId}"`);
  if (!main.authorities.some((a) => a.startsWith("Developer ID Application:"))) {
    throw new Error(`${app} is not signed with a Developer ID Application identity (authorities: ${main.authorities.join("; ") || "none"})`);
  }
  const daemon = join(app, "Contents", "Resources", "daemon", "code-gremlin-daemon");
  /** @type {[file: string, keys: string[]][]} */
  const expected = [
    [app, ["com.apple.security.cs.allow-jit", "com.apple.security.automation.apple-events"]],
    [daemon, ["com.apple.security.cs.allow-jit"]],
  ];
  for (const [file, keys] of expected) {
    const d = parseCodesignDetails(codesignDetails(file));
    if (d.adhoc || !d.runtime) throw new Error(`${file} is not signed with the hardened runtime (adhoc: ${d.adhoc})`);
    const got = enabledEntitlements(file);
    for (const key of keys) if (!got.includes(key)) throw new Error(`${file} does not have ${key} enabled`);
  }
}

/**
 * The status of a `notarytool submit --output-format json` result, or null.
 * @param {string} stdout
 * @returns {{ id: string | null, status: string | null }}
 */
function parseNotaryResult(stdout) {
  // One JSON document, on one line or pretty-printed; the last line as a fallback for text printed before it.
  const text = stdout.trim();
  for (const candidate of [text, text.split("\n").pop() ?? ""]) {
    try {
      const json = JSON.parse(candidate);
      if (json && typeof json === "object") return { id: typeof json.id === "string" ? json.id : null, status: typeof json.status === "string" ? json.status : null };
    } catch {
      // next candidate
    }
  }
  return { id: null, status: null };
}

/**
 * Sends a file (a zip of the app or a dmg) to Apple's notary service through the keychain profile and
 * waits for the verdict. Returns the submission id; throws unless it was accepted.
 * @param {string} file
 * @param {string} profile notarytool keychain profile
 * @returns {string}
 */
function submitForNotarization(file, profile) {
  console.log(`  • notarizing  file=${file} profile=${profile} (this waits for Apple, usually a few minutes)`);
  const r = spawnSync("/usr/bin/xcrun", ["notarytool", "submit", file, "--keychain-profile", profile, "--wait", "--output-format", "json"], { encoding: "utf8" });
  const { id, status } = parseNotaryResult(r.stdout ?? "");
  if (r.status !== 0 || status !== "Accepted") {
    const log = id ? ` See: xcrun notarytool log ${id} --keychain-profile ${profile}` : "";
    throw new Error(`notarization failed (status ${status ?? "unknown"}, exit ${r.status}): ${(r.stderr || r.stdout || "").trim()}.${log}`);
  }
  console.log(`  • notarization accepted  submission=${id}`);
  return id ?? "";
}

/** @param {string} path */
function staple(path) {
  execFileSync("/usr/bin/xcrun", ["stapler", "staple", path], { stdio: ["ignore", "inherit", "inherit"] });
  execFileSync("/usr/bin/xcrun", ["stapler", "validate", path], { stdio: ["ignore", "inherit", "inherit"] });
}

/**
 * Notarizes the app (as a zip, which notarytool requires for a bundle) and staples the ticket to it, so
 * the zip and dmg made after this carry it. Returns the submission id.
 * @param {string} app path to the .app
 * @param {string} profile notarytool keychain profile
 * @returns {string}
 */
function notarizeApp(app, profile) {
  const dir = mkdtempSync(join(tmpdir(), "code-gremlin-notarize-"));
  let id;
  try {
    const zip = join(dir, "app.zip");
    execFileSync("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", app, zip]);
    id = submitForNotarization(zip, profile);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  staple(app);
  return id;
}

/**
 * Notarizes a disk image (signed by electron-builder, dmg.sign) and staples the ticket to it, so
 * Gatekeeper accepts the image itself when it is opened. Returns the submission id.
 * @param {string} dmg
 * @param {string} profile notarytool keychain profile
 * @returns {string}
 */
function notarizeDmg(dmg, profile) {
  const id = submitForNotarization(dmg, profile);
  staple(dmg);
  return id;
}

/**
 * Gatekeeper's verdict on the app as a downloaded program would get it (`spctl -a -t exec`), or on a disk
 * image as Finder opens a downloaded one (`spctl -a -t open --context context:primary-signature`).
 * @param {string} path the .app or a .dmg
 * @returns {{ accepted: boolean, detail: string }}
 */
function gatekeeper(path) {
  const args = path.endsWith(".dmg") ? ["-t", "open", "--context", "context:primary-signature"] : ["-t", "exec"];
  const r = spawnSync("/usr/sbin/spctl", ["-a", ...args, "-vv", path], { encoding: "utf8" });
  return { accepted: r.status === 0, detail: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

module.exports = { NOTARY_PROFILE_ENV, codesignDetails, parseCodesignDetails, enabledKeys, enabledEntitlements, hasDeveloperId, checkSignedApp, parseNotaryResult, notarizeApp, notarizeDmg, gatekeeper };
