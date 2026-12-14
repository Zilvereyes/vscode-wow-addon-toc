const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { generateSavedVariables, generatedHeader } = require("../saved-variables.cjs");
const { readSavedVariablesManifest, readSavedVariablesFile, replaceSavedVariablesFile } = require("../saved-variables-file.cjs");
const sdk = require("../dist/sdk.cjs");

const name = "Fixture.toc";
test("SDK groups account and character SavedVariables and updates additions and removals", () => {
    const initial = generateSavedVariables(name, "## SavedVariables: ZUI, Counter\n## SavedVariablesPerCharacter: LocalState, ZUI\n", sdk);
    assert.deepEqual(initial.names, ["ZUI", "Counter", "LocalState"]);
    assert.ok(initial.text.startsWith(generatedHeader));
    const changed = generateSavedVariables(name, "## SavedVariables: ZUI, NewValue\n", sdk);
    assert.deepEqual(changed.names, ["ZUI", "NewValue"]);
    assert.doesNotMatch(changed.text, /Counter|LocalState/);
    assert.equal(generateSavedVariables(name, "# Empty manifest\n", sdk).text, generatedHeader);
});
test("declarations cannot introduce Lua keywords or malformed Lua identifiers", () => {
    assert.throws(() => generateSavedVariables(name, "## SavedVariables: end\n", sdk), /Lua global/);
    assert.throws(() => generateSavedVariables(name, "## SavedVariables: a-b\n", sdk));
});

async function workspace(t) {
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-saved-variables-"));
    t.after(() => fs.rm(parent, { recursive: true, force: true }));
    const root = path.join(parent, "workspace");
    const outside = path.join(parent, "outside");
    await fs.mkdir(root);
    await fs.mkdir(outside);
    return { root, outside };
}

async function linkOrSkip(t, target, link, type) {
    try {
        await fs.symlink(target, link, type);
        return true;
    } catch (error) {
        if (!["EACCES", "EPERM", "ENOTSUP"].includes(error.code)) throw error;
        t.skip("This platform does not permit symbolic links for the regression test.");
        return false;
    }
}

test("generated file creation and replacement stay in a regular workspace directory", async t => {
    const { root } = await workspace(t);
    const first = Buffer.from(generatedHeader + "First = nil\n");
    const second = Buffer.from(generatedHeader + "Second = nil\n");
    const empty = await readSavedVariablesFile(root);
    assert.equal(empty.bytes, undefined);
    await replaceSavedVariablesFile(root, undefined, first);
    assert.deepEqual((await readSavedVariablesFile(root)).bytes, first);
    const replaced = await replaceSavedVariablesFile(root, first, second);
    assert.deepEqual((await readSavedVariablesFile(root)).bytes, second);
    assert.deepEqual(await fs.readFile(replaced.backup), first);
});

test("repeated replacements keep only the backup of the previous file", async t => {
    const { root } = await workspace(t);
    const library = path.join(root, "Editor", "LuaLS");
    const versions = [1, 2, 3, 4].map(number => Buffer.from(generatedHeader + "Version" + number + " = nil\n"));
    await replaceSavedVariablesFile(root, undefined, versions[0]);
    // Files that are not this file's own backups are left alone.
    const other = "AddOnGlobals.lua.0b7c6f3e-2f4d-4a8e-9b1c-5d6e7f8a9b0c.bak";
    await fs.writeFile(path.join(library, other), "other");
    await fs.writeFile(path.join(library, "SavedVariables.lua.mine.bak"), "mine");
    let replaced;
    for (let index = 1; index < versions.length; index++) {
        replaced = await replaceSavedVariablesFile(root, versions[index - 1], versions[index]);
    }
    const own = (await fs.readdir(library)).filter(name => name.startsWith("SavedVariables.lua.") && name.endsWith(".bak"));
    assert.deepEqual(own.sort(), ["SavedVariables.lua.bak", "SavedVariables.lua.mine.bak"]);
    assert.equal(replaced.backup, path.join(await fs.realpath(library), "SavedVariables.lua.bak"));
    assert.deepEqual(await fs.readFile(replaced.backup), versions[2]);
    assert.equal(await fs.readFile(path.join(library, other), "utf8"), "other");
    assert.equal(await fs.readFile(path.join(library, "SavedVariables.lua.mine.bak"), "utf8"), "mine");
});

