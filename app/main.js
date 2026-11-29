const { app, BrowserWindow, session, desktopCapturer, ipcMain } = require("electron");
const path = require("path");
let autoUpdater = null;
try { autoUpdater = require("electron-updater").autoUpdater; } catch (e) { /* sem atualizador no modo de desenvolvimento */ }

// Mantém a transmissão fluida mesmo com a janela do Klap coberta por um jogo
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
app.commandLine.appendSwitch("ignore-gpu-blocklist");
app.setAppUserModelId("com.amigos.klap");

function createWindow() {
  const win = new BrowserWindow({
    width: 1180, height: 760, minWidth: 420, minHeight: 520, title: "Klap",
    icon: path.join(__dirname, "build", "icon.png"), autoHideMenuBar: true, backgroundColor: "#0f1523",
    webPreferences: { backgroundThrottling: false, contextIsolation: true, preload: path.join(__dirname, "preload.js") }
  });
  session.defaultSession.setPermissionRequestHandler((wc, p, cb) => cb(["media", "display-capture", "fullscreen"].includes(p)));
  session.defaultSession.setDisplayMediaRequestHandler(async (req, callback) => {
    try {
      const list = await desktopCapturer.getSources({ types: ["screen", "window"], thumbnailSize: { width: 480, height: 270 }, fetchWindowIcons: true });
      const items = list.filter(s => s.name && !s.thumbnail.isEmpty()).map(s => ({
        id: s.id, name: s.name, screen: s.id.startsWith("screen:"),
        thumb: s.thumbnail.toDataURL(),
        icon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null }));
      win.webContents.send("pick-source", items);
      const id = await new Promise(res => ipcMain.once("picked-source", (e, v) => res(v)));
      win.webContents.focus();
      const src = list.find(s => s.id === id);
      if (!src) return callback({});
      const o = { video: src };
      if (req.audioRequested && process.platform === "win32") o.audio = "loopback";
      callback(o);
    } catch (e) { callback({}); }
  });
  win.on("focus", () => win.webContents.focus());
  win.loadFile("index.html");
  return win;
}

// A cada abertura: confere se há versão nova, baixa, instala e reabre sozinho.
function startWithUpdates() {
  if (!app.isPackaged || !autoUpdater) { createWindow(); return; }
  const sp = new BrowserWindow({
    width: 400, height: 280, frame: false, resizable: false, center: true, show: false, backgroundColor: "#151c2e",
    icon: path.join(__dirname, "build", "icon.png"),
    webPreferences: { contextIsolation: true, preload: path.join(__dirname, "preload.js") }
  });
  sp.once("ready-to-show", () => sp.show());
  sp.loadFile("updater.html");
  const say = d => { if (!sp.isDestroyed()) sp.webContents.send("upd", d); };
  let done = false, busy = false;
  const go = () => { if (done) return; done = true; createWindow(); if (!sp.isDestroyed()) sp.close(); };
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.on("checking-for-update", () => say({ state: "checking" }));
  autoUpdater.on("update-available", i => { busy = true; say({ state: "downloading", version: i.version, pct: 0 }); });
  autoUpdater.on("download-progress", p => say({ state: "downloading", pct: Math.round(p.percent) }));
  autoUpdater.on("update-downloaded", () => { say({ state: "installing" }); setTimeout(() => autoUpdater.quitAndInstall(true, true), 1200); });
  autoUpdater.on("update-not-available", go);
  autoUpdater.on("error", () => go());
  setTimeout(() => { if (!busy) go(); }, 12000);
  autoUpdater.checkForUpdates().catch(go);
}

app.whenReady().then(startWithUpdates);
app.on("window-all-closed", () => app.quit());
