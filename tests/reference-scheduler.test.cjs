const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { createLatestRun, createSerialRun, isSameFile, queueRun, watchXmlReferences } = require("../reference-scheduler.cjs");

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function gate() {
    let open;
    const promise = new Promise(resolve => { open = resolve; });
    return { promise, open };
}

async function until(check, label) {
    for (let attempt = 0; attempt < 200; attempt++) {
        if (check()) return;
        await wait(5);
    }
    throw new Error("Timed out waiting for " + label);
}

test("the shared scheduler contains no extension names", async () => {
    const source = await fs.readFile(path.join(__dirname, "../reference-scheduler.cjs"), "utf8");
    for (const name of ["wowToc", "wowAddon", "Zilvereyes WoW TOC", "WoW AddOn Development", "require(\"vscode\")"]) {
        assert.ok(!source.includes(name), name);
    }
});

test("the latest run aborts and replaces the previous one", async () => {
    const runs = [];
    const gates = [gate(), gate()];
    const runner = createLatestRun(async context => {
        runs.push(context);
        await gates[runs.length - 1].promise;
    }, { delayMs: 5 });
    runner.schedule();
    runner.schedule();
    await until(() => runs.length === 1, "first run");
    await wait(20);
    assert.equal(runs.length, 1, "requests within the delay start one run");

    runner.schedule();
    assert.equal(runs[0].signal.aborted, true);
    assert.equal(runs[0].isCurrent(), false);
    await until(() => runs.length === 2, "second run");
    assert.equal(runs[1].isCurrent(), true);
    gates[0].open();
    gates[1].open();

    runner.dispose();
    assert.equal(runs[1].signal.aborted, true);
    assert.equal(runs[1].isCurrent(), false);
    runner.schedule();
    await wait(20);
    assert.equal(runs.length, 2, "a disposed runner starts nothing");
});

test("disposing cancels a run that has not started", async () => {
    let started = 0;
    const runner = createLatestRun(async () => { ++started; }, { delayMs: 5 });
    runner.schedule();
    runner.dispose();
    await wait(20);
    assert.equal(started, 0);
});

test("serial runs never overlap and survive errors", async () => {
    const events = [];
    const errors = [];
    const first = gate();
    let count = 0;
    const runner = createSerialRun(async () => {
        const index = ++count;
        events.push("start " + index);
        if (index === 1) await first.promise;
        if (index === 2) throw new Error("second failed");
        events.push("end " + index);
    }, { delayMs: 5, onError: error => errors.push(error.message) });
    runner.schedule();
    await until(() => events.length === 1, "first run");
    runner.schedule();
    await wait(20);
    assert.deepEqual(events, ["start 1"], "the second run waits for the first");
    first.open();
    await until(() => events.length === 3, "second run");
    assert.deepEqual(errors, ["second failed"]);
    runner.schedule();
    await until(() => events.length === 5, "third run");
    assert.deepEqual(events, ["start 1", "end 1", "start 2", "start 3", "end 3"]);

    runner.schedule();
    runner.dispose();
    await wait(20);
    assert.equal(count, 3, "a disposed runner starts nothing");
});

function fakeVscode() {
    const disposables = [];
    const disposable = () => {
        const item = { disposed: false, dispose() { item.disposed = true; } };
        disposables.push(item);
        return item;
    };
    const listeners = { create: [], delete: [], change: [], save: [] };
    const on = name => listener => (listeners[name].push(listener), disposable());
    const uri = file => ({ scheme: "file", fsPath: file, path: file.replace(/\\/g, "/"), toString: () => "file://" + file });
    const collection = { entries: new Map(), cleared: 0, disposed: false,
        set(entries) {
            for (const [key, value] of entries) {
                if (value) collection.entries.set(key.toString(), value);
                else collection.entries.delete(key.toString());
            }
        },
        clear() { collection.entries.clear(); ++collection.cleared; },
        forEach(callback) { for (const key of collection.entries.keys()) callback({ toString: () => key }); },
        dispose() { collection.disposed = true; },
    };
    const watcher = { disposed: false, onDidCreate: on("create"), onDidDelete: on("delete"), onDidChange: on("change"),
        dispose() { watcher.disposed = true; } };
    return {
        listeners, collection, watcher, disposables, uri,
        vscode: {
            Uri: { file: uri },
            Range: class { constructor(...args) { this.args = args; } },
            Diagnostic: class { constructor(range, message, severity) { Object.assign(this, { range, message, severity }); } },
            DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
            RelativePattern: class { constructor(base, pattern) { Object.assign(this, { base, pattern }); } },
            languages: { createDiagnosticCollection: () => collection },
            workspace: { createFileSystemWatcher: () => watcher, onDidSaveTextDocument: on("save") },
        },
    };
}