test("a .bak file that is not a generated backup is not replaced", async t => {
    const { root } = await workspace(t);
    const library = path.join(root, "Editor", "LuaLS");
    const first = Buffer.from(generatedHeader + "First = nil\n");
    const second = Buffer.from(generatedHeader + "Second = nil\n");
    await replaceSavedVariablesFile(root, undefined, first);
    await fs.writeFile(path.join(library, "SavedVariables.lua.bak"), "my own notes");
    const { backup } = await replaceSavedVariablesFile(root, first, second);
    assert.equal(await fs.readFile(path.join(library, "SavedVariables.lua.bak"), "utf8"), "my own notes");
    assert.match(path.basename(backup), /^SavedVariables\.lua\.[0-9a-f-]{36}\.bak$/);
    assert.deepEqual(await fs.readFile(backup), first);
});

test("the backup is not moved through a folder swapped for a link", async t => {
    const { root, outside } = await workspace(t);
    const library = path.join(root, "Editor", "LuaLS");
    const moved = path.join(root, "Moved");
    const versions = [1, 2].map(number => Buffer.from(generatedHeader + "Version" + number + " = nil\n"));
    await replaceSavedVariablesFile(root, undefined, versions[0]);
    // A file outside the workspace with the name of the kept backup.
    // It looks like a generated backup, so only the swapped folder keeps it from being replaced.
    const external = path.join(outside, "SavedVariables.lua.bak");
    const outsideBytes = Buffer.from(generatedHeader + "Outside = nil\n");
    await fs.writeFile(external, outsideBytes);

    // The swap happens after the folder is checked and before the backup is moved.
    const rename = fs.rename;
    let swapped;
    fs.rename = async (from, to) => {
        if (swapped === undefined && String(to).endsWith("SavedVariables.lua.bak")) {
            await rename(library, moved);
            swapped = await linkOrSkip(t, outside, library, process.platform === "win32" ? "junction" : "dir");
        }
        return rename(from, to);
    };
    let result;
    try {
        result = await replaceSavedVariablesFile(root, versions[0], versions[1]);
    } finally {
        fs.rename = rename;
    }
    if (!swapped) return;
    assert.deepEqual(await fs.readFile(external), outsideBytes);
    // The backup keeps its unique name in the folder where it was written.
    assert.deepEqual(await fs.readFile(path.join(moved, path.basename(result.backup))), versions[0]);
});

test("generated file writes reject linked parents and targets", async t => {
    const payload = Buffer.from(generatedHeader + "Outside = nil\n");
    for (const linkedPart of ["Editor", "LuaLS", "SavedVariables.lua"]) {
        const { root, outside } = await workspace(t);
        const editor = path.join(root, "Editor");
        const library = path.join(editor, "LuaLS");
        const target = path.join(library, "SavedVariables.lua");
        const outsideTarget = path.join(outside, linkedPart === "Editor" ? "LuaLS" : "", "SavedVariables.lua");
        if (linkedPart === "Editor") {
            if (!await linkOrSkip(t, outside, editor, process.platform === "win32" ? "junction" : "dir")) return;
        } else {
            await fs.mkdir(editor);
            if (linkedPart === "LuaLS") {
                if (!await linkOrSkip(t, outside, library, process.platform === "win32" ? "junction" : "dir")) return;
            } else {
                await fs.mkdir(library);
                if (!await linkOrSkip(t, outsideTarget, target, "file")) return;
            }
        }
        await assert.rejects(() => replaceSavedVariablesFile(root, undefined, payload), /symbolic link/);
        await assert.rejects(() => fs.stat(outsideTarget), { code: "ENOENT" });
        assert.deepEqual(await fs.readdir(outside), []);
    }
});

