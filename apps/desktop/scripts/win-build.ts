// The Windows app and its installer (WIN-249), made on the Mac: the last step of `pnpm package:win`. electron-builder packs
// the app by electron-builder.win.yml into dist/win/win-unpacked, then makensis (the one electron-builder brings, pinned by
// its checksum) packs that folder by build/installer.nsi into dist/win/code-gremlin-<version>-win-x64-setup.exe. Not
// electron-builder's own installer: it replaces the app file by file and ends a running one by its name.
//
// CODE_GREMLIN_WIN_TEST=<version> makes a test build of that version in dist/win-test: an app of its own ("Code Gremlin
// Test", another id, install folder and window data) that takes updates from CODE_GREMLIN_UPDATE_API. A released app has no
// such mark and no such switch; scripts/release.ts refuses a build with it.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { PNG } from "pngjs";

// This file runs in Bun; the app's types have only Node.
declare const Bun: { YAML: { parse(text: string): unknown } };
const DESKTOP = resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);

interface Config {
  appId: string;
  productName: string;
  extraMetadata: { version: string } & Record<string, unknown>;
  directories: { output: string; buildResources: string };
  win: { icon: string };
}

export const setupName = (version: string) => `code-gremlin-${version}-win-x64-setup.exe`;

/** The config of this build: the file's, or a test build's. */
export function buildConfig(config: Config, test: string | undefined): Config {
  const c = structuredClone(config);
  if (test) {
    if (!/^\d+\.\d+\.\d+$/.test(test)) throw new Error(`CODE_GREMLIN_WIN_TEST is a version X.Y.Z, not ${test}`);
    c.appId += ".test";
    c.productName += " Test";
    c.directories.output = "dist/win-test";
    Object.assign(c.extraMetadata, { version: test, productName: c.productName, testBuild: true });
  }
  // For Windows' notifications and the taskbar: the same id the installer gives the shortcut.
  c.extraMetadata.appUserModelId = c.appId;
  return c;
}

const CONFIG = join(DESKTOP, "electron-builder.win.yml");
const readConfig = () => Bun.YAML.parse(readFileSync(CONFIG, "utf8")) as Config;

/** The version of the Windows app. */
export const windowsVersion = () => readConfig().extraMetadata.version;

/** What is wrong with a built installer for a release of `version`: the installer itself and the folder it was made from, next to it. */
export function windowsBuildProblems(setup: string, version: string): string[] {
  const problems: string[] = [];
  const { appId, productName } = readConfig();
  // The version resource holds UTF-16 text: name, zero, padding to four bytes, value, zero.
  const bytes = readFileSync(setup).toString("latin1");
  const resource = (name: string) => {
    const wide = (text: string) => Buffer.from(text, "utf16le").toString("latin1");
    const at = bytes.lastIndexOf(wide(`${name}\0`));
    if (at < 0) return null;
    const text = Buffer.from(bytes.slice(at + 2 * (name.length + 1), at + 400), "latin1").toString("utf16le").replace(/^\0+/, "");
    return text.slice(0, text.indexOf("\0"));
  };
  if (!bytes.startsWith("MZ")) return ["is not a Windows program"];
  if (resource("ProductName") !== productName) problems.push(`installs ${JSON.stringify(resource("ProductName"))}, not ${productName}`);
  if (resource("ProductVersion") !== version) problems.push(`has version ${resource("ProductVersion")}, not ${version}`);
  const asar = join(dirname(setup), "win-unpacked/resources/app.asar");
  if (!existsSync(asar)) return [...problems, `has no win-unpacked next to it, the folder it was made from`];
  const { extractFile } = builderRequire()("@electron/asar") as { extractFile(archive: string, file: string): Buffer };
  const pkg = JSON.parse(extractFile(asar, "package.json").toString("utf8")) as Record<string, unknown>;
  if (pkg.testBuild !== undefined) problems.push("holds a test build (CODE_GREMLIN_WIN_TEST)");
  if (pkg.version !== version) problems.push(`holds an app of version ${String(pkg.version)}, not ${version}`);
  if (pkg.appUserModelId !== appId) problems.push(`holds an app with the id ${String(pkg.appUserModelId)}, not ${appId}`);
  return problems;
}

/** `require` of electron-builder's own library, for what it brings. */
function builderRequire() {
  const builder = createRequire(join(dirname(require.resolve("electron-builder/package.json")), "package.json"));
  return createRequire(builder.resolve("app-builder-lib"));
}

const sizeOf = (dir: string): number => readdirSync(dir, { withFileTypes: true, recursive: true }).reduce((sum, e) => sum + (e.isFile() ? statSync(join(e.parentPath, e.name)).size : 0), 0);

/** The files of the app's folder, with `/`: those of the build and what the installer and the app add. Updates and the uninstaller touch no other. */
export function appFiles(source: string): string[] {
  const built = readdirSync(source, { withFileTypes: true, recursive: true }).filter((e) => !e.isDirectory());
  return [...built.map((e) => relative(source, join(e.parentPath, e.name)).split(sep).join("/")), "resources/app-files.json", "Uninstall.exe", "bin/gremlin.exe"].sort();
}

