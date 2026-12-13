// electron-builder afterSign (POLISH-226): runs after electron-builder signed the app and before the zip
// and dmg are made. electron-builder also runs it when it found no Developer ID identity in the keychain
// and signed nothing: such a local build stays unsigned, this hook says so, and `release.ts --publish`
// refuses it.
// - Checks the signature: Developer ID, the app's bundle identifier, hardened runtime and JIT for the
//   app and the daemon, strictly valid as a whole (scripts/signature.cjs).
// - With GREMLIN_NOTARY_PROFILE set: notarizes the app, staples the ticket and checks that Gatekeeper
//   accepts it. Without it the build is signed but not notarized, which is fine for a local build.
const { join } = require("node:path");
const { NOTARY_PROFILE_ENV, checkSignedApp, gatekeeper, hasDeveloperId, notarizeApp } = require("./signature.cjs");

/** @param {{ appOutDir: string, packager: { appInfo: { productFilename: string } } }} context */
exports.default = async function afterSign(context) {
  const app = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  if (!hasDeveloperId(app)) {
    console.log("  • unsigned build  reason=no Developer ID Application identity in the keychain (fine locally, not for a release)");
    return;
  }
  checkSignedApp(app);
  const profile = process.env[NOTARY_PROFILE_ENV];
  if (!profile) {
    console.log(`  • skipped notarization  reason=${NOTARY_PROFILE_ENV} is not set (the build is signed, not notarized)`);
    return;
  }
  notarizeApp(app, profile);
  const verdict = gatekeeper(app);
  if (!verdict.accepted) throw new Error(`Gatekeeper rejects the notarized app:\n${verdict.detail}`);
  console.log(`  • notarized  ${verdict.detail.split("\n").join("; ")}`);
};
