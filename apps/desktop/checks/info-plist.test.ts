// @vitest-environment node
// POLISH-226: macOS permission prompts must not name Electron or quote its default "This app needs ..."
// texts. The packed app is checked by scripts/after-pack.cjs (scripts/info-plist.cjs); this test checks
// that check, and that electron-builder.yml overrides every default text of the Electron in use.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

const require = createRequire(import.meta.url);
const { infoPlistProblems, appInfoPlists, checkAppInfoPlists } = require("../scripts/info-plist.cjs") as {
  infoPlistProblems: (plist: unknown) => string[];
  appInfoPlists: (app: string) => string[];
  checkAppInfoPlists: (app: string) => void;
};

const desktop = join(import.meta.dirname, "..");
const darwin = process.platform === "darwin";

/** electron-builder.yml, read with the YAML parser electron-builder itself uses. */
function builderConfig(): { mac: { extendInfo: Record<string, string> } } {
  const builder = createRequire(require.resolve("electron-builder"));
  const yaml = createRequire(builder.resolve("app-builder-lib"))("js-yaml") as { load: (text: string) => unknown };
  return yaml.load(readFileSync(join(desktop, "electron-builder.yml"), "utf8")) as { mac: { extendInfo: Record<string, string> } };
}

function readPlist(file: string): Record<string, unknown> {
  return JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }));
}

/** Keys electron-builder rewrites itself from productName and appId (app-builder-lib electronMac.js). */
const SET_BY_BUILDER = new Set(["CFBundleDisplayName", "CFBundleExecutable", "CFBundleIconFile", "CFBundleIdentifier", "CFBundleName"]);

describe("infoPlistProblems", () => {
  test("flags values with Electron or the default usage text, in nested values too, not keys", () => {
    expect(
      infoPlistProblems({
        CFBundleName: "Electron Helper",
        NSCameraUsageDescription: "This app needs access to the camera",
        ElectronAsarIntegrity: { "Resources/app.asar": { algorithm: "SHA256" } },
        List: ["ok", "made with electron"],
      }),
    ).toEqual(["CFBundleName: Electron Helper", "NSCameraUsageDescription: This app needs access to the camera", "List[1]: made with electron"]);
  });

  test("passes Code Gremlin values", () => {
    expect(infoPlistProblems({ CFBundleName: "Code Gremlin Helper", NSCameraUsageDescription: "Code Gremlin asks for the camera" })).toEqual([]);
  });
});

describe("electron-builder.yml extendInfo", () => {
  const extendInfo = builderConfig().mac.extendInfo;

  test("its own texts name Code Gremlin and pass the check", () => {
    expect(infoPlistProblems(extendInfo)).toEqual([]);
    for (const [key, text] of Object.entries(extendInfo)) {
      expect(key).toMatch(/UsageDescription$/);
      expect(text).toMatch(/^Code Gremlin /);
    }
  });

  test.skipIf(!darwin)("overrides every default text of the bundled Electron", () => {
    const electron = readPlist(join(desktop, "node_modules/electron/dist/Electron.app/Contents/Info.plist"));
    const defaults = infoPlistProblems(electron).map((p) => p.split(":")[0]!.split(".")[0]!);
    // Guard against a vacuous pass: this Electron does ship the default texts.
    expect(defaults).toContain("NSCameraUsageDescription");
    const packed = { ...electron, ...extendInfo };
    for (const key of SET_BY_BUILDER) delete packed[key];
    expect(infoPlistProblems(packed)).toEqual([]);
  });
});

describe.skipIf(!darwin)("checkAppInfoPlists", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function writePlist(file: string, value: Record<string, unknown>): void {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
    execFileSync("/usr/bin/plutil", ["-convert", "xml1", file]);
  }

  function fakeApp(helperName: string): string {
    dir = mkdtempSync(join(tmpdir(), "info-plist-"));
    const app = join(dir, "Code Gremlin.app");
    writePlist(join(app, "Contents/Info.plist"), { CFBundleName: "Code Gremlin", NSCameraUsageDescription: "Code Gremlin asks" });
    writePlist(join(app, "Contents/Frameworks/Code Gremlin Helper.app/Contents/Info.plist"), { CFBundleName: helperName });
    // A framework keeps Electron's identifier and is not an app macOS names in a prompt.
    writePlist(join(app, "Contents/Frameworks/Electron Framework.framework/Resources/Info.plist"), { CFBundleIdentifier: "com.github.Electron.framework" });
    return app;
  }

  test("lists the app's and its helper apps' Info.plist", () => {
    const app = fakeApp("Code Gremlin Helper");
    expect(appInfoPlists(app)).toEqual([join(app, "Contents/Info.plist"), join(app, "Contents/Frameworks/Code Gremlin Helper.app/Contents/Info.plist")]);
  });

  test("passes a clean app and fails on a helper still named Electron", () => {
    expect(() => checkAppInfoPlists(fakeApp("Code Gremlin Helper"))).not.toThrow();
    rmSync(dir, { recursive: true, force: true });
    expect(() => checkAppInfoPlists(fakeApp("Electron Helper"))).toThrow(/CFBundleName: Electron Helper/);
  });
});
