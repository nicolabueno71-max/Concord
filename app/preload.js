const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("host", {
  start: () => ipcRenderer.invoke("start-server"),
  onPickSource: cb => ipcRenderer.on("pick-source", (e, list) => cb(list)),
  pickSource: id => ipcRenderer.send("picked-source", id)
});
