// This file is shared with wow-addon-dev. Extension-specific names, settings and the vscode module come from
// the caller, so the same file works in both extensions and in tests.
const path = require("node:path");
const { appendEscaped, escapeInline, findFileReferenceProblems } = require("./xml-references.cjs");

/**
 * Runs only the latest request. Requests within delayMs start one run. A new request aborts the running one,
 * and isCurrent() tells a run whether its result is still wanted. An error goes to onError, so it never becomes
 * an unhandled rejection.
 */
function createLatestRun(run, { delayMs = 200, onError = () => {} } = {}) {
    let timer;
    let controller;
    let revision = 0;
    let disposed = false;
    return {
        schedule() {
            if (disposed) return;
            const requested = ++revision;
            clearTimeout(timer);
            controller?.abort();
            const current = new AbortController();
            controller = current;
            timer = setTimeout(async () => {
                try {
                    await run({
                        signal: current.signal,
                        isCurrent: () => !disposed && requested === revision && !current.signal.aborted,
                    });
                } catch (error) {
                    onError(error);
                } finally {
                    if (controller === current) controller = undefined;
                }
            }, delayMs);
        },
        dispose() {
            disposed = true;
            ++revision;
            clearTimeout(timer);
            controller?.abort();
            controller = undefined;
        },
    };
}

/**
 * Runs requests one at a time. Requests within delayMs start one run, which waits for the previous run to finish.
 * An error goes to onError and does not stop later runs.
 */
function createSerialRun(run, { delayMs = 200, onError = () => {} } = {}) {
    let timer;
    let pending = Promise.resolve();
    let disposed = false;
    return {
        schedule() {
            if (disposed) return;
            clearTimeout(timer);
            timer = setTimeout(() => {
                pending = pending.then(async () => {
                    if (disposed) return;
                    try {
                        await run();
                    } catch (error) {
                        // An error from onError itself must not reject the chain, which would skip every later run.
                        try {
                            onError(error);
                        } catch {
                            // Nothing else can report it.
                        }
                    }
                });
            }, delayMs);
        },
        dispose() {
            disposed = true;
            clearTimeout(timer);
        },
    };
}

/**
 * Runs run() after every earlier run on the same queue ({ pending: Promise }) and returns its result.
 * The watchers of one folder share a queue across settings changes, so the run of a replaced watcher
 * ends before the next one starts. A run whose watcher was replaced before it started is skipped.
 */
function queueRun(queue, run, isCurrent) {
    const next = queue.pending.then(() => isCurrent() ? run() : undefined);
    queue.pending = next.catch(() => {});
    return next;
}

const referenceLabels = { include: "Include", script: "Script", toc: "TOC XML", "toc-lua": "TOC Lua" };

/**
 * True when the two file URIs name the same file the way the platform's file system usually matches names:
 * ignoring upper/lower case on Windows and macOS, exactly elsewhere. A TOC setting can differ in case from
 * the file on disk, while events carry the name on disk.
 */
function isSameFile(uri, other, platform = process.platform) {
    if (uri?.scheme !== "file" || other?.scheme !== "file") return false;
    if (platform === "win32" || platform === "darwin") return uri.fsPath.toLowerCase() === other.fsPath.toLowerCase();
    return uri.fsPath === other.fsPath;
}

/**
 * Checks the selected TOC and its XML files when they change, and shows missing and wrong-case files as diagnostics.
 * options: source (diagnostic source name), settings ({ client, textLocale }), sdk, onStatus, delayMs, findProblems,
 * platform (for tests; how file names are matched).
 */