test("reference diagnostics use the caller's names and show truncation", async () => {
    const fake = fakeVscode();
    const root = path.resolve("/addon");
    const folder = { name: "Demo", uri: fake.uri(root) };
    const manifest = fake.uri(path.join(root, "Demo.toc"));
    const output = [];
    const statuses = [];
    const range = { start: { line: 1, column: 2 }, end: { line: 1, column: 9 } };
    const calls = [];
    const findProblems = async (directory, manifestName, sdk, report, settings, options) => {
        calls.push({ directory, manifestName, sdk, settings, options });
        report("a note");
        // A note can name a file or dependency, which could hold direction controls too.
        report("Lib‮aux.lua: required dependency not found next to the AddOn.");
        return {
            // A path with direction controls could make a warning seem to name another file.
            missingByFile: [{ file: path.join(root, "Root.xml"), missing: [{ kind: "script", target: { value: "A\u202Egol.lua", source: { range } } }] }],
            wrongCaseByFile: [
                { file: path.join(root, "Root.xml"), wrongCase: [{ kind: "include", target: { value: "b.xml", source: { range } }, actual: "B\u2066.xml" }] },
                { file: path.join(root, "Demo.toc"), wrongCase: [{ kind: "toc-lua", target: { value: "c.lua", source: { range } }, actual: "C.lua" }] },
            ],
            parserErrors: [{ code: "TOC0001", message: "bad line", source: { range } }],
            truncationMessage: "Reference check stopped after 1 file references.",
        };
    };
    const watch = watchXmlReferences(fake.vscode, folder, manifest, { appendLine: line => output.push(line) }, {
        source: "Test Source", settings: { client: "classic" }, sdk: "sdk", onStatus: status => statuses.push(status),
        delayMs: 5, findProblems,
    });
    await until(() => statuses.length === 2, "first check");
    assert.deepEqual(calls.map(call => [call.directory, call.manifestName, call.sdk, call.settings.client]),
        [[root, "Demo.toc", "sdk", "classic"]]);
    assert.deepEqual(statuses, [{ status: "checking" }, { status: "finished", warnings: 3, notes: 2 }]);
    assert.deepEqual(output, ["Demo: a note", "Demo: Lib\\u202Eaux.lua: required dependency not found next to the AddOn."]);
    const xml = fake.collection.entries.get(fake.uri(path.join(root, "Root.xml")).toString());
    assert.deepEqual(xml.map(item => [item.source, item.code, item.message]),
        [["Test Source", "WOWTOC001", "Missing Script file: A\\u202Egol.lua"],
            ["Test Source", "WOWTOC003", "Upper/lower case differs in Include file: b.xml is named B\\u2066.xml"]]);
    const toc = fake.collection.entries.get(manifest.toString());
    assert.deepEqual(toc.map(item => [item.source, item.code, item.message]), [
        ["Test Source", "WOWTOC003", "Upper/lower case differs in TOC Lua file: c.lua is named C.lua"],
        ["Test Source", "TOC0001", "bad line"],
        ["Test Source", "WOWTOC002", "Reference check stopped after 1 file references."],
    ]);

    watch.dispose();
    assert.equal(fake.collection.disposed, true);
    assert.equal(fake.watcher.disposed, true);
    assert.ok(fake.disposables.every(item => item.disposed));
});

