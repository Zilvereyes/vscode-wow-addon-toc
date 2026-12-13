// Checks that dist/sdk.cjs was built from the SDK revision that sdk-source.json pins. build-sdk.cjs writes
// dist/sdk-source.json last, so a bundle from an older pin, or from a build that failed, has no matching stamp.
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");

function sdkBundleProblem() {
    const pin = JSON.parse(fs.readFileSync(path.join(root, "sdk-source.json"), "utf8"));
    const rebuild = " Run npm run build:sdk -- <wow-addon-sdk " + pin.version + " checkout at " + pin.revision + ">.";
    if (!fs.existsSync(path.join(root, "dist", "sdk.cjs"))) return "dist/sdk.cjs is missing." + rebuild;
    let stamp;
    try {
        stamp = JSON.parse(fs.readFileSync(path.join(root, "dist", "sdk-source.json"), "utf8"));
    } catch {
        return "dist/sdk.cjs has no readable dist/sdk-source.json, so the SDK revision it was built from is unknown." + rebuild;
    }
    if (stamp.revision !== pin.revision || stamp.version !== pin.version) {
        return "dist/sdk.cjs was built from wow-addon-sdk " + stamp.version + " at " + stamp.revision +
            ", not the pinned revision." + rebuild;
    }
    return undefined;
}

module.exports = { sdkBundleProblem };

// npm run vscode:prepublish runs this before vsce packages the extension, so a VSIX never holds a missing
// or stale bundle: the extension loads dist/sdk.cjs when it starts.
if (require.main === module) {
    const problem = sdkBundleProblem();
    if (problem) {
        console.error(problem);
        process.exitCode = 1;
    }
}
