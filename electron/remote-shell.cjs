// Praxis desktop client: a window onto an always-on Praxis service, so every
// device shares one data store. Per-machine settings live in
// userData/remote-window.json:
//   url           service address (saved on every connect)
//   startCommand  optional shell command that starts the local service when a
//                 127.0.0.1/localhost address does not answer
//                 (same command the machine's startup entry runs)
//   bounds, maximized, zoom, trayHintShown — window state
const {
  app,
  BrowserWindow,
  WebContentsView,
  Tray,
  Menu,
  nativeTheme,
  screen,
  session,
} = require("electron");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const RETRY_MS = 10000;
const START_WAIT_MS = 120000;
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isLocal = (href) => LOCAL_HOSTS.has(new URL(href).hostname);
const answers = async (href) => {
  try {
    const url = new URL(href);
    const headers = {};
    if (url.username || url.password) {
      const credentials = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
      headers.Authorization = `Basic ${Buffer.from(credentials).toString("base64")}`;
      url.username = url.password = "";
    }
    const response = await fetch(url, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(3000),
    });
    return response.status < 500;
  } catch {
    return false;
  }
};

function readConfig(file) {
  let config;
  try {
    config = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw new Error(`${file}: ${error.message}`, { cause: error });
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error(`${file}: 窗口配置应为 JSON 对象`);
  }
  return config;
}

module.exports = async function remoteShell(initialUrl, { openExternalLink, allowedPermissions }) {
  const zh = app.getLocale().startsWith("zh");
  const text = (cn, en) => (zh ? cn : en);
  const configFile = path.join(app.getPath("userData"), "remote-window.json");
  const config = readConfig(configFile);
  const save = (changes) => {
    Object.assign(config, changes);
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
  };
  let updater;
  const addressChanged = (url) => updater?.setAddress(url);
  const updateClient = app.isPackaged && require("../package.json").remoteOnly
    ? require("../.desktop-client/remote-updater.cjs")
    : null;
  const startupHidden = updateClient?.takeHiddenAfterUpdate(config, save);
  let lastStart = 0;
  const startService = () => {
    if (Date.now() - lastStart < START_WAIT_MS) return;
    lastStart = Date.now();
    spawn(config.startCommand, {
      shell: true,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    }).unref();
  };

  const origins = new Map();
  const permits = (wc, permission, origin) =>
    origins.has(wc) && origins.get(wc) === origin && allowedPermissions.has(permission);
  session.defaultSession.setPermissionCheckHandler(permits);
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    callback(permits(wc, permission, details.requestingUrl && new URL(details.requestingUrl).origin));
  });

  const icon = path.join(__dirname, "remote-icon.ico");
  const tray = new Tray(icon);
  let quitting = false;
  const primary = await createRemoteWindow({
    icon, config, save, origins, openExternalLink, startService, addressChanged,
    url: initialUrl ?? config.url,
    saveAddress: initialUrl !== undefined,
    hidden: process.argv.includes("--hidden") || startupHidden,
    hideOnClose(event, win) {
      if (quitting) return;
      event.preventDefault();
      win.hide();
      if (!config.trayHintShown) {
        save({ trayHintShown: true });
        tray.displayBalloon({
          iconType: "info",
          title: "Praxis",
          content: text(
            "Praxis 还在右下角托盘里，单击图标就能打开。要彻底退出，右键图标选“退出”。",
            "Praxis is still in the tray. Click the icon to open it; right-click → Quit to exit.",
          ),
        });
      }
    },
  });
  if (updateClient) {
    updater = updateClient.setupRemoteUpdater({
      version: app.getVersion(),
      canInstall: () => BrowserWindow.getAllWindows().every((win) => !win.isVisible() || win.isMinimized()) &&
        [...origins.keys()].every((contents) => !contents.isCurrentlyAudible()),
      save,
      log: (line) => console.log(`[lh ${new Date().toISOString()}] updater: ${line}`),
    });
    updater.setAddress(config.url);
  }
  const atLogin = { args: ["--hidden"] };
  const trayMenu = () =>
    Menu.buildFromTemplate([
      { label: text("打开 Praxis", "Open Praxis"), click: primary.reveal },
      { label: text("重新加载", "Reload"), click: primary.reload },
      { label: text("更改服务地址", "Change service address"), click: primary.showAddress },
      { type: "separator" },
      {
        label: text("开机时启动（在托盘待命）", "Start at login (in the tray)"),
        type: "checkbox",
        checked: app.getLoginItemSettings(atLogin).openAtLogin,
        click: (item) => app.setLoginItemSettings({ ...atLogin, openAtLogin: item.checked }),
      },
      { type: "separator" },
      ...(updater ? [{ label: updater.label(), enabled: false }] : []),
      { label: text("退出", "Quit"), click: () => app.quit() },
    ]);
  tray.setToolTip("Praxis");
  tray.setContextMenu(trayMenu());
  tray.on("right-click", () => tray.setContextMenu(trayMenu()));
  tray.on("click", primary.reveal);
  app.on("activate", primary.reveal);
  app.on("before-quit", () => {
    // Both the tray and electron-updater call app.quit(). Let it close the window.
    quitting = true;
    updater?.stop();
    tray.destroy();
  });
  return () => createRemoteWindow({ icon, config, save, origins, openExternalLink, startService, addressChanged, url: config.url });
};