test("a TOC that is not checked for the selected client gets a diagnostic that says why", async () => {
    const fake = fakeVscode();
    const root = path.resolve("/addon");
    const folder = { name: "Demo", uri: fake.uri(root) };
    const manifest = fake.uri(path.join(root, "Demo.toc"));
    const statuses = [];
    const watch = watchXmlReferences(fake.vscode, folder, manifest, { appendLine() {} }, {
        source: "Test Source", sdk: "sdk", onStatus: status => statuses.push(status), delayMs: 5,
        findProblems: async () => ({ missingByFile: [], parserErrors: [], selectionProblem: "The TOC loads only for some game types." }),
    });
    await until(() => statuses.length === 2, "check");
    const toc = fake.collection.entries.get(manifest.toString());
    assert.deepEqual(toc.map(item => [item.code, item.severity, item.message]),
        [["WOWTOC004", 2, "The TOC loads only for some game types. No file was checked."]]);
    watch.dispose();
});

test("a stale reference check is dropped and a current failure is reported on the TOC", async () => {
    const fake = fakeVscode();
    const root = path.resolve("/addon");
    const folder = { name: "Demo", uri: fake.uri(root) };
    const manifest = fake.uri(path.join(root, "Demo.toc"));
    const output = [];
    const statuses = [];
    const slow = gate();
    let call = 0;
    const findProblems = async (directory, manifestName, sdk, report, settings, { signal }) => {
        const index = ++call;
        if (index === 1) {
            await slow.promise;
            return { missingByFile: [{ file: path.join(root, "Stale.xml"), missing: [] }], parserErrors: [] };
        }
        if (index === 2) return { missingByFile: [], parserErrors: [] };
        assert.equal(signal.aborted, false);
        throw new Error("read⁦ failed");
    };
    const watch = watchXmlReferences(fake.vscode, folder, manifest, { appendLine: line => output.push(line) }, {
        source: "Test Source", sdk: "sdk", onStatus: status => statuses.push(status.status), delayMs: 5, findProblems,
    });
    await until(() => call === 1, "first check");
    fake.listeners.change[0](fake.uri(path.join(root, "Ignored.lua")));
    fake.listeners.change[0](fake.uri(path.join(root, "Other.xml")));
    await until(() => call === 2, "second check");
    slow.open();
    await until(() => statuses.at(-1) === "finished", "second result");
    await wait(20);
    assert.equal(fake.collection.entries.size, 0, "the stale first result is dropped");
    assert.deepEqual(statuses, ["checking", "checking", "finished"]);

    fake.listeners.save[0]({ uri: manifest });
    await until(() => statuses.at(-1) === "unavailable", "failed check");
    const [failure] = fake.collection.entries.get(manifest.toString());
    assert.deepEqual([failure.source, failure.code, failure.severity, failure.message],
        ["Test Source", "WOWTOC005", fake.vscode.DiagnosticSeverity.Error, "File reference check failed: read\\u2066 failed"]);
    assert.deepEqual(output, ["Demo: read\\u2066 failed"]);
    watch.dispose();
});

