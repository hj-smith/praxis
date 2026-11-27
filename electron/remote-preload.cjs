const { ipcRenderer, contextBridge } = require("electron");
contextBridge.exposeInMainWorld("desktopShell", {
  connect: (url) => ipcRenderer.send("remote:connect", url),
  control: (action) => ipcRenderer.send("remote:control", action),
  onState: (callback) =>
    ipcRenderer.on("remote:state", (_event, state) => callback(state)),
});