test("generated file writes reject links to existing generated files", async t => {
    const { root, outside } = await workspace(t);
    const library = path.join(root, "Editor", "LuaLS");
    const target = path.join(library, "SavedVariables.lua");
    const outsideTarget = path.join(outside, "SavedVariables.lua");
    const original = Buffer.from(generatedHeader + "External = nil\n");
    await fs.mkdir(library, { recursive: true });
    await fs.writeFile(outsideTarget, original);
    if (!await linkOrSkip(t, outsideTarget, target, "file")) return;
    await assert.rejects(() => replaceSavedVariablesFile(root, original, Buffer.from(generatedHeader)), /symbolic link/);
    assert.deepEqual(await fs.readFile(outsideTarget), original);
});

test("the manifest is read only from a regular file in the workspace root", async t => {
    const { root } = await workspace(t);
    await fs.writeFile(path.join(root, name), "## SavedVariables: Initial\n");
    const manifest = await readSavedVariablesManifest(root, name);
    assert.equal(manifest.root, await fs.realpath(root));
    assert.equal(manifest.bytes.toString(), "## SavedVariables: Initial\n");
    await fs.mkdir(path.join(root, "Sub"));
    await fs.writeFile(path.join(root, "Sub", name), "## SavedVariables: Nested\n");
    for (const outsideName of ["../" + name, "Sub/" + name, "Sub\\" + name]) {
        await assert.rejects(readSavedVariablesManifest(root, outsideName), { code: "UnsafeWorkspacePath" }, outsideName);
    }
});

test("a linked manifest is rejected without reading the file it points to", async t => {
    const { root, outside } = await workspace(t);
    const external = path.join(outside, "Outside.toc");
    await fs.writeFile(external, "## SavedVariables: Outside\n");
    if (!await linkOrSkip(t, external, path.join(root, name), "file")) return;
    await assert.rejects(readSavedVariablesManifest(root, name), { code: "UnsafeWorkspacePath" });
});

async function hardLinkOrSkip(t, target, link) {
    try {
        await fs.link(target, link);
        return true;
    } catch (error) {
        if (!["EACCES", "EPERM", "ENOTSUP", "EXDEV"].includes(error.code)) throw error;
        t.skip("This file system does not permit hard links for the regression test.");
        return false;
    }
}

test("a hard-linked manifest is rejected without reading the file it shares", async t => {
    const { root, outside } = await workspace(t);
    const external = path.join(outside, "Outside.toc");
    await fs.writeFile(external, "## SavedVariables: Outside\n");
    if (!await hardLinkOrSkip(t, external, path.join(root, name))) return;
    await assert.rejects(readSavedVariablesManifest(root, name), { code: "UnsafeWorkspacePath" });
});

test("a hard-linked generated file is replaced without changing the file it shared", async t => {
    const { root, outside } = await workspace(t);
    const library = path.join(root, "Editor", "LuaLS");
    await fs.mkdir(library, { recursive: true });
    const original = Buffer.from(generatedHeader + "\n---@type any\nOld = nil\n");
    const external = path.join(outside, "Outside.lua");
    await fs.writeFile(external, original);
    if (!await hardLinkOrSkip(t, external, path.join(library, "SavedVariables.lua"))) return;
    const replacement = Buffer.from(generatedHeader + "\n---@type any\nNew = nil\n");
    await replaceSavedVariablesFile(root, original, replacement);
    assert.deepEqual(await fs.readFile(path.join(library, "SavedVariables.lua")), replacement);
    assert.deepEqual(await fs.readFile(external), original);
});