test("a missing TOC warns once, an invalid TOC shows an error, and a successful check clears it", async t => {
    const fake = fakeVscode();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-watch-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const manifest = fake.uri(path.join(root, "Demo.toc"));
    const warnings = [];
    fake.vscode.window = { showWarningMessage: message => warnings.push(message) };
    const statuses = [];
    const watch = watchXmlReferences(fake.vscode, { name: "Demo", uri: fake.uri(root) }, manifest, { appendLine() {} }, {
        source: "Test Source", sdk: require("../dist/sdk.cjs"), delayMs: 5,
        onStatus: ({ status }) => { if (status !== "checking") statuses.push(status); },
    });
    t.after(() => watch.dispose());
    const recheck = () => fake.listeners.save[0]({ uri: manifest });
    await until(() => statuses.length === 1, "missing TOC");
    recheck();
    await until(() => statuses.length === 2, "still missing");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Demo\.toc was not found/);
    assert.equal(fake.collection.entries.size, 0);

    await fs.writeFile(manifest.fsPath, Buffer.from([0xff]));
    recheck();
    await until(() => statuses.length === 3, "invalid encoding");
    const [error] = fake.collection.entries.get(manifest.toString());
    assert.equal(error.code, "WOWTOC005");
    assert.match(error.message, /Demo\.toc is not valid UTF-8/);

    await fs.writeFile(manifest.fsPath, "## Title: Demo\n");
    recheck();
    await until(() => statuses.length === 4, "repaired TOC");
    assert.deepEqual(statuses, ["unavailable", "unavailable", "unavailable", "finished"]);
    assert.equal(fake.collection.entries.size, 0);

    await fs.unlink(manifest.fsPath);
    fake.listeners.delete[0](manifest);
    await until(() => statuses.length === 5, "TOC deleted again");
    assert.equal(warnings.length, 2);
});

test("files are matched the way the platform's file system matches names", () => {
    const uri = file => ({ scheme: "file", fsPath: file });
    const toc = uri(path.join("/addon", "MyAddon.toc"));
    for (const platform of ["win32", "darwin"]) {
        assert.equal(isSameFile(uri(path.join("/addon", "myaddon.TOC")), toc, platform), true, platform);
    }
    assert.equal(isSameFile(uri(path.join("/addon", "myaddon.toc")), toc, "linux"), false);
    assert.equal(isSameFile(uri(path.join("/addon", "MyAddon.toc")), toc, "linux"), true);
    assert.equal(isSameFile(uri(path.join("/addon", "Other.toc")), toc, "win32"), false);
    assert.equal(isSameFile({ scheme: "untitled", fsPath: toc.fsPath }, toc, "win32"), false);
});

test("a TOC event whose upper/lower case differs from the setting starts a check where names ignore case", async () => {
    for (const [platform, expected] of [["win32", 2], ["linux", 1]]) {
        const fake = fakeVscode();
        const root = path.resolve("/addon");
        const folder = { name: "Demo", uri: fake.uri(root) };
        // The setting says demo.toc; the file on disk, and so the events, say Demo.toc.
        const manifest = fake.uri(path.join(root, "demo.toc"));
        let calls = 0;
        const watch = watchXmlReferences(fake.vscode, folder, manifest, { appendLine() {} }, {
            source: "Test", sdk: "sdk", delayMs: 5, platform,
            findProblems: async () => (++calls, { missingByFile: [], parserErrors: [] }),
        });
        await until(() => calls === 1, "first check");
        fake.listeners.change[0](fake.uri(path.join(root, "Demo.toc")));
        await wait(40);
        assert.equal(calls, expected, platform);
        watch.dispose();
    }
});

test("files written in Editor/LuaLS do not start a check, but other files and folders do", async () => {
    for (const platform of ["win32", "linux"]) {
        const fake = fakeVscode();
        const root = path.resolve("/addon");
        const folder = { name: "Demo", uri: fake.uri(root) };
        let calls = 0;
        const watch = watchXmlReferences(fake.vscode, folder, fake.uri(path.join(root, "Demo.toc")), { appendLine() {} }, {
            source: "Test", sdk: "sdk", delayMs: 5, platform,
            findProblems: async () => (++calls, { missingByFile: [], parserErrors: [] }),
        });
        await until(() => calls === 1, "first check");
        const generated = path.join(root, platform === "win32" ? "editor" : "Editor", "LuaLS");
        for (const name of ["AddOnGlobals.lua", ".AddOnGlobals.lua.1234.tmp", "AddOnGlobals.lua.bak"]) {
            fake.listeners.create[0](fake.uri(path.join(generated, name)));
            fake.listeners.delete[0](fake.uri(path.join(generated, name)));
        }
        // Outside the folder, and the folder itself.
        fake.listeners.create[0](fake.uri(path.resolve("/elsewhere/Core.lua")));
        fake.listeners.delete[0](fake.uri(root));
        await wait(40);
        assert.equal(calls, 1, platform);
        // A library folder whose name has a dot, and a file next to the TOC.
        fake.listeners.create[0](fake.uri(path.join(root, "Libs", "LibDataBroker-1.1")));
        await until(() => calls === 2, "check after a new folder");
        fake.listeners.delete[0](fake.uri(path.join(root, "Core.lua")));
        await until(() => calls === 3, "check after a removed file");
        watch.dispose();
    }
});

