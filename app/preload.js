const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("host", {
  onPickSource: cb => ipcRenderer.on("pick-source", (e, list) => cb(list)),
  pickSource: id => ipcRenderer.send("picked-source", id),
  onUpdate: cb => ipcRenderer.on("upd", (e, d) => cb(d))
});
