const { app, BrowserWindow, session, desktopCapturer, dialog, ipcMain, clipboard } = require("electron");
const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { startServer } = require("./server");

const hostToken = crypto.randomBytes(16).toString("hex");
let tunnel = null, tunnelUrl = null;
function runTunnel(cmd, args, re, ms) {
  return new Promise(resolve => {
    let done = false, last = "", tm;
    let p;
    try { p = spawn(cmd, args, { windowsHide: true }); } catch (e) { return resolve({ error: String(e.message) }); }
    const lastLine = () => last.trim().split("\n").filter(Boolean).pop() || "sem resposta";
    const fin = r => {
      if (done) return; done = true; clearTimeout(tm);
      if (r.url) tunnel = p; else { try { p.kill(); } catch (e) {} }
      resolve(r);
    };
    const onData = d => {
      const t = String(d); last = (last + t).slice(-400);
      const mm = t.match(re); if (mm) { tunnelUrl = mm[0]; fin({ url: mm[0] }); }
    };
    p.stdout.on("data", onData); p.stderr.on("data", onData);
    p.on("error", e => fin({ error: e.message }));
    p.on("exit", () => { if (tunnel === p) { tunnel = null; tunnelUrl = null; } fin({ error: "encerrou: " + lastLine() }); });
    tm = setTimeout(() => fin({ error: "tempo esgotado: " + lastLine() }), ms);
  });
}
async function startTunnel() {
  if (tunnelUrl) return { url: tunnelUrl };
  const errs = [];
  const exe = app.isPackaged ? path.join(process.resourcesPath, "cloudflared.exe") : path.join(__dirname, "bin", "cloudflared.exe");
  if (fs.existsSync(exe)) {
    const r = await runTunnel(exe, ["tunnel", "--url", "http://127.0.0.1:3000", "--no-autoupdate", "--protocol", "http2"],
      /https:\/\/[a-z0-9-]+\.trycloudflare\.com/, 40000);
    if (r.url) return r; errs.push("Cloudflare: " + r.error);
  } else errs.push("Cloudflare: arquivo não encontrado (antivírus pode ter removido)");
  const r2 = await runTunnel("ssh", ["-o", "StrictHostKeyChecking=no", "-o", "ServerAliveInterval=30", "-R", "80:127.0.0.1:3000", "nokey@localhost.run"],
    /https:\/\/(?!admin)[a-z0-9-]+\.(?:lhr\.life|localhost\.run)/, 40000);
  if (r2.url) return r2; errs.push("localhost.run: " + r2.error);
  return { error: errs.join("  |  ") };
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