async function createRemoteWindow({ icon, config, save, origins, openExternalLink, startService, addressChanged, url, saveAddress, hidden, hideOnClose }) {
  const bounds = { ...(config.bounds ?? { width: 1440, height: 900 }) };
  if (
    bounds.x !== undefined &&
    !screen
      .getAllDisplays()
      .some(
        (d) =>
          bounds.x < d.workArea.x + d.workArea.width &&
          bounds.x + bounds.width > d.workArea.x &&
          bounds.y < d.workArea.y + d.workArea.height &&
          bounds.y + bounds.height > d.workArea.y,
      )
  ) {
    delete bounds.x;
    delete bounds.y;
  }
  const win = new BrowserWindow({
    ...bounds,
    frame: false,
    roundedCorners: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#142019" : "#f6f7f1",
    icon,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "remote-preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  const view = new WebContentsView({
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  let current = "",
    connected = false,
    revealed = false,
    connection = 0,
    retryTimer = null;
  const send = (state) =>
    win.webContents.send("remote:state", {
      ...state,
      dark: nativeTheme.shouldUseDarkColors,
    });
  const layout = () => {
    const [width, height] = win.getContentSize();
    view.setBounds({ x: 0, y: 48, width, height: Math.max(0, height - 48) });
  };
  const detach = () => {
    if (connected) {
      win.contentView.removeChildView(view);
      connected = false;
    }
  };
  const attach = () => {
    if (!connected) {
      win.contentView.addChildView(view);
      connected = true;
    }
    layout();
  };
  const saveWindow = () => save({ bounds: win.getNormalBounds(), maximized: win.isMaximized() });
  const reveal = () => {
    if (!revealed) {
      revealed = true;
      if (config.maximized) win.maximize();
    }
    win.show();
    if (win.isMinimized()) win.restore();
    win.focus();
  };
  // Stop whatever attempt is running (and its pending retry).
  const cancel = () => {
    connection++;
    clearTimeout(retryTimer);
  };
  const fail = (generation) => {
    if (generation !== connection) return;
    detach();
    send({ status: "error", url: current });
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      if (generation === connection && current) void connect(current);
    }, RETRY_MS);
  };
  const connect = async (raw, remember = false) => {
    let url;
    try {
      url = new URL(raw);
      if (!["http:", "https:"].includes(url.protocol)) throw Error();
    } catch {
      send({ status: "setup", url: raw, invalid: true });
      return;
    }
    cancel();
    const generation = connection;
    current = url.href;
    origins.set(view.webContents, url.origin);
    detach();
    send({ status: "loading", url: current });
    if (remember) {
      save({ url: current });
      addressChanged(current);
    }
    if (config.startCommand && isLocal(current) && !(await answers(current))) {
      if (generation !== connection) return;
      send({ status: "starting", url: current });
      // Right after boot the machine's own startup entry is usually still
      // bringing the service up: give it a minute before starting another.
      const startAt = Date.now() + (os.uptime() < 300 ? 60000 : 0);
      const deadline = startAt + START_WAIT_MS;
      while (Date.now() < deadline && !(await answers(current))) {
        if (generation !== connection) return;
        if (Date.now() >= startAt) startService();
        await sleep(2000);
      }
      if (generation !== connection) return;
      send({ status: "loading", url: current });
    }
    let loaded = false;
    const ready = () => {
      if (generation !== connection || loaded) return;
      loaded = true;
      clearTimeout(timer);
      view.webContents.setZoomLevel(config.zoom ?? 0);
      attach();
      send({ status: "ready", url: current });
    };
    const contents = view.webContents;
    contents.once("dom-ready", ready);
    const timer = setTimeout(() => {
      if (generation === connection && !loaded) {
        contents.stop();
        fail(generation);
      }
    }, 20000);
    try {
      await contents.loadURL(current);
      ready();
    } catch {
      fail(generation);
    } finally {
      clearTimeout(timer);
      contents.removeListener("dom-ready", ready);
    }
  };
  // A main-frame failure after the page is up (service restarted, network
  // dropped) shows the reconnect screen and retries on its own.
  view.webContents.on("did-fail-load", (_e, code, _d, _url, isMainFrame) => {
    if (isMainFrame && code !== -3) fail(connection);
  });
  view.webContents.setWindowOpenHandler(({ url }) => {
    openExternalLink(url);
    return { action: "deny" };
  });
  view.webContents.on("will-navigate", (event, url) => {
    if (new URL(url).origin !== origins.get(view.webContents)) {
      event.preventDefault();
      openExternalLink(url);
    }
  });
  // No browser chrome here, so the usual browser keys act on the page.
  const zoom = (step) => {
    const level = step === null ? 0 : view.webContents.getZoomLevel() + step;
    const zoomLevel = Math.max(-3, Math.min(4, level));
    view.webContents.setZoomLevel(zoomLevel);
    save({ zoom: zoomLevel });
  };
  view.webContents.on("zoom-changed", (_e, direction) =>
    zoom(direction === "in" ? 0.5 : -0.5),
  );
  view.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    const key = input.key.toLowerCase();
    const mod = input.control || input.meta;
    const history = view.webContents.navigationHistory;
    if (key === "f5" || (mod && key === "r")) {
      if (input.shift) view.webContents.reloadIgnoringCache();
      else view.webContents.reload();
    } else if (input.alt && key === "arrowleft") {
      if (history.canGoBack()) history.goBack();
    } else if (input.alt && key === "arrowright") {
      if (history.canGoForward()) history.goForward();
    } else if (mod && (key === "=" || key === "+")) zoom(0.5);
    else if (mod && key === "-") zoom(-0.5);
    else if (mod && key === "0") zoom(null);
    else return;
    event.preventDefault();
  });
  win.webContents.ipc.on("remote:connect", (event, url) => {
    if (event.sender === win.webContents && typeof url === "string")
      void connect(url, true);
  });
  const showAddress = () => {
    cancel();
    reveal();
    detach();
    send({ status: "setup", url: current });
  };
  win.webContents.ipc.on("remote:control", (event, action) => {
    if (event.sender !== win.webContents) return;
    if (action === "minimize") win.minimize();
    if (action === "maximize")
      win.isMaximized() ? win.unmaximize() : win.maximize();
    if (action === "close") win.close();
    if (action === "address") showAddress();
  });
  win.on("resize", layout);
  win.on("close", (event) => {
    saveWindow();
    hideOnClose?.(event, win);
  });
  const updateTheme = () => send({ status: connected ? "ready" : "setup", url: current });
  nativeTheme.on("updated", updateTheme);
  win.on("closed", () => {
    cancel();
    origins.delete(view.webContents);
    nativeTheme.removeListener("updated", updateTheme);
    view.webContents.close();
  });
  await win.loadFile(path.join(__dirname, "remote-shell.html"));
  if (!hidden) reveal();
  if (url) void connect(url, saveAddress);
  else send({ status: "setup", url: "" });
  return {
    reveal, showAddress,
    reload() {
      reveal();
      if (connected) view.webContents.reload();
      else if (current) void connect(current);
    },
  };
}