/** The macro of installer.nsi that removes those files, and then the folders that are empty. */
export function removeScript(files: string[]): string {
  const path = (name: string) => `"$INSTDIR\\${name.replaceAll("$", "$$$$").replaceAll("/", "\\")}"`;
  const folders = new Set(files.flatMap((f) => f.split("/").slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join("/"))));
  // A folder after those in it.
  const inner = [...folders].sort((a, b) => b.split("/").length - a.split("/").length);
  return ["!macro RemoveAppFiles", ...files.map((f) => `  Delete ${path(f)}`), ...inner.map((f) => `  RMDir ${path(f)}`), '  RMDir "$INSTDIR"', "!macroend", ""].join("\n");
}

/** The picture at the side of the installer's first and last page: the app's icon on its window color. Twice the page's 164x314, for scaled screens. */
function sidePicture(ico: Buffer): Buffer {
  const at = (i: number) => 6 + 16 * i;
  const images = Array.from({ length: ico.readUInt16LE(4) }, (_, i) => ico.subarray(ico.readUInt32LE(at(i) + 12), ico.readUInt32LE(at(i) + 12) + ico.readUInt32LE(at(i) + 8)));
  const icon = images.map((png) => PNG.sync.read(png)).reduce((a, b) => (b.width > a.width ? b : a));
  const [width, height, back] = [328, 628, [0x26, 0x23, 0x23]];
  const row = Math.ceil((width * 3) / 4) * 4;
  // A 24-bit BMP: two headers, then the rows from the bottom up, each pixel as blue, green, red.
  const bmp = Buffer.alloc(54 + row * height);
  bmp.write("BM");
  bmp.writeUInt32LE(bmp.length, 2);
  for (const [value, offset] of [[54, 10], [40, 14], [width, 18], [height, 22]] as const) bmp.writeUInt32LE(value, offset);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  const [left, top] = [(width - icon.width) / 2, (height - icon.height) / 2].map(Math.floor) as [number, number];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const inside = x >= left && x < left + icon.width && y >= top && y < top + icon.height;
      const from = ((y - top) * icon.width + (x - left)) * 4;
      const alpha = inside ? icon.data[from + 3]! / 255 : 0;
      for (let c = 0; c < 3; c++) bmp[54 + (height - 1 - y) * row + x * 3 + c] = Math.round((inside ? icon.data[from + 2 - c]! : 0) * alpha + back[c]! * (1 - alpha));
    }
  return bmp;
}

async function makensis(): Promise<string> {
  const tools = builderRequire()("./toolsets/windows.js") as { getMakeNsisPath(version: string): Promise<{ path: string }> };
  return (await tools.getMakeNsisPath("1.2.1")).path;
}

async function main() {
  const config = buildConfig(readConfig(), process.env.CODE_GREMLIN_WIN_TEST);
  const { version } = config.extraMetadata;
  const output = join(DESKTOP, config.directories.output);
  rmSync(output, { recursive: true, force: true });
  mkdirSync(output, { recursive: true });
  const file = join(output, "electron-builder.json");
  writeFileSync(file, JSON.stringify(config, null, 1));
  execFileSync(join(DESKTOP, "node_modules/.bin/electron-builder"), ["--win", "dir", "--x64", "--config", file], { cwd: DESKTOP, stdio: "inherit" });

  const source = join(output, "win-unpacked");
  const files = appFiles(source);
  writeFileSync(join(source, "resources/app-files.json"), JSON.stringify(files));
  const removal = join(output, "remove-files.nsh");
  writeFileSync(removal, removeScript(files));
  const size = sizeOf(source);
  const exe = `${config.productName}.exe`;
  if (!statSync(join(source, exe)).isFile()) throw new Error(`no ${exe} in ${source}`);
  const out = join(output, setupName(version));
  const icon = join(DESKTOP, "build/icon.ico");
  const picture = join(output, "installer-side.bmp");
  writeFileSync(picture, sidePicture(readFileSync(icon)));
  const defines = {
    PRODUCT: config.productName,
    EXE: exe,
    APP_ID: config.appId,
    VERSION: version,
    VERSION_4: `${version}.0`,
    SOURCE: source,
    OUT: out,
    ICON: icon,
    SIDE_PICTURE: picture,
    REMOVE_FILES: removal,
    SIZE_KB: Math.ceil(size / 1024),
    // The unpacked app and something to spare; the previous version stays until the new one works.
    NEED_MB: Math.ceil(size / 1024 / 1024) + 100,
    // Its uninstaller never removes the data of the released app.
    ...(process.env.CODE_GREMLIN_WIN_TEST ? { TEST_BUILD: 1 } : {}),
  };
  // -WX: a warning (an unused string, an unknown variable) stops the build. The locale: without a UTF-8 one makensis on
  // macOS does not read the Russian texts.
  execFileSync(await makensis(), ["-V2", "-WX", "-INPUTCHARSET", "UTF8", ...Object.entries(defines).map(([k, v]) => `-D${k}=${v}`), join(DESKTOP, "build/installer.nsi")], { stdio: "inherit", env: { ...process.env, LC_ALL: "en_US.UTF-8" } });
  console.log(`installer ${version}: ${out} (${(statSync(out).size / 1e6).toFixed(1)} MB, ${(size / 1e6).toFixed(0)} MB installed)`);
}

if (import.meta.main) await main();
