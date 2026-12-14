const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { findAddonDependencies, maxDependencies, readAddonDependencies } = require("../addon-dependencies.cjs");
const { clientTocSuffixes } = require("../toc-client.cjs");
const sdk = require("../dist/sdk.cjs");

// Creates an AddOns folder with the given files and returns it.
async function addons(t, files) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-deps-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    for (const [name, text] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
        await fs.writeFile(path.join(root, name), text);
    }
    return root;
}

const names = result => result.found.map(({ name, manifest, required }) => [name, manifest, required]);

test("finds required and optional dependencies next to the AddOn, ignoring case", async t => {
    const root = await addons(t, {
        "Demo/Demo.toc": "## Dependencies: CoreLib, Blizzard_Calendar, Demo\n## OptionalDeps: OptLib, NotInstalled, corelib\nDemo.lua\n",
        "CoreLib/CoreLib.toc": "CoreLib.lua\n",
        "optlib/optlib.toc": "OptLib.lua\n",
    });
    const result = await readAddonDependencies(path.join(root, "Demo"), "Demo.toc", sdk);
    // Blizzard_ AddOns and the AddOn itself are left out. A name listed twice counts once, as required.
    assert.deepEqual(names(result), [["CoreLib", "CoreLib.toc", true], ["optlib", "optlib.toc", false]]);
    assert.equal(result.found[0].folder, path.join(root, "CoreLib"));
    // A missing optional dependency is normal.
    assert.deepEqual(result.missing, []);
    assert.deepEqual(result.notes, []);
});

test("folds only A-Z itself and leaves other letters to the file system, as the reference check does", async t => {
    const root = await addons(t, {
        "Demo/Demo.toc": "## Dependencies: ärgerLib\nDemo.lua\n",
        "ÄrgerLib/ärgerLib.toc": "Lib.lua\n",
    });
    const result = await readAddonDependencies(path.join(root, "Demo"), "Demo.toc", sdk);
    // Windows and macOS find the folder by its other spelling, as the client would. Linux does not.
    if (process.platform === "linux") {
        assert.deepEqual(result.missing, ["ärgerLib"]);
    } else {
        assert.deepEqual(names(result), [["ärgerLib", "ärgerLib.toc", true]]);
        assert.deepEqual(result.missing, []);
    }
});

test("notes a missing required dependency and refuses names that leave the folder", async t => {
    const root = await addons(t, {
        "Demo/Demo.toc": "Demo.lua\n",
        "Outside/Outside.toc": "Outside.lua\n",
        "NotAFolder": "",
    });
    const result = await findAddonDependencies(path.join(root, "Demo"),
        { required: ["MissingLib", "NotAFolder", "..", "../Outside", "Sub\\Lib", ""] });
    assert.deepEqual(result.found, []);
    assert.deepEqual(result.missing, ["MissingLib", "NotAFolder"]);
    assert.deepEqual(result.notes, [
        "..: not a folder name, so this dependency is not looked up.",
        "../Outside: not a folder name, so this dependency is not looked up.",
        "Sub\\Lib: not a folder name, so this dependency is not looked up.",
        "MissingLib: required dependency not found next to the AddOn.",
        "NotAFolder: required dependency not found next to the AddOn.",
    ]);
});

test("selects the dependency's TOC for the client, most specific suffix first", async t => {
    const root = await addons(t, {
        "Demo/Demo.toc": "Demo.lua\n",
        "Lib/Lib.toc": "",
        "Lib/Lib_Vanilla.toc": "",
        "Lib/Lib_Classic.toc": "",
        "Lib/lib_mainline.TOC": "",
        "Only/Only_Mists.toc": "",
        "Dash/Dash-Classic.toc": "",
        "Dash/Dash-Forever.toc": "",
    });
    const find = client => findAddonDependencies(path.join(root, "Demo"), { required: ["Lib", "Only"] }, { client });
    assert.deepEqual(names(await find("classic-era")), [["Lib", "Lib_Vanilla.toc", true], ["Only", undefined, true]]);
    assert.deepEqual(names(await find("tbc-classic")), [["Lib", "Lib_Classic.toc", true], ["Only", undefined, true]]);
    assert.deepEqual(names(await find("retail")), [["Lib", "lib_mainline.TOC", true], ["Only", undefined, true]]);
    assert.deepEqual(names(await find("mists-classic")), [["Lib", "Lib_Classic.toc", true], ["Only", "Only_Mists.toc", true]]);
    assert.deepEqual(names(await find(undefined)), [["Lib", "Lib.toc", true], ["Only", undefined, true]]);
    assert.deepEqual(names(await findAddonDependencies(path.join(root, "Demo"), { required: ["Dash"] }, { client: "classic-era" })),
        [["Dash", "Dash-Classic.toc", true]]);
    assert.deepEqual(clientTocSuffixes("classic-era"), ["Vanilla", "Classic"]);
    assert.deepEqual(clientTocSuffixes("unknown"), []);
});

test("looks up at most the first dependencies and stops when cancelled", async t => {
    const root = await addons(t, { "Demo/Demo.toc": "" });
    const many = Array.from({ length: maxDependencies + 5 }, (_, index) => "Lib" + index);
    const result = await findAddonDependencies(path.join(root, "Demo"), { optional: many });
    assert.deepEqual(result.notes, ["Only the first " + maxDependencies + " dependencies are looked up."]);
    await assert.rejects(findAddonDependencies(path.join(root, "Demo"), { required: ["Lib"] }, {},
        { isCancelled: () => true }), { name: "AbortError" });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(findAddonDependencies(path.join(root, "Demo"), { required: ["Lib"] }, {},
        { signal: controller.signal }), { name: "AbortError" });
});

