const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("host", { start: () => ipcRenderer.invoke("start-server") });