function watchXmlReferences(vscode, folder, manifest, output, options) {
    const { source, settings = {}, sdk, onStatus = () => {}, delayMs = 200,
        findProblems = findFileReferenceProblems, platform = process.platform } = options;
    const diagnostics = vscode.languages.createDiagnosticCollection("wow-toc-xml-references");
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, "**/*"));
    const manifestName = manifest.path.split("/").pop();
    let warnedMissing = false;

    function diagnostic(range, message, severity, code) {
        const { start, end } = range;
        const item = new vscode.Diagnostic(new vscode.Range(start.line, start.column, end.line, end.column),
            message, severity);
        item.source = source;
        item.code = code;
        return item;
    }

    const runner = createLatestRun(async ({ signal, isCurrent }) => {
        const notes = [];
        try {
            const { missingByFile, wrongCaseByFile = [], parserErrors, truncationMessage, selectionProblem } = await findProblems(folder.uri.fsPath,
                manifestName, sdk, message => notes.push(message), settings, { signal });
            if (!isCurrent()) return;
            warnedMissing = false;
            for (const note of notes) appendEscaped(output, folder.name + ": " + note);
            const entries = missingByFile.map(({ file, missing }) => [vscode.Uri.file(file), missing.map(reference =>
                diagnostic(reference.target.source.range,
                    "Missing " + referenceLabels[reference.kind] + " file: " + escapeInline(reference.target.value),
                    vscode.DiagnosticSeverity.Warning, "WOWTOC001"))]);
            for (const { file, wrongCase } of wrongCaseByFile) {
                const items = wrongCase.map(reference => diagnostic(reference.target.source.range,
                    "Upper/lower case differs in " + referenceLabels[reference.kind] + " file: " + escapeInline(reference.target.value) +
                    " is named " + escapeInline(reference.actual), vscode.DiagnosticSeverity.Warning, "WOWTOC003"));
                const uri = vscode.Uri.file(file);
                const existing = entries.find(([entry]) => entry.toString() === uri.toString());
                if (existing) existing[1].push(...items);
                else entries.push([uri, items]);
            }
            const manifestDiagnostics = parserErrors.map(issue =>
                diagnostic(issue.source.range, issue.message, vscode.DiagnosticSeverity.Error, issue.code));
            // Without this, a TOC that is not checked for the selected client looks like one without problems.
            if (selectionProblem) {
                const start = { line: 0, column: 0 };
                manifestDiagnostics.push(diagnostic({ start, end: start }, selectionProblem + " No file was checked.",
                    vscode.DiagnosticSeverity.Information, "WOWTOC004"));
            }
            if (truncationMessage) {
                const start = { line: 0, column: 0 };
                manifestDiagnostics.push(diagnostic({ start, end: start }, truncationMessage,
                    vscode.DiagnosticSeverity.Warning, "WOWTOC002"));
            }
            if (manifestDiagnostics.length) {
                const existing = entries.find(([uri]) => uri.toString() === manifest.toString());
                if (existing) existing[1].push(...manifestDiagnostics);
                else entries.push([manifest, manifestDiagnostics]);
            }
            const current = new Set(entries.map(([uri]) => uri.toString()));
            diagnostics.forEach(uri => {
                if (!current.has(uri.toString())) entries.push([uri, undefined]);
            });
            diagnostics.set(entries);
            onStatus({ status: "finished",
                warnings: missingByFile.reduce((count, item) => count + item.missing.length, 0) +
                    wrongCaseByFile.reduce((count, item) => count + item.wrongCase.length, 0), notes: notes.length });
        } catch (error) {
            if (!isCurrent()) return;
            diagnostics.clear();
            onStatus({ status: "unavailable" });
            appendEscaped(output, folder.name + ": " + error.message);
            const message = "File reference check failed: " + escapeInline(error.message);
            if (error.code === "MANIFEST_NOT_FOUND") {
                if (!warnedMissing) void vscode.window.showWarningMessage(escapeInline(folder.name) + ": " + message);
                warnedMissing = true;
            } else {
                warnedMissing = false;
                const start = { line: 0, column: 0 };
                diagnostics.set([[manifest, [diagnostic({ start, end: start }, message,
                    vscode.DiagnosticSeverity.Error, "WOWTOC005")]]]);
            }
        }
    }, { delayMs, onError: error => appendEscaped(output, folder.name + ": " + error.message) });

    function schedule() {
        onStatus({ status: "checking" });
        runner.schedule();
    }

    // The path of uri inside the folder, or undefined when it is the folder itself or outside it.
    function inFolder(uri) {
        if (uri?.scheme !== "file") return undefined;
        const relative = path.relative(folder.uri.fsPath, uri.fsPath);
        if (!relative || relative === ".." || path.isAbsolute(relative) || relative.startsWith(".." + path.sep)) return undefined;
        return relative;
    }

    function sourceChanged(uri) {
        const relative = inFolder(uri);
        if (relative && (isSameFile(uri, manifest, platform) || /\.xml$/i.test(relative))) schedule();
    }

    // A file or folder that appears or goes away can resolve or break a reference, whatever its name: folder
    // names such as LibDataBroker-1.1 have dots too. Editor/LuaLS holds the generated editor files and their
    // temporary and backup files, which no TOC or XML loads, so writing them does not start a check.
    const generatedFolder = path.join("Editor", "LuaLS");
    function fileAddedOrRemoved(uri) {
        const relative = inFolder(uri);
        if (!relative) return;
        const folded = platform === "win32" || platform === "darwin" ? relative.toLowerCase() : relative;
        const generated = platform === "win32" || platform === "darwin" ? generatedFolder.toLowerCase() : generatedFolder;
        if (folded.startsWith(generated + path.sep)) return;
        // No TOC or XML file loads from .git or node_modules, and git writes there on every command.
        if (relative.split(path.sep).some(part => /^(?:\.git|node_modules)$/i.test(part))) return;
        schedule();
    }

    const events = [
        watcher.onDidCreate(fileAddedOrRemoved),
        watcher.onDidDelete(fileAddedOrRemoved),
        watcher.onDidChange(sourceChanged),
        vscode.workspace.onDidSaveTextDocument(document => sourceChanged(document.uri)),
    ];
    schedule();
    return {
        dispose() {
            runner.dispose();
            for (const event of events) event.dispose();
            watcher.dispose();
            diagnostics.dispose();
        },
    };
}

module.exports = { createLatestRun, createSerialRun, isSameFile, queueRun, watchXmlReferences };
