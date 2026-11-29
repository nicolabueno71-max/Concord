const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("host", {
  onPickSource: cb => ipcRenderer.on("pick-source", (e, list) => cb(list)),
  pickSource: (id, audio) => ipcRenderer.send("picked-source", id ? { id, audio: !!audio } : null),
  onUpdate: cb => ipcRenderer.on("upd", (e, d) => cb(d)),
  overlay: d => ipcRenderer.send("overlay", d),
  onOverlay: cb => ipcRenderer.on("ov", (e, d) => cb(d)),
  google: o => ipcRenderer.invoke("google-login", o)
});
