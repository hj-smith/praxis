const {
  app,
  BrowserWindow,
  WebContentsView,
  ipcMain,
  Tray,
  Menu,
  nativeTheme,
  screen,
  shell,
} = require("electron");
const fs = require("node:fs");
const path = require("node:path");
module.exports = async function remoteShell(initialUrl) {
  const configFile = path.join(app.getPath("userData"), "remote-window.json");
  let config = {};
  try {
    config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  } catch {}
  const bounds = config.bounds ?? { width: 1440, height: 900 };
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
  const icon = path.join(__dirname, "remote-icon.ico");
  const win = new BrowserWindow({
    ...bounds,
    minWidth: 640,
    minHeight: 600,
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
    quitting = false,
    connection = 0;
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
  const save = () => {
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        url: current,
        bounds: win.getNormalBounds(),
        maximized: win.isMaximized(),
      }),
    );
  };
  const connect = async (raw) => {
    let url;
    try {
      url = new URL(raw);
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password
      )
        throw Error();
    } catch {
      send({
        status: "error",
        message: "请输入完整的 http:// 或 https:// 地址。",
        url: raw,
      });
      return;
    }
    const generation = ++connection;
    current = url.href;
    detach();
    send({ status: "loading", url: current });
    save();
    let loaded = false;
    const ready = () => { if(generation !== connection)return; loaded = true; clearTimeout(timer); attach(); send({ status: "ready", url: current }); };
    view.webContents.once("dom-ready", ready);
    const timer = setTimeout(() => {
      if (generation === connection && !loaded) {
        view.webContents.stop();
        detach();
        send({ status: "error", url: current });
      }
    }, 20000);
    try {
      await view.webContents.loadURL(current);
      if (generation !== connection) return;
      ready();
    } catch {
      if (generation === connection) {
        detach();
        send({ status: "error", url: current });
      }
    } finally {
      clearTimeout(timer);
      view.webContents.removeListener("dom-ready", ready);
    }
  };
  view.webContents.on(
    "did-fail-load",
    (_e, code, description, url, isMainFrame) => {
      if (isMainFrame && code !== -3) {
        detach();
        send({
          status: "error",
          url: current,
          message: "页面加载失败，请检查服务后重试。",
        });
      }
    },
  );
  view.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });
  view.webContents.on("will-navigate", (event, url) => {
    if (new URL(url).origin !== new URL(current).origin) {
      event.preventDefault();
      void shell.openExternal(url);
    }
  });
  view.webContents.session.setPermissionRequestHandler(
    (wc, permission, callback) =>
      callback(
        wc === view.webContents &&
          ["media", "clipboard-sanitized-write"].includes(permission),
      ),
  );
  ipcMain.on("remote:connect", (event, url) => {
    if (event.sender === win.webContents && typeof url === "string")
      void connect(url);
  });
  ipcMain.on("remote:control", (event, action) => {
    if (event.sender !== win.webContents) return;
    if (action === "minimize") win.minimize();
    if (action === "maximize")
      win.isMaximized() ? win.unmaximize() : win.maximize();
    if (action === "close") win.close();
    if (action === "address") {
      detach();
      send({ status: "setup", url: current });
    }
  });
  win.on("resize", layout);
  win.on("close", (event) => {
    save();
    if (!quitting) {
      event.preventDefault();
      win.hide();
    }
  });
  const tray = new Tray(icon);
  const chinese = app.getLocale().startsWith("zh");
  tray.setToolTip("Praxis");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: chinese ? "打开 Praxis" : "Open Praxis",
        click: () => {
          win.show();
          win.focus();
        },
      },
      {
        label: "更改服务地址",
        click: () => {
          win.show();
          detach();
          send({ status: "setup", url: current });
        },
      },
      { type: "separator" },
      {
        label: "退出",
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]),
  );
  tray.on("double-click", () => {
    win.show();
    win.focus();
  });
  app.on("before-quit", () => {
    quitting = true;
    save();
    tray.destroy();
    view.webContents.close();
  });
  nativeTheme.on("updated", () =>
    send({ status: connected ? "ready" : "setup", url: current }),
  );
  await win.loadFile(path.join(__dirname, "remote-shell.html"));
  if (config.maximized) win.maximize();
  win.show();
  current = initialUrl ?? config.url ?? "";
  if (current) void connect(current);
  else send({ status: "setup", url: "" });
  app.on("activate", () => win.show());
};