test("reads a TOC above 1 MiB that the reference check accepts", async t => {
    const filler = "# " + "x".repeat(1021) + "\n";
    const text = "## Dependencies: Lib\n" + filler.repeat(2 * 1024) + "Demo.lua\n";
    assert.ok(Buffer.byteLength(text) > 2 * 1024 * 1024);
    const root = await addons(t, { "Demo/Demo.toc": text, "Lib/Lib.toc": "## Title: Lib\n" });
    const result = await readAddonDependencies(path.join(root, "Demo"), "Demo.toc", sdk);
    assert.deepEqual(names(result), [["Lib", "Lib.toc", true]]);
});

test("reads the TOC under the reference check's limits and decoding", async t => {
    const root = await addons(t, {
        "Demo/Demo.toc": "## Dependencies: Lib\nOne.lua\nTwo.lua\n",
        "Demo/Bad.toc": Buffer.from("## Dependencies: Lib\xff\n", "latin1"),
        "Lib/Lib.toc": "## Title: Lib\n"
    });
    const demo = path.join(root, "Demo");
    // Invalid UTF-8 is refused, as the reference check refuses it, instead of being replaced.
    await assert.rejects(readAddonDependencies(demo, "Bad.toc", sdk),
        { code: "ERR_ENCODING_INVALID_ENCODED_DATA", message: "Bad.toc is not valid UTF-8." });
    await assert.rejects(readAddonDependencies(demo, "Demo.toc", sdk, {}, { limits: { maxFileBytes: 20 } }),
        /Demo\.toc is larger than 20 bytes\./);
    await assert.rejects(readAddonDependencies(demo, "Demo.toc", sdk, {}, { limits: { maxTocLines: 2 } }),
        /Demo\.toc has more than 2 lines\./);
    await assert.rejects(readAddonDependencies(demo, "Demo.toc", sdk, {}, { limits: { maxParserItems: 1 } }),
        /Demo\.toc has more than 1 entries\./);
    await assert.rejects(readAddonDependencies(demo, "Demo.toc", sdk, {}, { limits: { maxTotalBytes: 20 } }),
        /Demo\.toc is larger than 20 bytes\./);
    await assert.rejects(readAddonDependencies(demo, "Demo.toc", sdk, {}, { limits: { maxElapsedMs: 0 } }),
        /Dependency lookup stopped after 0 ms\./);
    assert.deepEqual(names(await readAddonDependencies(demo, "Demo.toc", sdk)), [["Lib", "Lib.toc", true]]);
});

test("stops when parsing the TOC used up the time limit", async t => {
    const root = await addons(t, { "Demo/Demo.toc": "## Dependencies: Lib\n", "Lib/Lib.toc": "## Title: Lib\n" });
    // A parser that takes longer than the limit, as a large TOC can.
    const slow = { parseToc(...args) {
        const until = Date.now() + 60;
        while (Date.now() < until);
        return sdk.parseToc(...args);
    } };
    await assert.rejects(readAddonDependencies(path.join(root, "Demo"), "Demo.toc", slow, {}, { limits: { maxElapsedMs: 30 } }),
        /Dependency lookup stopped after 30 ms\./);
});

test("stops when looking up the dependency folders used up the time limit", async t => {
    const root = await addons(t, { "Demo/Demo.toc": "## Dependencies: Lib\n", "Lib/Lib.toc": "## Title: Lib\n" });
    // A slow folder listing, as on a network drive.
    const readdir = fs.readdir;
    fs.readdir = async (...args) => {
        await new Promise(resolve => setTimeout(resolve, 60));
        return readdir(...args);
    };
    try {
        await assert.rejects(readAddonDependencies(path.join(root, "Demo"), "Demo.toc", sdk, {}, { limits: { maxElapsedMs: 30 } }),
            /Dependency lookup stopped after 30 ms\./);
    } finally {
        fs.readdir = readdir;
    }
});

test("refuses a named pipe as the TOC without waiting for a writer", { skip: process.platform === "win32" }, async t => {
    const root = await addons(t, { "Lib/Lib.toc": "## Title: Lib\n" });
    await fs.mkdir(path.join(root, "Demo"));
    require("node:child_process").execFileSync("mkfifo", [path.join(root, "Demo", "Demo.toc")]);
    await assert.rejects(readAddonDependencies(path.join(root, "Demo"), "Demo.toc", sdk), /Demo\.toc is not a file\./);
});

test("refuses a TOC with errors", async t => {
    const root = await addons(t, { "Demo/Demo.toc": "## Title [Unrecognized]: Test\n" });
    await assert.rejects(readAddonDependencies(path.join(root, "Demo"), "Demo.toc", sdk), /Demo\.toc contains errors\./);
    await assert.rejects(readAddonDependencies(path.join(root, "Demo"), "Missing.toc", sdk), { code: "ENOENT" });
});

test("names a dependency TOC that more than one file matches when case is ignored", async t => {
    // A name written exactly as the TOC wants it is chosen, so neither file here is spelled Lib.toc.
    const root = await addons(t, { "Demo/Demo.toc": "## Dependencies: Lib\n", "Lib/LIB.toc": "## Title: Lib\n" });
    const caseSensitive = await fs.writeFile(path.join(root, "Lib", "lib.toc"), "## Title: lib\n", { flag: "wx" })
        .then(() => true, () => false);
    if (!caseSensitive) return t.skip("needs a file system that tells upper and lower case apart");
    const [lib] = (await readAddonDependencies(path.join(root, "Demo"), "Demo.toc", sdk)).found;
    assert.equal(lib.manifest, undefined);
    assert.equal(lib.ambiguousManifest, "Lib.toc");
});
