// Deliberately served as a native browser module, outside the Next bundle.
// Plugins are trusted local code, not sandboxed modules.
const base = new URL(".", import.meta.url);
window.__lhImportPlugin = (url) => (typeof url === "string" && url.charCodeAt(0) === 47 && url.charCodeAt(1) !== 47 && !url.startsWith(base.pathname) ? import(new URL(url.slice(1), base).href) : import(url));
