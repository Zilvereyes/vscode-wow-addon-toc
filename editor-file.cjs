const path = require("node:path");
const { TextDecoder, TextEncoder } = require("node:util");
const { readGeneratedFile, replaceGeneratedFile } = require("./saved-variables-file.cjs");

// This file is shared with wow-addon-dev. It writes a generated file in Editor/LuaLS without losing
// a hand-written file or an edit that is open in the editor.

const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

function changed() {
    return new Error("The generated editor file changed during synchronization.");
}

function unsavedChanges(filename) {
    return new Error("Editor/LuaLS/" + filename + " has unsaved changes in the editor, so it was not updated.");
}

/**
 * Returns true when the file was written, false when it already held text.
 * isCurrent() is checked again right before the file is written, so a run that is no longer wanted writes nothing.
 */
async function syncGeneratedFile(vscode, folder, filename, header, text, { isCurrent = () => true } = {}) {
    const stale = () => {
        if (!isCurrent()) throw Object.assign(new Error("A newer update replaced this one."), { name: "AbortError" });
    };
    stale();
    if (folder.uri.scheme !== "file") throw new Error("Editor files can only be generated in a local file workspace.");
    const current = await readGeneratedFile(folder.uri.fsPath, filename);
    const previousBytes = current.bytes;
    const previous = previousBytes === undefined ? undefined : decoder.decode(previousBytes);
    const normalized = previous?.replace(/\r\n/g, "\n");
    if (normalized === text) return false;
    if (normalized !== undefined && !normalized.startsWith(header)) {
        throw new Error("Editor/LuaLS/" + filename + " already contains a hand-written file.");
    }
    const target = vscode.Uri.joinPath(folder.uri, "Editor", "LuaLS", filename);
    // Only a document that is already open can hold an edit. The file is not opened to check it, because
    // opening it announces it to language servers such as LuaLS; it is opened only after it was replaced.
    const openDocument = () => vscode.workspace.textDocuments.find(document =>
        document.uri.scheme === "file" && path.relative(document.uri.fsPath, target.fsPath) === "");
    if (previous === undefined) {
        // An open editor may hold unsaved text for a file that was deleted on disk. That text wins.
        const unsaved = () => openDocument()?.isDirty;
        if (unsaved()) throw unsavedChanges(filename);
        await replaceGeneratedFile(folder.uri.fsPath, filename, undefined, encoder.encode(text), {
            beforeReplace: async () => {
                stale();
                if (unsaved()) throw unsavedChanges(filename);
            },
        });
        return true;
    }
    // Unsaved changes in an editor win. A document without them may still show the text before the last
    // update, because VS Code reloads it from disk a moment later, so the file on disk is what is compared.
    let document = openDocument();
    let version = document?.version;
    // A new version of the document is either VS Code reloading the file as it was read, which is fine,
    // or an edit, saved or not, which stops the update. A document opened during the update must show the
    // file as it was read, and one closed during it holds no edit.
    const check = () => {
        const current = openDocument();
        if (!current) {
            document = undefined;
            return;
        }
        if (current.isDirty) throw unsavedChanges(filename);
        if (current === document && current.version === version) return;
        if (current.getText().replace(/\r\n/g, "\n") !== normalized) throw changed();
        document = current;
        version = current.version;
    };
    check();
    const disk = (await readGeneratedFile(folder.uri.fsPath, filename)).bytes;
    check();
    if (!disk || !Buffer.from(disk).equals(previousBytes)) throw changed();
    // Checked again by the writer before the backup and right before the rename,
    // so an edit made while the files are written is not lost.
    const beforeReplace = async () => {
        stale();
        check();
    };
    await replaceGeneratedFile(folder.uri.fsPath, filename, previousBytes, encoder.encode(text), { beforeReplace });
    // LuaLS watches the disk itself, and takes the rename that replaces the file for a new file. As it already
    // knows a file at that path, it keeps the old text (LuaLS 3.19: "Skip loaded file"). Opening the document
    // sends LuaLS the new text. A document that is already open is reloaded by VS Code, which does the same.
    if (!openDocument()) {
        try {
            await vscode.workspace.openTextDocument(target);
        } catch {
            // The file was written. Only the language servers' copy may stay out of date until it changes again.
        }
    }
    return true;
}

module.exports = { syncGeneratedFile };