test("a dangling link at the generated file cannot create an external target", async t => {
    const { root, outside } = await workspace(t);
    const library = path.join(root, "Editor", "LuaLS");
    await fs.mkdir(library, { recursive: true });
    const missing = path.join(outside, "Missing.lua");
    if (!await linkOrSkip(t, missing, path.join(library, "SavedVariables.lua"), "file")) return;
    await assert.rejects(replaceSavedVariablesFile(root, undefined, Buffer.from(generatedHeader)),
        { code: "UnsafeWorkspacePath" });
    await assert.rejects(fs.lstat(missing), { code: "ENOENT" });
});

test("a folder swapped for a link while a new file is opened receives no bytes", async t => {
    const linkType = process.platform === "win32" ? "junction" : "dir";
    for (const suffix of [".bak", ".tmp"]) {
        const { root, outside } = await workspace(t);
        const library = path.join(root, "Editor", "LuaLS");
        const moved = path.join(root, "Moved");
        const original = Buffer.from(generatedHeader + "Original = nil\n");
        await fs.mkdir(library, { recursive: true });
        await fs.writeFile(path.join(library, "SavedVariables.lua"), original);

        // The swap happens after the folder checks and before the new file is opened.
        const open = fs.open;
        let swapped;
        fs.open = async (file, ...rest) => {
            if (swapped === undefined && String(file).endsWith(suffix)) {
                await fs.rename(library, moved);
                swapped = await linkOrSkip(t, outside, library, linkType);
            }
            return open(file, ...rest);
        };
        try {
            await assert.rejects(() => replaceSavedVariablesFile(root, original, Buffer.from(generatedHeader + "New = nil\n")),
                /symbolic link|changed during synchronization/);
        } finally {
            fs.open = open;
        }
        if (!swapped) return;
        for (const name of await fs.readdir(outside)) {
            assert.equal((await fs.stat(path.join(outside, name))).size, 0, suffix + ": " + name);
        }
        assert.deepEqual(await fs.readFile(path.join(moved, "SavedVariables.lua")), original);
    }
});

test("beforeReplace runs before the backup and right before the rename, and can cancel either", async t => {
    const { root } = await workspace(t);
    const library = path.join(root, "Editor", "LuaLS");
    const first = Buffer.from(generatedHeader + "First = nil\n");
    const second = Buffer.from(generatedHeader + "Second = nil\n");
    await replaceSavedVariablesFile(root, undefined, first);
    const backups = async () => (await fs.readdir(library)).filter(name => name.endsWith(".bak"));

    await assert.rejects(() => replaceSavedVariablesFile(root, first, second,
        { beforeReplace: async () => { throw new Error("unsaved edit"); } }), /unsaved edit/);
    assert.deepEqual(await backups(), []);

    let calls = 0;
    await assert.rejects(() => replaceSavedVariablesFile(root, first, second, {
        beforeReplace: async () => {
            if (++calls === 2) throw new Error("unsaved edit");
        },
    }), /unsaved edit/);
    assert.equal(calls, 2);
    assert.deepEqual((await readSavedVariablesFile(root)).bytes, first);
    // The backup written for the cancelled update is removed, so no <name>.lua.<id>.bak is left behind.
    assert.deepEqual(await backups(), []);
    assert.deepEqual((await fs.readdir(library)).filter(name => name.endsWith(".tmp")), []);

    calls = 0;
    await replaceSavedVariablesFile(root, first, second, { beforeReplace: async () => { calls++; } });
    assert.equal(calls, 2);
    assert.deepEqual((await readSavedVariablesFile(root)).bytes, second);
    assert.deepEqual(await backups(), ["SavedVariables.lua.bak"]);
});

