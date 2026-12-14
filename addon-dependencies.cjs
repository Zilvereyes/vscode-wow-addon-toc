const { constants } = require("node:fs");
const fs = require("node:fs/promises");
const path = require("node:path");
const { clientTocSuffixes } = require("./toc-client.cjs");
const { countLines, estimateTocItems, defaultSecurityLimits, foldCase } = require("./xml-references.cjs");

// This file is shared with wow-addon-dev. It finds the folders of an AddOn's dependencies, which the client
// loads before the AddOn. A dependency is looked up as a folder next to the AddOn folder, as in Interface/AddOns.

// More dependencies than this are left out with a note.
const maxDependencies = 50;
// A TOC name is a folder name. Anything that could leave the AddOns folder is refused.
const folderName = /^[^\\/:*?"<>|\x00-\x1f]+$/;

function abortError(message) {
    const error = new Error(message);
    error.name = "AbortError";
    return error;
}

function checkCancellation(signal, isCancelled) {
    if (signal?.aborted || isCancelled()) throw abortError("Dependency lookup cancelled.");
}

async function listNames(folder) {
    try {
        return await fs.readdir(folder);
    } catch {
        return undefined;
    }
}

// The name as written, or the only name that matches when case is ignored, as on Windows and macOS.
// Only A-Z are folded, as in the reference check and the SDK's file-references package. Without such a match,
// unlisted is true and the name as written is returned, so that the file system's own lookup decides, as the
// reference check does: Windows also ignores the case of other letters, such as Ä and ä.
function pickName(names, wanted) {
    if (names.includes(wanted)) return { name: wanted };
    const folded = foldCase(wanted);
    const matches = names.filter(name => foldCase(name) === folded);
    if (matches.length === 1) return { name: matches[0] };
    if (matches.length > 1) return { ambiguous: true };
    return { name: wanted, unlisted: true };
}

async function isFile(file) {
    return (await fs.stat(file).catch(() => undefined))?.isFile() ?? false;
}

// Required names first. A name listed as both is required. Blizzard_ AddOns are part of the client.
function dependencyNames({ required = [], optional = [] } = {}, ownName, notes) {
    const list = [];
    const seen = new Set([foldCase(ownName)]);
    for (const [names, isRequired] of [[required, true], [optional, false]]) {
        for (const raw of names) {
            const name = String(raw).trim();
            const folded = foldCase(name);
            if (!name || seen.has(folded) || /^blizzard_/.test(folded)) continue;
            seen.add(folded);
            if (!folderName.test(name) || name === "." || name === "..") {
                notes.push(name + ": not a folder name, so this dependency is not looked up.");
                continue;
            }
            if (list.length === maxDependencies) {
                notes.push("Only the first " + maxDependencies + " dependencies are looked up.");
                return list;
            }
            list.push({ name, required: isRequired });
        }
    }
    return list;
}

/**
 * Finds the dependency folders next to directory.
 * names: { required, optional } from the TOC; settings: { client } selects each dependency's TOC.
 * Returns { found: [{ name, folder, manifest, required, ambiguousManifest }], missing: [name], notes }.
 * ambiguousManifest names the TOC when more than one file matches it once case is ignored; manifest is then undefined.
 * A missing optional dependency is normal and is not noted. manifest is undefined when the folder has no
 * TOC for the client. options.checkTime, if given, runs after each folder access and can throw to stop.
 */
async function findAddonDependencies(directory, names, settings = {}, options = {}) {
    const { signal, isCancelled = () => false, checkTime = () => {} } = options;
    const notes = [];
    const found = [];
    const missing = [];
    const absolute = path.resolve(directory);
    const list = dependencyNames(names, path.basename(absolute), notes);
    if (!list.length) return { found, missing, notes };
    checkCancellation(signal, isCancelled);
    const parent = path.dirname(absolute);
    const siblings = await listNames(parent);
    checkTime();
    if (!siblings) notes.push("The folder that holds the AddOn cannot be listed, so no dependency was found.");
    const suffixes = clientTocSuffixes(settings.client);
    for (const dependency of list) {
        checkCancellation(signal, isCancelled);
        const match = siblings ? pickName(siblings, dependency.name) : {};
        const folder = match.name && path.join(parent, match.name);
        // A dependency folder may be a link, as developers often link libraries into Interface/AddOns. Unlike
        // a path inside the add-on, it is followed: the dependency is checked as the folder it leads to.
        const stat = folder && await fs.stat(folder).catch(() => undefined);
        checkTime();
        if (!stat?.isDirectory()) {
            if (!dependency.required) continue;
            missing.push(dependency.name);
            if (siblings) {
                notes.push(dependency.name + (match.ambiguous
                    ? ": more than one folder matches this required dependency when case is ignored."
                    : ": required dependency not found next to the AddOn."));
            }
            continue;
        }
        const files = await listNames(folder) ?? [];
        checkTime();
        let manifest;
        let ambiguousManifest;
        // Installed AddOns also use "-" before the suffix, such as Lib-Classic.toc.
        const bases = suffixes.flatMap(suffix => [match.name + "_" + suffix, match.name + "-" + suffix]);
        for (const base of [...bases, match.name]) {
            const toc = pickName(files, base + ".toc");
            if (toc.unlisted) {
                const exists = await isFile(path.join(folder, toc.name));
                checkTime();
                if (!exists) continue;
            }
            if (toc.name || toc.ambiguous) {
                manifest = toc.name;
                // Several TOCs match this name when case is ignored, so which one the client reads is not known.
                if (toc.ambiguous) ambiguousManifest = base + ".toc";
                break;
            }
        }
        const item = { name: match.name, folder, manifest, required: dependency.required };
        if (ambiguousManifest) item.ambiguousManifest = ambiguousManifest;
        found.push(item);
    }
    return { found, missing, notes };
}

// Invalid UTF-8 is refused rather than replaced, as the reference check refuses it.
const decoder = new TextDecoder("utf-8", { fatal: true });

// Reads at most maxBytes of the file and refuses a larger one, also when it grows while it is read. A path
// that is not a regular file, such as a named pipe, is refused before it is opened, and opened without
// waiting in case it is swapped for one; checkTime runs after the check and between reads.
async function readTocText(file, manifestName, maxBytes, checkTime) {
    if (!(await fs.stat(file)).isFile()) throw new Error(manifestName + " is not a file.");
    checkTime();
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
        if (!(await handle.stat()).isFile()) throw new Error(manifestName + " is not a file.");
        const chunks = [];
        let length = 0;
        const buffer = Buffer.alloc(64 * 1024);
        for (;;) {
            checkTime();
            const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, maxBytes - length + 1), null);
            if (!bytesRead) break;
            length += bytesRead;
            if (length > maxBytes) throw new Error(manifestName + " is larger than " + maxBytes + " bytes.");
            chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
        }
        try {
            return decoder.decode(Buffer.concat(chunks, length));
        } catch (error) {
            // The decoder's own message does not say which file.
            if (error.code !== "ERR_ENCODING_INVALID_ENCODED_DATA") throw error;
            throw Object.assign(new Error(manifestName + " is not valid UTF-8."), { code: error.code });
        }
    } finally {
        await handle.close();
    }
}

