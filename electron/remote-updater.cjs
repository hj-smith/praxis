const { autoUpdater } = require("electron-updater");

const CHECK_MS = 6 * 60 * 60 * 1000;
const INSTALL_MS = 60 * 1000;

async function resolveFeed(address, probe = fetch) {
  const root = new URL(address);
  const headers = {};
  if (root.username || root.password) {
    const credentials = `${decodeURIComponent(root.username)}:${decodeURIComponent(root.password)}`;
    headers.Authorization = `Basic ${Buffer.from(credentials).toString("base64")}`;
    root.username = root.password = "";
  }
  root.search = root.hash = "";
  if (!root.pathname.endsWith("/")) root.pathname += "/";

  for (let prefix = root; ; prefix = new URL("../", prefix)) {
    const health = new URL("api/health", prefix);
    try {
      const response = await probe(health.href, {
        headers, redirect: "manual", signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) throw new Error(`${health.href} · HTTP ${response.status}`);
      if ((await response.json())?.ok !== true) throw new Error(`${health.href} 未返回 {"ok":true}`);
      return { url: new URL("desktop-updates/", prefix).href, headers };
    } catch (error) {
      if (prefix.pathname === "/") throw error.cause ?? error;
    }
  }
}

function takeHiddenAfterUpdate(config, save) {
  if (!config.hiddenAfterUpdate) return false;
  delete config.hiddenAfterUpdate;
  save({});
  return true;
}

function setupRemoteUpdater({ version, canInstall, save, log }) {
  let label = `Praxis 桌面版 ${version}`;
  let service;
  let checking;
  let cancellation;
  let downloaded;
  let installTimer;
  let installing = false;

  const reportError = (error) => {
    label = `检查更新出错：${error.message ?? error}`;
    log(label);
  };
  const clearPending = () => {
    clearTimeout(installTimer);
    downloaded = undefined;
  };
  const maybeInstall = () => {
    if (!downloaded) return;
    if (!canInstall()) {
      installTimer = setTimeout(maybeInstall, INSTALL_MS);
      return;
    }
    try {
      save({ hiddenAfterUpdate: true });
      installing = true;
      autoUpdater.quitAndInstall(true, true);
    } catch (error) {
      installFailed(error);
    }
  };
  const installFailed = (error) => {
    installing = false;
    clearPending();
    try { save({ hiddenAfterUpdate: undefined }); }
    catch (writeError) { log(writeError.message); }
    reportError(error);
  };

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.disableDifferentialDownload = true;
  autoUpdater.logger = { info: log, warn: log, error: log };
  autoUpdater.on("checking-for-update", () => {
    if (checking === service && !downloaded) label = `Praxis 桌面版 ${version} · 正在检查更新`;
  });
  autoUpdater.on("update-available", (info) => {
    if (checking === service) label = `正在下载 ${info.version}`;
  });
  autoUpdater.on("update-not-available", () => {
    if (checking === service && !downloaded) label = `Praxis 桌面版 ${version} · 已是最新`;
  });
  autoUpdater.on("update-downloaded", (info) => {
    if (checking !== service) return;
    autoUpdater.autoInstallOnAppQuit = true;
    clearPending();
    downloaded = info.version;
    label = `${downloaded} 已下载，关掉窗口时自动更新`;
    maybeInstall();
  });
  autoUpdater.on("error", (error) => {
    if (installing) installFailed(error);
  });

  const check = async () => {
    if (!service || checking || installing) return;
    const target = service;
    checking = target;
    try {
      const { url, headers } = await resolveFeed(target.address);
      if (target !== service) return;
      autoUpdater.setFeedURL({ provider: "generic", url });
      autoUpdater.requestHeaders = headers;
      const result = await autoUpdater.checkForUpdates();
      cancellation = result?.cancellationToken;
      if (target !== service) cancellation?.cancel();
      await result?.downloadPromise;
    } catch (error) {
      if (target === service) reportError(error);
    } finally {
      checking = cancellation = undefined;
      if (target !== service) void check();
    }
  };
  const interval = setInterval(check, CHECK_MS);
  return {
    label: () => label,
    setAddress(address) {
      if (!address || service?.address === address) return;
      if (service) autoUpdater.autoInstallOnAppQuit = false;
      service = { address };
      label = `Praxis 桌面版 ${version} · 正在检查更新`;
      clearPending();
      cancellation?.cancel();
      void check();
    },
    stop() {
      clearInterval(interval);
      clearPending();
    },
  };
}

module.exports = { resolveFeed, setupRemoteUpdater, takeHiddenAfterUpdate };
