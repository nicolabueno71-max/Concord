const { app, BrowserWindow, session, desktopCapturer, dialog, ipcMain, clipboard } = require("electron");
const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { startServer } = require("./server");

const hostToken = crypto.randomBytes(16).toString("hex");
let tunnel = null, tunnelUrl = null;
function startTunnel() {
  return new Promise(resolve => {
    if (tunnelUrl) return resolve({ url: tunnelUrl });
    const exe = app.isPackaged ? path.join(process.resourcesPath, "cloudflared.exe") : path.join(__dirname, "bin", "cloudflared.exe");
    if (!fs.existsSync(exe)) return resolve({ error: "cloudflared não encontrado" });
    let done = false; const fin = r => { if (!done) { done = true; resolve(r); } };
    tunnel = spawn(exe, ["tunnel", "--url", "http://127.0.0.1:3000", "--no-autoupdate"], { windowsHide: true });
    const onData = d => { const m = String(d).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/); if (m) { tunnelUrl = m[0]; fin({ url: tunnelUrl }); } };
    tunnel.stdout.on("data", onData); tunnel.stderr.on("data", onData);
    tunnel.on("error", e => fin({ error: String(e.message) }));
    tunnel.on("exit", () => { tunnel = null; tunnelUrl = null; fin({ error: "o túnel foi encerrado" }); });
    setTimeout(() => fin({ error: "tempo esgotado" }), 30000);
  });
}
app.on("before-quit", () => { if (tunnel) tunnel.kill(); });

ipcMain.handle("start-server", async () => {
  try { await startServer(3000, hostToken); }
  catch (e) { if (e.code !== "EADDRINUSE") return { ok: false, error: String(e) }; }
  const ips = [];
  for (const list of Object.values(os.networkInterfaces()))
    for (const i of list || []) if (i.family === "IPv4" && !i.internal) ips.push(i.address);
  const t = await startTunnel();
  if (t.url) clipboard.writeText(t.url);
  return { ok: true, ips, url: t.url, tunnelError: t.error, token: hostToken };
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
