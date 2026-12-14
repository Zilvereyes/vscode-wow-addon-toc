const { execFileSync } = require("node:child_process");
const { copyFile, rm, writeFile } = require("node:fs/promises");
const path = require("node:path");
const { build } = require("esbuild");

const input = process.argv[2];
if (!input) throw new Error("Usage: npm run build:sdk -- <built wow-addon-sdk checkout>");
const sdk = path.resolve(input);
const pin = require("./sdk-source.json");
const revision = execFileSync("git", ["-C", sdk, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const version = require(path.join(sdk, "package.json")).version;
if (revision !== pin.revision || version !== pin.version) {
    throw new Error("Expected wow-addon-sdk " + pin.version + " at " + pin.revision);
}
// The bundle is built from the checkout's files, so a change to a tracked file would not match the pinned revision.
// Build output is untracked, so building the SDK does not count as a change.
const changed = execFileSync("git", ["-C", sdk, "status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }).trim();
if (changed) throw new Error("The wow-addon-sdk checkout has local changes to tracked files:\n" + changed);
const entry = name => JSON.stringify(path.join(sdk, "packages", name, "dist", "index.js"));
const source = "export {parseToc} from " + entry("toc-parser") + ";\n"
    + "export {toGlobalDeclarations} from " + entry("toc-metadata-adapter") + ";\n"
    + "export {analyzeXml} from " + entry("xml-analysis") + ";\n"
    + "export {createLuaLsGlobals} from " + entry("luals-globals") + ";\n";
const stamp = path.join(__dirname, "dist", "sdk-source.json");
// Removed first, so a build that fails part way leaves no stamp next to a partial bundle.
rm(stamp, { force: true }).then(() => build({
    stdin: { contents: source, resolveDir: sdk },
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: path.join(__dirname, "dist", "sdk.cjs"),
})).then(() => copyFile(path.join(sdk, "LICENSE"), path.join(__dirname, "dist", "SDK-LICENSE.txt")))
    // Written last, so the stamp names the pin only when the whole bundle was built from it.
    // tests/sdk-bundle.cjs compares it with sdk-source.json, so a bundle from an older pin is not tested.
    .then(() => writeFile(stamp, JSON.stringify(pin, null, 2) + "\n"))
    .catch(error => { console.error(error); process.exitCode = 1; });