test("an error thrown by a latest run goes to onError instead of becoming an unhandled rejection", async () => {
    const errors = [];
    const runner = createLatestRun(async () => { throw new Error("broken"); }, { delayMs: 5, onError: error => errors.push(error.message) });
    runner.schedule();
    await until(() => errors.length === 1, "onError");
    assert.deepEqual(errors, ["broken"]);
    runner.dispose();
});

test("runs on one queue do not overlap, and a run whose watcher was replaced is skipped", async () => {
    const queue = { pending: Promise.resolve() };
    const order = [];
    const slow = gate();
    let oldCurrent = true;
    const first = queueRun(queue, async () => { order.push("old start"); await slow.promise; order.push("old end"); }, () => oldCurrent);
    const skipped = queueRun(queue, async () => order.push("old again"), () => oldCurrent);
    // The watcher is replaced while its first run is still writing.
    await until(() => order.length === 1, "the first run to start");
    oldCurrent = false;
    const next = queueRun(queue, async () => { order.push("new"); return "written"; }, () => true);
    await wait(20);
    assert.deepEqual(order, ["old start"]);
    slow.open();
    await first;
    assert.equal(await skipped, undefined);
    assert.equal(await next, "written");
    assert.deepEqual(order, ["old start", "old end", "new"]);
});

test("a failed run does not stop the queue, and its caller sees the error", async () => {
    const queue = { pending: Promise.resolve() };
    const failed = queueRun(queue, async () => { throw new Error("changed"); }, () => true);
    const next = queueRun(queue, async () => "ok", () => true);
    await assert.rejects(failed, /changed/);
    assert.equal(await next, "ok");
});

test("a serial run survives an error from onError itself", async () => {
    let count = 0;
    const runner = createSerialRun(async () => {
        if (++count === 1) throw new Error("first failed");
    }, { delayMs: 5, onError: () => { throw new Error("reporting failed"); } });
    runner.schedule();
    await until(() => count === 1, "first run");
    runner.schedule();
    await until(() => count === 2, "second run after the failed report");
    runner.dispose();
});

test("paths in .git and node_modules start no check when they are created or deleted", async () => {
    const fake = fakeVscode();
    const root = path.resolve("/addon");
    const folder = { name: "Demo", uri: fake.uri(root) };
    const manifest = fake.uri(path.join(root, "Demo.toc"));
    let calls = 0;
    const findProblems = async () => { ++calls; return { missingByFile: [], parserErrors: [] }; };
    const watch = watchXmlReferences(fake.vscode, folder, manifest, { appendLine() {} },
        { source: "Test Source", sdk: "sdk", delayMs: 5, findProblems });
    await until(() => calls === 1, "first check");
    const event = (kind, ...parts) => fake.listeners[kind][0](fake.uri(path.join(root, ...parts)));
    event("create", ".git", "index.lock");
    event("delete", ".git", "refs", "heads", "main");
    event("create", "node_modules", "package", "lib");
    event("create", "Libs", "Node_Modules", "x.lua");
    await wait(30);
    assert.equal(calls, 1, "ignored paths start no check");
    // A folder named like .gitignore or with dots, such as LibDataBroker-1.1, still does.
    for (const [kind, ...parts] of [["create", ".gitignore"], ["delete", "Libs", "LibDataBroker-1.1"], ["create", "Core.lua"]]) {
        const before = calls;
        event(kind, ...parts);
        await until(() => calls === before + 1, parts.join("/"));
    }
    watch.dispose();
});
