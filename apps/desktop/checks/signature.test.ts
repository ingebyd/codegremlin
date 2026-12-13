// @vitest-environment node
// POLISH-226: the app is signed with the Developer ID from the keychain, hardened runtime with JIT (and
// Apple Events for the main executable),
// and notarized by after-sign.cjs through a notarytool keychain profile. This checks the config and the
// helpers of scripts/signature.cjs without a certificate or a network call.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

const require = createRequire(import.meta.url);
const signature = require("../scripts/signature.cjs") as {
  NOTARY_PROFILE_ENV: string;
  parseCodesignDetails: (details: string) => { identifier: string | null; authorities: string[]; runtime: boolean; adhoc: boolean };
  parseNotaryResult: (stdout: string) => { id: string | null; status: string | null };
  enabledKeys: (xml: string) => string[];
  hasDeveloperId: (app: string) => boolean;
  checkSignedApp: (app: string) => void;
};

const desktop = join(import.meta.dirname, "..");

type MacConfig = Record<string, unknown> & { identity?: unknown; entitlements?: string; entitlementsInherit?: string };

/** electron-builder.yml, read with the YAML parser electron-builder itself uses. */
function builderConfig(): Record<string, unknown> & { mac: MacConfig } {
  const builder = createRequire(require.resolve("electron-builder"));
  const yaml = createRequire(builder.resolve("app-builder-lib"))("js-yaml") as { load: (text: string) => unknown };
  return yaml.load(readFileSync(join(desktop, "electron-builder.yml"), "utf8")) as Record<string, unknown> & { mac: MacConfig };
}

describe("electron-builder.yml signing", () => {
  const config = builderConfig();

  test("signs with the keychain's identity: none named, none switched off", () => {
    expect("identity" in config.mac).toBe(false);
    expect(config.mac.hardenedRuntime).toBe(true);
    expect(config.mac.notarize).toBe(false);
    expect(config.afterSign).toBe("scripts/after-sign.cjs");
    // The dmg is signed too; release.ts notarizes and staples it.
    expect((config.dmg as { sign?: unknown }).sign).toBe(true);
  });

  const keys = (file: string) => [...readFileSync(join(desktop, file), "utf8").matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]);

  test("gives the main executable JIT and Apple Events, nothing more", () => {
    expect(config.mac.entitlements).toBe("build/entitlements.mac.plist");
    expect(keys("build/entitlements.mac.plist")).toEqual(["com.apple.security.cs.allow-jit", "com.apple.security.automation.apple-events"]);
  });

  test("gives every other binary, the daemon included, JIT only", () => {
    expect(config.mac.entitlementsInherit).toBe("build/entitlements.mac.inherit.plist");
    expect(keys("build/entitlements.mac.inherit.plist")).toEqual(["com.apple.security.cs.allow-jit"]);
  });
});

describe("parseCodesignDetails", () => {
  test("reads a Developer ID signature with the hardened runtime", () => {
    const details = [
      "Executable=/x/Code Gremlin.app/Contents/MacOS/Code Gremlin",
      "Identifier=dev.codegremlin.app",
      "Format=app bundle with Mach-O thin (arm64)",
      "CodeDirectory v=20500 size=300 flags=0x10000(runtime) hashes=3+7 location=embedded",
      "Authority=Developer ID Application: Someone (TEAM123456)",
      "Authority=Developer ID Certification Authority",
      "Authority=Apple Root CA",
    ].join("\n");
    expect(signature.parseCodesignDetails(details)).toEqual({
      identifier: "dev.codegremlin.app",
      authorities: ["Developer ID Application: Someone (TEAM123456)", "Developer ID Certification Authority", "Apple Root CA"],
      runtime: true,
      adhoc: false,
    });
  });

  test("reads Electron's linker signature", () => {
    const details = "Identifier=Electron\nCodeDirectory v=20400 size=392 flags=0x20002(adhoc,linker-signed) hashes=9+0 location=embedded\nSignature=adhoc\n";
    expect(signature.parseCodesignDetails(details)).toEqual({ identifier: "Electron", authorities: [], runtime: false, adhoc: true });
  });
});

describe("enabledKeys", () => {
  test("takes keys set to true only", () => {
    const xml = '<plist><dict><key>com.apple.security.cs.allow-jit</key><false/>\n<key>com.apple.security.automation.apple-events</key>\n  <true/><key>x</key><string>true</string></dict></plist>';
    expect(signature.enabledKeys(xml)).toEqual(["com.apple.security.automation.apple-events"]);
  });
});

describe("parseNotaryResult", () => {
  test("takes the id and status of notarytool's JSON", () => {
    expect(signature.parseNotaryResult('{"id":"abc-1","status":"Accepted","message":"Processing complete"}\n')).toEqual({ id: "abc-1", status: "Accepted" });
    expect(signature.parseNotaryResult('{"id":"abc-2","status":"Invalid"}')).toEqual({ id: "abc-2", status: "Invalid" });
    expect(signature.parseNotaryResult('{\n  "id": "abc-3",\n  "status": "Accepted"\n}\n')).toEqual({ id: "abc-3", status: "Accepted" });
    expect(signature.parseNotaryResult('Conducting pre-submission checks\n{"id":"abc-4","status":"Accepted"}')).toEqual({ id: "abc-4", status: "Accepted" });
  });

  test("gives nulls for output that is not its JSON", () => {
    expect(signature.parseNotaryResult("Error: No Keychain password item found for profile: x")).toEqual({ id: null, status: null });
  });

  test("names the profile variable the release script also checks", () => {
    expect(signature.NOTARY_PROFILE_ENV).toBe("GREMLIN_NOTARY_PROFILE");
  });
});

describe.skipIf(process.platform !== "darwin")("checkSignedApp", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("tells an ad hoc build from a Developer ID one and rejects it", () => {
    dir = mkdtempSync(join(tmpdir(), "signature-"));
    const app = join(dir, "Code Gremlin.app");
    mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
    copyFileSync("/usr/bin/true", join(app, "Contents/MacOS/Code Gremlin"));
    const plist = join(app, "Contents/Info.plist");
    writeFileSync(plist, JSON.stringify({ CFBundleExecutable: "Code Gremlin", CFBundleIdentifier: "dev.codegremlin.app", CFBundlePackageType: "APPL" }));
    execFileSync("/usr/bin/plutil", ["-convert", "xml1", plist]);
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", app], { stdio: "pipe" });
    expect(signature.hasDeveloperId(app)).toBe(false);
    expect(() => signature.checkSignedApp(app)).toThrow(/not signed with a Developer ID Application identity/);
  });
});