test("an update that stops after the backup is written, before the rename, leaves no backup", async t => {
    const { root } = await workspace(t);
    const library = path.join(root, "Editor", "LuaLS");
    const first = Buffer.from(generatedHeader + "First = nil\n");
    await replaceSavedVariablesFile(root, undefined, first);
    // The file changes on disk after the backup is written, so the check before the staged file fails.
    const changed = Buffer.from(generatedHeader + "Changed = nil\n");
    const open = fs.open;
    let backupWritten = false;
    fs.open = async (file, ...rest) => {
        const handle = await open(file, ...rest);
        if (/\.[0-9a-f-]{36}\.bak$/.test(String(file))) {
            backupWritten = true;
            await fs.writeFile(path.join(library, "SavedVariables.lua"), changed);
        }
        return handle;
    };
    t.after(() => { fs.open = open; });
    await assert.rejects(() => replaceSavedVariablesFile(root, first, Buffer.from(generatedHeader + "Second = nil\n")),
        /changed during synchronization/);
    fs.open = open;
    assert.ok(backupWritten);
    assert.deepEqual((await readSavedVariablesFile(root)).bytes, changed);
    assert.deepEqual((await fs.readdir(library)).sort(), ["SavedVariables.lua"]);
});

test("the last beforeReplace check is the final step before the rename", async t => {
    const { root } = await workspace(t);
    const first = Buffer.from(generatedHeader + "First = nil\n");
    await replaceSavedVariablesFile(root, undefined, first);
    // Record every file-system call, so nothing may wait between the editor check and the rename.
    const log = [];
    const originals = {};
    for (const name of ["lstat", "realpath", "open", "mkdir", "rename", "unlink"]) {
        originals[name] = fs[name];
        fs[name] = (...args) => {
            log.push(name);
            return originals[name](...args);
        };
    }
    let calls = 0;
    try {
        await replaceSavedVariablesFile(root, first, Buffer.from(generatedHeader + "Second = nil\n"), {
            beforeReplace: async () => {
                if (++calls === 2) log.push("check");
            },
        });
    } finally {
        Object.assign(fs, originals);
    }
    assert.equal(calls, 2);
    assert.equal(log[log.indexOf("check") + 1], "rename");
});

// Windows can refuse a rename for a moment while another process holds the file, for example a virus scanner.
function failRenames(t, target, codes) {
    const rename = fs.rename;
    const failures = [...codes];
    let calls = 0;
    t.mock.method(fs, "rename", async (from, to) => {
        if (path.basename(to) === target) {
            calls++;
            const code = failures.shift();
            if (code) throw Object.assign(new Error(code + ": rename refused"), { code });
        }
        return rename(from, to);
    });
    return () => calls;
}

async function generatedEntries(root) {
    return (await fs.readdir(path.join(root, "Editor", "LuaLS"))).sort();
}

test("a rename that Windows refuses for a moment is tried again", async t => {
    const { root } = await workspace(t);
    const first = Buffer.from(generatedHeader + "First = nil\n");
    const second = Buffer.from(generatedHeader + "Second = nil\n");
    await replaceSavedVariablesFile(root, undefined, first);
    const calls = failRenames(t, "SavedVariables.lua", ["EPERM", "EACCES", "EBUSY"]);
    await replaceSavedVariablesFile(root, first, second);
    assert.equal(calls(), 4);
    assert.deepEqual((await readSavedVariablesFile(root)).bytes, second);
    assert.deepEqual(await generatedEntries(root), ["SavedVariables.lua", "SavedVariables.lua.bak"]);
});

test("a rename that keeps failing leaves the file as it was, without a new backup", async t => {
    const { root } = await workspace(t);
    const versions = [1, 2, 3].map(number => Buffer.from(generatedHeader + "Version" + number + " = nil\n"));
    await replaceSavedVariablesFile(root, undefined, versions[0]);
    await replaceSavedVariablesFile(root, versions[0], versions[1]);
    failRenames(t, "SavedVariables.lua", Array(20).fill("EPERM"));
    await assert.rejects(replaceSavedVariablesFile(root, versions[1], versions[2]), { code: "EPERM" });
    assert.deepEqual((await readSavedVariablesFile(root)).bytes, versions[1]);
    assert.deepEqual(await generatedEntries(root), ["SavedVariables.lua", "SavedVariables.lua.bak"]);
    assert.deepEqual(await fs.readFile(path.join(root, "Editor", "LuaLS", "SavedVariables.lua.bak")), versions[0]);
});

