const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("host", {
  version: ipcRenderer.sendSync("app-version"),
  gameNow: () => ipcRenderer.invoke("game-now"),
  onGame: cb => ipcRenderer.on("game", (e, g) => cb(g)),
  onPickSource: cb => ipcRenderer.on("pick-source", (e, list) => cb(list)),
  pickSource: (id, audio) => ipcRenderer.send("picked-source", id ? { id, audio: !!audio } : null),
  onUpdate: cb => ipcRenderer.on("upd", (e, d) => cb(d)),
  overlay: d => ipcRenderer.send("overlay", d),
  onOverlay: cb => ipcRenderer.on("ov", (e, d) => cb(d)),
  google: o => ipcRenderer.invoke("google-login", o),
  updateStatus: () => ipcRenderer.invoke("update-status"),
  updateCheck: () => ipcRenderer.invoke("update-check"),
  onUpdateUi: cb => ipcRenderer.on("upd-ui", (e, d) => cb(d)),
  winCtl: a => ipcRenderer.send("win-ctl", a),
  isMax: () => ipcRenderer.invoke("win-ismax"),
  onWinState: cb => ipcRenderer.on("win-state", (e, d) => cb(d)),
  onOvToggle: cb => ipcRenderer.on("ov-toggle", (e, d) => cb(d)),
  onDeepLink: cb => ipcRenderer.on("deeplink", (e, u) => cb(u)),
  setBg: v => ipcRenderer.send("set-bg", !!v),
  quit: () => ipcRenderer.send("quit-app")
});
