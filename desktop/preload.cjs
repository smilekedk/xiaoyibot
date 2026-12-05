const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("xiaoyiDesktop", {
  info: () => ipcRenderer.invoke("desktop-info"),
  chooseWorkspace: (currentPath) =>
    ipcRenderer.invoke("choose-workspace", currentPath),
  openWorkspace: () => ipcRenderer.invoke("open-workspace"),
  setAutoStart: (value) => ipcRenderer.invoke("set-autostart", Boolean(value)),
});