test("other rename errors are not tried again", async t => {
    const { root } = await workspace(t);
    const first = Buffer.from(generatedHeader + "First = nil\n");
    await replaceSavedVariablesFile(root, undefined, first);
    const calls = failRenames(t, "SavedVariables.lua", ["EXDEV"]);
    await assert.rejects(replaceSavedVariablesFile(root, first, Buffer.from(generatedHeader + "Second = nil\n")), { code: "EXDEV" });
    assert.equal(calls(), 1);
    assert.deepEqual(await generatedEntries(root), ["SavedVariables.lua"]);
});

test("the backup rename is tried again too", async t => {
    const { root } = await workspace(t);
    const versions = [1, 2, 3].map(number => Buffer.from(generatedHeader + "Version" + number + " = nil\n"));
    await replaceSavedVariablesFile(root, undefined, versions[0]);
    await replaceSavedVariablesFile(root, versions[0], versions[1]);
    failRenames(t, "SavedVariables.lua.bak", ["EPERM", "EPERM"]);
    const replaced = await replaceSavedVariablesFile(root, versions[1], versions[2]);
    assert.equal(path.basename(replaced.backup), "SavedVariables.lua.bak");
    assert.deepEqual(await generatedEntries(root), ["SavedVariables.lua", "SavedVariables.lua.bak"]);
    assert.deepEqual(await fs.readFile(replaced.backup), versions[1]);
});

test("a file changed while a refused rename waits is not replaced on the next try", async t => {
    const { root } = await workspace(t);
    const first = Buffer.from(generatedHeader + "First = nil\n");
    const edited = Buffer.from(generatedHeader + "Edited = nil\n");
    await replaceSavedVariablesFile(root, undefined, first);
    const target = path.join(root, "Editor", "LuaLS", "SavedVariables.lua");
    const rename = fs.rename;
    let refused = false;
    t.mock.method(fs, "rename", async (from, to) => {
        if (path.basename(to) === "SavedVariables.lua" && !refused) {
            refused = true;
            // The file is saved while the rename waits to be tried again.
            await fs.writeFile(target, edited);
            throw Object.assign(new Error("EPERM: rename refused"), { code: "EPERM" });
        }
        return rename(from, to);
    });
    let checks = 0;
    await assert.rejects(replaceSavedVariablesFile(root, first, Buffer.from(generatedHeader + "Second = nil\n"),
        { beforeReplace: async () => { checks++; } }), /changed during synchronization/);
    assert.deepEqual(await fs.readFile(target), edited);
    assert.deepEqual(await generatedEntries(root), ["SavedVariables.lua"]);
    assert.equal(checks, 2);
});

test("beforeReplace runs again before a refused rename is tried again, and can cancel it", async t => {
    const { root } = await workspace(t);
    const first = Buffer.from(generatedHeader + "First = nil\n");
    await replaceSavedVariablesFile(root, undefined, first);
    failRenames(t, "SavedVariables.lua", ["EPERM"]);
    let checks = 0;
    await assert.rejects(replaceSavedVariablesFile(root, first, Buffer.from(generatedHeader + "Second = nil\n"), {
        beforeReplace: async () => {
            if (++checks === 3) throw new Error("edited in the editor");
        },
    }), /edited in the editor/);
    assert.equal(checks, 3);
    assert.deepEqual((await readSavedVariablesFile(root)).bytes, first);
    assert.deepEqual(await generatedEntries(root), ["SavedVariables.lua"]);
});