/**
 * Reads manifestName in directory and finds its dependencies. The TOC is read under the reference check's
 * limits (options.limits overrides them) and decoding, so the lookup accepts the TOCs that check accepts.
 * Throws when the TOC cannot be read, exceeds a limit or has errors.
 */
async function readAddonDependencies(directory, manifestName, sdk, settings = {}, options = {}) {
    const limits = { ...defaultSecurityLimits, ...options.limits };
    const started = Date.now();
    const checkDeadline = () => {
        if (Date.now() - started >= limits.maxElapsedMs) {
            throw new Error("Dependency lookup stopped after " + limits.maxElapsedMs + " ms.");
        }
    };
    const checkTime = () => {
        checkCancellation(options.signal, options.isCancelled ?? (() => false));
        checkDeadline();
    };
    const file = path.join(directory, manifestName);
    // One TOC is read, so the total-byte limit bounds it as well.
    const text = await readTocText(file, manifestName, Math.min(limits.maxFileBytes, limits.maxTotalBytes), checkTime);
    // Bound the parser's input before it runs, because it builds its whole output at once.
    if (countLines(text) > limits.maxTocLines) {
        throw new Error(manifestName + " has more than " + limits.maxTocLines + " lines.");
    }
    const tooManyEntries = () => new Error(manifestName + " has more than " + limits.maxParserItems + " entries.");
    if (estimateTocItems(text) > limits.maxParserItems) throw tooManyEntries();
    checkTime();
    const { metadata, diagnostics } = sdk.parseToc(text, file);
    // Parsing runs at once, so the time it took is checked before the lookup goes on.
    checkTime();
    if (diagnostics.length + metadata.fileEntries.length + metadata.savedVariableDeclarations.length >
        limits.maxParserItems) throw tooManyEntries();
    if (diagnostics.some(issue => issue.severity === "error")) throw new Error(manifestName + " contains errors.");
    return findAddonDependencies(directory,
        { required: metadata.dependencies, optional: metadata.optionalDependencies }, settings,
        { ...options, checkTime: checkDeadline });
}

module.exports = { findAddonDependencies, maxDependencies, readAddonDependencies };
