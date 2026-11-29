const { app, BrowserWindow, session, desktopCapturer, ipcMain, shell, screen } = require("electron");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
let autoUpdater = null;
try { autoUpdater = require("electron-updater").autoUpdater; } catch (e) { /* sem atualizador no modo de desenvolvimento */ }

app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
app.setAppUserModelId("com.amigos.klap");

let mainWin = null, ov = null, ovData = null, ovPos = "tl";
const preload = path.join(__dirname, "preload.js");

/* ---------- sobreposição (mostra quem está falando por cima dos jogos) ---------- */
function ovBounds(pos) {
  const wa = screen.getPrimaryDisplay().workArea, w = 280, h = Math.min(560, wa.height - 32), m = 16;
  return { width: w, height: h, x: pos.endsWith("r") ? wa.x + wa.width - w - m : wa.x + m, y: pos.startsWith("b") ? wa.y + wa.height - h - m : wa.y + m };
}
function ensureOverlay() {
  if (ov && !ov.isDestroyed()) return ov;
  ov = new BrowserWindow({ ...ovBounds(ovPos), transparent: true, frame: false, alwaysOnTop: true, skipTaskbar: true, focusable: false,
    resizable: false, hasShadow: false, show: false, webPreferences: { contextIsolation: true, preload } });
  ov.setAlwaysOnTop(true, "screen-saver");
  ov.setIgnoreMouseEvents(true);
  ov.loadFile("overlay.html");
  ov.webContents.on("did-finish-load", () => { if (ovData && !ov.isDestroyed()) ov.webContents.send("ov", ovData); });
  return ov;
}
function refreshOverlay() {
  const focused = mainWin && !mainWin.isDestroyed() && mainWin.isFocused();
  const show = ovData && ovData.on && ovData.members && ovData.members.length && !focused;
  if (!show) { if (ov && !ov.isDestroyed()) ov.hide(); return; }
  const w = ensureOverlay();
  w.setBounds(ovBounds(ovPos));
  if (!w.webContents.isLoading()) w.webContents.send("ov", ovData);
  if (!w.isVisible()) w.showInactive();
}
ipcMain.on("overlay", (e, d) => { ovData = d; if (d && d.pos) ovPos = d.pos; refreshOverlay(); });

/* ---------- login com o Google (navegador padrão + PKCE) ---------- */
ipcMain.handle("google-login", async (e, o) => {
  const { clientId, clientSecret } = o || {};
  if (!clientId) throw new Error("login com Google não configurado");
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = crypto.randomBytes(8).toString("hex");
  const got = await new Promise((resolve, reject) => {
    let timer;
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<body style='font-family:Segoe UI,sans-serif;text-align:center;padding:60px'><h2>Pronto!</h2><p>Pode fechar esta aba e voltar ao Klap.</p></body>");
      if (u.searchParams.get("error")) { clearTimeout(timer); srv.close(); reject(new Error(u.searchParams.get("error"))); }
      else if (u.searchParams.get("code") && u.searchParams.get("state") === state) { clearTimeout(timer); const port = srv.address().port; srv.close(); resolve({ code: u.searchParams.get("code"), port }); }
    });
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      shell.openExternal("https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
        client_id: clientId, redirect_uri: "http://127.0.0.1:" + port, response_type: "code", scope: "openid email profile",
        code_challenge: challenge, code_challenge_method: "S256", state }));
    });
    timer = setTimeout(() => { srv.close(); reject(new Error("tempo esgotado")); }, 180000);
  });
  const body = new URLSearchParams({ code: got.code, client_id: clientId, client_secret: clientSecret || "", redirect_uri: "http://127.0.0.1:" + got.port,
    grant_type: "authorization_code", code_verifier: verifier });
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const j = await r.json();
  if (!j.id_token) throw new Error(j.error_description || j.error || "falha na resposta do Google");
  return j.id_token;
});

/* ---------- atalhos: força o ícone do Klap no Menu Iniciar e na área de trabalho ---------- */
function fixShortcuts() {
  if (process.platform !== "win32" || !app.isPackaged) return;
  const icon = path.join(process.resourcesPath, "icon.ico");
  if (!fs.existsSync(icon)) return;
  const list = [path.join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs", "Klap.lnk"), path.join(app.getPath("desktop"), "Klap.lnk")];
  for (const l of list) {
    if (!fs.existsSync(l)) continue;
    try { shell.writeShortcutLink(l, "update", { icon, iconIndex: 0 }); } catch (e) { /* ignora */ }
  }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1180, height: 760, minWidth: 420, minHeight: 520, title: "Klap",
    icon: path.join(__dirname, "build", "icon.png"), autoHideMenuBar: true, backgroundColor: "#0f1523",
    webPreferences: { backgroundThrottling: false, contextIsolation: true, preload }
  });
  mainWin = win;
  session.defaultSession.setPermissionRequestHandler((wc, p, cb) => cb(["media", "display-capture", "fullscreen"].includes(p)));
  session.defaultSession.setDisplayMediaRequestHandler(async (req, callback) => {
    try {
      const list = await desktopCapturer.getSources({ types: ["screen", "window"], thumbnailSize: { width: 480, height: 270 }, fetchWindowIcons: true });
      const items = list.filter(s => s.name && !s.thumbnail.isEmpty()).map(s => ({
        id: s.id, name: s.name, screen: s.id.startsWith("screen:"),
        thumb: s.thumbnail.toDataURL(),
        icon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null }));
      win.webContents.send("pick-source", items);
      const pick = await new Promise(res => ipcMain.once("picked-source", (e, v) => res(v)));
      win.webContents.focus();
      const src = pick && list.find(s => s.id === pick.id);
      if (!src) return callback({});
      const o = { video: src };
      if (pick.audio && process.platform === "win32") o.audio = "loopback";
      callback(o);
    } catch (e) { callback({}); }
  });
  win.on("focus", () => { win.webContents.focus(); refreshOverlay(); });
  win.on("blur", refreshOverlay);
  win.on("closed", () => { if (ov && !ov.isDestroyed()) ov.destroy(); mainWin = null; });
  win.loadFile("index.html");
  fixShortcuts();
  return win;
}

// A cada abertura: confere se há versão nova, baixa, instala e reabre sozinho.
function startWithUpdates() {
  if (!app.isPackaged || !autoUpdater) { createWindow(); return; }
  const sp = new BrowserWindow({
    width: 400, height: 280, frame: false, resizable: false, center: true, show: false, backgroundColor: "#151c2e",
    icon: path.join(__dirname, "build", "icon.png"), webPreferences: { contextIsolation: true, preload }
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
