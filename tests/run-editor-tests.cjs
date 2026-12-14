// Runs the editor tests (tests/editor.cjs and tests/*-editor.cjs) in VS Code, each in a new window with a
// fresh profile and a fresh copy of tests/fixtures/editor-addon. Exits with 1 when a test fails.
// Usage: npm run test:editor [-- <test name> ...], for example npm run test:editor -- check-addon-editor
// On Linux without a display, run it under xvfb-run. WOW_VSCODE_EXECUTABLE runs an installed VS Code
// instead of the pinned version that is downloaded to .vscode-test.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { downloadAndUnzipVSCode, runTests } = require("@vscode/test-electron");
const { sdkBundleProblem } = require("./sdk-bundle.cjs");

const vscodeVersion = "1.150.0";
const root = path.join(__dirname, "..");
const fixture = path.join(__dirname, "fixtures", "editor-addon");
const tocName = "!~Fixture.toc";

function selectedTests(names) {
    const all = fs.readdirSync(__dirname).filter(name => name === "editor.cjs" || name.endsWith("-editor.cjs")).sort();
    if (!names.length) return all;
    return names.map(name => {
        const file = name.endsWith(".cjs") ? name : name + ".cjs";
        if (!all.includes(file)) throw new Error("No editor test named " + name + ". Tests: " + all.join(", "));
        return file;
    });
}

// Prints what the extension wrote to its output channels, which tells why a generated file was not updated.
function printOutputChannels(profile) {
    const logs = path.join(profile, "logs");
    if (!fs.existsSync(logs)) return;
    for (const entry of fs.readdirSync(logs, { recursive: true, withFileTypes: true })) {
        const file = path.join(entry.parentPath, entry.name);
        if (!entry.isFile() || !/output_logging_/.test(entry.parentPath) || !/^\d+-WoW TOC/.test(entry.name)) continue;
        const text = fs.readFileSync(file, "utf8").trim();
        if (text) console.error("--- " + entry.name + "\n" + text);
    }
}

// Folders a test writes files into, created before VS Code starts. On Linux, the VS Code file watcher sometimes
// misses a folder created right after its parent, and then no change in that folder is reported (#55).
const foldersBeforeStart = {
    "client-aware-xml-editor.cjs": ["Classic", "Mainline", "Vanilla", "Standard", "enUS"]
        .map(folder => path.join("PilotClient", folder)),
};

async function runOne(executable, test) {
    const run = fs.mkdtempSync(path.join(os.tmpdir(), "wow-toc-editor-"));
    const workspace = path.join(run, "!~Fixture");
    const profile = path.join(run, "profile");
    const evidence = path.join(run, "evidence");
    fs.cpSync(fixture, workspace, { recursive: true });
    for (const folder of foldersBeforeStart[test] ?? []) fs.mkdirSync(path.join(workspace, folder), { recursive: true });
    fs.mkdirSync(path.join(workspace, ".vscode"));
    fs.writeFileSync(path.join(workspace, ".vscode", "settings.json"),
        JSON.stringify({ "zilvereyes.wowToc.xmlReferenceManifest": tocName }) + "\n");
    fs.mkdirSync(path.join(profile, "User"), { recursive: true });
    fs.writeFileSync(path.join(profile, "User", "settings.json"), JSON.stringify({
        "telemetry.telemetryLevel": "off", "update.mode": "none", "extensions.autoUpdate": false,
        "chat.disableAIFeatures": true,
        // tests/editor.cjs checks the theme, as Open-Preview.ps1 selects it.
        "workbench.colorTheme": "WoW TOC Theme",
    }) + "\n");
    fs.mkdirSync(evidence);
    try {
        await runTests({
            vscodeExecutablePath: executable,
            extensionDevelopmentPath: root,
            extensionTestsPath: path.join(__dirname, test),
            extensionTestsEnv: {
                WOW_TOC_XML_TEST_FIXTURE: workspace,
                WOW_TOC_XML_TEST_EVIDENCE: evidence,
                WOW_CHECK_ADDON_FIXTURE: workspace,
                WOW_CHECK_ADDON_EVIDENCE: path.join(evidence, "check-addon.json"),
            },
            launchArgs: [workspace, "--user-data-dir=" + profile, "--extensions-dir=" + path.join(run, "extensions"),
                "--disable-workspace-trust", "--skip-welcome", "--skip-release-notes", "--disable-gpu"],
        });
    } catch (error) {
        console.error(test + " failed: " + error.message + "\nIts workspace and evidence are kept in " + run);
        printOutputChannels(profile);
        return false;
    }
    try {
        // VS Code can hold a file in the profile for a moment after it exits.
        fs.rmSync(run, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (error) {
        console.warn("Could not remove " + run + ": " + error.message);
    }
    return true;
}

async function main(names) {
    const tests = selectedTests(names);
    // The extension loads dist/sdk.cjs, so a bundle from another SDK revision is refused before VS Code starts.
    const problem = sdkBundleProblem();
    if (problem) throw new Error(problem);
    const executable = process.env.WOW_VSCODE_EXECUTABLE || await downloadAndUnzipVSCode(vscodeVersion);
    const failed = [];
    for (const test of tests) {
        console.log("Running " + test);
        if (!await runOne(executable, test)) failed.push(test);
    }
    console.log((tests.length - failed.length) + " of " + tests.length + " editor tests passed." +
        (failed.length ? " Failed: " + failed.join(", ") : ""));
    if (failed.length) process.exitCode = 1;
}

main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
