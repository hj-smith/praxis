"use strict";
const { trustedSender } = require("./chatgpt-ipc.cjs");

const properties = {
	file: ["openFile", "multiSelections"],
	folder: ["openDirectory"],
};

/** Native dialogs return path references without reading the selected contents. */
async function pickAttachmentPath(event, mode, { BrowserWindow, dialog, trustedAppWindows, origin }) {
	const win = BrowserWindow.fromWebContents(event.sender);
	if (!trustedAppWindows.has(win) || !trustedSender(event, origin, BrowserWindow)) throw new Error("Untrusted desktop request.");
	if (mode !== "folder" && mode !== "file") throw new Error("Unsupported attachment picker mode.");
	const result = await dialog.showOpenDialog(win, { properties: properties[mode] });
	if (mode === "file") return result.canceled ? [] : result.filePaths;
	return result.canceled ? null : result.filePaths[0] ?? null;
}

module.exports = { pickAttachmentPath };
