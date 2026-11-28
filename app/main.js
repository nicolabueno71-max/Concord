const { app, BrowserWindow, session, desktopCapturer, dialog, ipcMain } = require("electron");
const path = require("path");
const os = require("os");
const { startServer } = require("./server");

ipcMain.handle("start-server", async () => {
  try { await startServer(3000); }
  catch (e) { if (e.code !== "EADDRINUSE") return { ok: false, error: String(e) }; }
  const ips = [];
  for (const list of Object.values(os.networkInterfaces()))
    for (const i of list || []) if (i.family === "IPv4" && !i.internal) ips.push(i.address);
  return { ok: true, ips };
});
function createWindow() {
  const win = new BrowserWindow({ width: 1180, height: 760, title: "Sala dos Amigos", autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, preload: path.join(__dirname, "preload.js") } });
  session.defaultSession.setPermissionRequestHandler((wc, p, cb) => cb(["media", "display-capture", "fullscreen"].includes(p)));
  session.defaultSession.setDisplayMediaRequestHandler(async (req, callback) => {
    try {
      const list = (await desktopCapturer.getSources({ types: ["screen", "window"] })).slice(0, 8);
      const names = list.map(s => s.name.length > 60 ? s.name.slice(0, 57) + "…" : s.name);
      const { response } = await dialog.showMessageBox(win, { type: "question", title: "Compartilhar",
        message: "O que você quer compartilhar?", buttons: [...names, "Cancelar"], cancelId: names.length });
      win.focus(); win.webContents.focus();
      if (response >= list.length) return callback({});
      const o = { video: list[response] };
      if (req.audioRequested && process.platform === "win32") o.audio = "loopback";
      callback(o);
    } catch (e) { callback({}); }
  });
  win.on("focus", () => win.webContents.focus());
  win.loadFile("index.html");
}
app.whenReady().then(createWindow);
app.on("window-all-closed", () => app.quit());
