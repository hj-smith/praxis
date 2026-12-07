// electron-builder afterPack hook — mac only.
//
// WHY (owner ruling 2026-10-13): mac.icon is the Icon Composer document
// (build/icon.icon); actool compiles it into Assets.car (the macOS 26
// Liquid Glass render) PLUS a backwards-compat icns — but actool's
// fallback icns caps at 256px (known actool behavior), which looks soft
// at Finder/Launchpad sizes on pre-Tahoe macOS. This hook swaps in the
// hand-packed full-res build/icon.icns (all 10 entries, 16→1024, packed
// via iconutil from the design's PNG exports) AFTER packaging and BEFORE
// signing, so:
//
//   macOS 26+  → Assets.car (CFBundleIconName) — true layered glass icon;
//   older mac  → icon.icns (CFBundleIconFile) — today's full-res flatten.
//
// Windows/Linux builds return immediately (their icons are static files:
// build/icon.ico / build/icon.png).
const fs = require("node:fs");
const path = require("node:path");

const KEEP_LOCALES = new Set(["en-US.pak", "zh-CN.pak"]);

module.exports = async function afterPack(context) {
	if (context.electronPlatformName === "darwin") {
		const appBundle = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
		const target = path.join(appBundle, "Contents", "Resources", "icon.icns");
		const source = path.join(context.packager.info.projectDir, "build", "icon.icns");
		fs.copyFileSync(source, target);
		console.log(`[after-pack] pre-Tahoe fallback icns (full-res) → ${target}`);
		return;
	}
	const localesDir = path.join(context.appOutDir, "locales");
	if (!fs.existsSync(localesDir)) return;
	let removed = 0;
	let savedBytes = 0;
	for (const entry of fs.readdirSync(localesDir)) {
		if (!entry.endsWith(".pak") || KEEP_LOCALES.has(entry)) continue;
		const fullPath = path.join(localesDir, entry);
		try {
			savedBytes += fs.statSync(fullPath).size;
			fs.unlinkSync(fullPath);
			removed++;
		} catch { /* ignore */ }
	}
	if (removed > 0) {
		console.log(`[after-pack] trimmed ${removed} unused Electron locales (-${(savedBytes / 1048576).toFixed(2)} MiB)`);
	}
};
