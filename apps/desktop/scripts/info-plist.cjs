// Checks of a packed app's Info.plist files (POLISH-226), used by after-pack.cjs and checks/info-plist.test.ts.
// macOS names the app and quotes its usage descriptions in permission prompts. Electron's own Info.plist
// says "Electron" and "This app needs access to ...": no such value may reach the packed app.
const { execFileSync } = require("node:child_process");
const { existsSync, readdirSync } = require("node:fs");
const { join } = require("node:path");

/** Text that must not appear in any value of a packed Info.plist. Keys (ElectronAsarIntegrity) are not checked. */
const FORBIDDEN = [/electron/i, /this app needs/i];

/**
 * Values of a parsed Info.plist that contain forbidden text, as `key.path: value`.
 * @param {unknown} plist
 * @returns {string[]}
 */
function infoPlistProblems(plist) {
  /** @type {string[]} */
  const problems = [];
  /** @param {unknown} value @param {string} path */
  const walk = (value, path) => {
    if (typeof value === "string") {
      if (FORBIDDEN.some((re) => re.test(value))) problems.push(`${path}: ${value}`);
    } else if (Array.isArray(value)) {
      value.forEach((v, i) => walk(v, `${path}[${i}]`));
    } else if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) walk(v, path ? `${path}.${k}` : k);
    }
  };
  walk(plist, "");
  return problems;
}

/**
 * Info.plist files of an app bundle that macOS may show in a prompt: the app's own and its helper apps'.
 * Frameworks (Electron Framework.framework keeps com.github.Electron.framework) are not apps and not checked.
 * @param {string} app path to the .app
 * @returns {string[]}
 */
function appInfoPlists(app) {
  const frameworks = join(app, "Contents", "Frameworks");
  const helpers = existsSync(frameworks)
    ? readdirSync(frameworks).filter((name) => name.endsWith(".app")).map((name) => join(frameworks, name, "Contents", "Info.plist"))
    : [];
  return [join(app, "Contents", "Info.plist"), ...helpers];
}

/**
 * Throws if an Info.plist of the app has a forbidden value.
 * @param {string} app path to the .app
 */
function checkAppInfoPlists(app) {
  const problems = [];
  for (const file of appInfoPlists(app)) {
    if (!existsSync(file)) throw new Error(`missing in the packed app: ${file}`);
    const plist = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }));
    for (const p of infoPlistProblems(plist)) problems.push(`${file}: ${p}`);
  }
  if (problems.length) throw new Error(`Info.plist values that name Electron or keep its default texts:\n${problems.join("\n")}`);
}

module.exports = { infoPlistProblems, appInfoPlists, checkAppInfoPlists };
