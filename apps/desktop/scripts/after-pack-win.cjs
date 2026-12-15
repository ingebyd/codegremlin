// electron-builder afterPack of the Windows build (WIN-245): the compiled daemon, the node-pty prebuild and the license
// files must be in the packed folder, every program and library in it must be for x64, and the app must have the version of
// electron-builder.win.yml, not the macOS one.
const { closeSync, existsSync, openSync, readdirSync, readSync, statSync } = require("node:fs");
const { join } = require("node:path");

/** electron-builder's Arch enum: 1 is x64. */
const X64 = 1;
/** IMAGE_FILE_MACHINE_AMD64. */
const AMD64 = 0x8664;

/** The machine a Windows program is for; null when the file is not one. @param {string} file */
function machineOf(file) {
  const fd = openSync(file, "r");
  try {
    const dos = Buffer.alloc(64);
    if (readSync(fd, dos, 0, 64, 0) < 64 || dos.toString("latin1", 0, 2) !== "MZ") return null;
    const pe = Buffer.alloc(6);
    if (readSync(fd, pe, 0, 6, dos.readUInt32LE(0x3c)) < 6 || pe.toString("latin1", 0, 4) !== "PE\0\0") return null;
    return pe.readUInt16LE(4);
  } finally {
    closeSync(fd);
  }
}

/** @param {{ arch: number, appOutDir: string, packager: { appInfo: { version: string }, config: { extraMetadata?: { version?: string } } } }} context */
exports.default = async function afterPack(context) {
  if (context.arch !== X64) throw new Error(`the Windows app is built for x64 only, not for architecture ${context.arch}`);
  const { appInfo, config } = context.packager;
  if (!config.extraMetadata?.version || appInfo.version !== config.extraMetadata.version) throw new Error(`the app has version ${appInfo.version}, not its own (${config.extraMetadata?.version})`);
  const resources = join(context.appOutDir, "resources");
  const prebuild = join(resources, "app.asar.unpacked", "node_modules", "node-pty", "prebuilds", "win32-x64");
  const programs = [join(resources, "daemon", "code-gremlin-daemon.exe"), ...["conpty.node", "conpty_console_list.node", "pty.node", "conpty/conpty.dll", "conpty/OpenConsole.exe"].map((f) => join(prebuild, f))];
  for (const file of programs) if (!existsSync(file) || machineOf(file) === null) throw new Error(`missing in the packed app or not a program: ${file}`);
  for (const name of ["LICENSE", "THIRD_PARTY_NOTICES", "LICENSES.chromium.html"]) {
    const file = join(resources, name);
    if (!existsSync(file) || !statSync(file).isFile() || statSync(file).size === 0) throw new Error(`missing or empty in the packed app: ${file}`);
  }
  for (const entry of readdirSync(context.appOutDir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const machine = machineOf(file);
    if (machine !== null && machine !== AMD64) throw new Error(`not an x64 program: ${file} (machine 0x${machine.toString(16)})`);
  }
};
