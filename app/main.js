const { app, BrowserWindow, session, desktopCapturer, dialog, ipcMain, clipboard } = require("electron");
const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const https = require("https");
const path = require("path");
const os = require("os");
const { startServer } = require("./server");

const hostToken = crypto.randomBytes(16).toString("hex");
let tunnel = null, tunnelUrl = null;
const clean = t => String(t).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "");
function runTunnel(cmd, args, re, ms, fix) {
  return new Promise(resolve => {
    let done = false, buf = "", tm, p;
    try { p = spawn(cmd, args, { windowsHide: true }); } catch (e) { return resolve({ error: String(e.message) }); }
    const tail = () => buf.trim().split("\n").filter(Boolean).slice(-3).join(" / ").slice(-300) || "sem resposta";
    const fin = r => {
      if (done) return; done = true; clearTimeout(tm);
      if (r.url) tunnel = p; else { try { p.kill(); } catch (e) {} }
      resolve(r);
    };
    const onData = d => {
      buf = (buf + clean(d)).slice(-3000);
      const mm = buf.match(re);
      if (mm) { let u = mm[0]; if (fix) u = fix(u); tunnelUrl = u; fin({ url: u }); }
    };
    p.stdout.on("data", onData); p.stderr.on("data", onData);
    p.on("error", e => fin({ error: e.message }));
    p.on("exit", () => { if (tunnel === p) { tunnel = null; tunnelUrl = null; } fin({ error: "encerrou: " + tail() }); });
    tm = setTimeout(() => fin({ error: "tempo esgotado: " + tail() }), ms);
  });
}
function download(url, dest, redirects = 5) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { "User-Agent": "sala-dos-amigos" } }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume(); return resolve(download(res.headers.location, dest, redirects - 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error("HTTP " + res.statusCode)); }
      const f = fs.createWriteStream(dest + ".part");
      res.pipe(f);
      f.on("finish", () => f.close(() => { fs.renameSync(dest + ".part", dest); resolve(); }));
      f.on("error", reject);
    }).on("error", reject);
  });
}
async function findCloudflared() {
  const bundled = app.isPackaged ? path.join(process.resourcesPath, "cloudflared.exe") : path.join(__dirname, "bin", "cloudflared.exe");
  if (fs.existsSync(bundled)) return bundled;
  const dl = path.join(app.getPath("userData"), "cloudflared.exe");
  if (fs.existsSync(dl) && fs.statSync(dl).size > 10e6) return dl;
  await download("https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe", dl);
  return dl;
}
async function startTunnel() {
  if (tunnelUrl) return { url: tunnelUrl };
  const errs = [];
  try {
    const exe = await findCloudflared();
    let lastErr = "";
    for (let i = 0; i < 3; i++) {
      const r = await runTunnel(exe, ["tunnel", "--url", "http://127.0.0.1:3000", "--no-autoupdate", "--protocol", "http2"],
        /(?<![a-z0-9.-])https:\/\/(?!api\.)[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com/, 25000);
      if (r.url) return r;
      lastErr = r.error; await new Promise(res => setTimeout(res, 1500));
    }
    errs.push("Cloudflare (3 tentativas): " + lastErr);
  } catch (e) { errs.push("Cloudflare: não consegui baixar/abrir (" + e.message + ")"); }
  const r2 = await runTunnel("ssh", ["-o", "StrictHostKeyChecking=no", "-o", "ServerAliveInterval=30", "-R", "80:127.0.0.1:3000", "nokey@localhost.run"],
    /(?<![a-z0-9.-])(?:https:\/\/)?(?!admin\.)[a-z0-9-]+\.(?:lhr\.life|localhost\.run)\b/, 30000,
    u => u.startsWith("http") ? u : "https://" + u);
  if (r2.url) return r2; errs.push("localhost.run: " + r2.error);
  const r3 = await runTunnel("ssh", ["-p", "443", "-o", "StrictHostKeyChecking=no", "-o", "ServerAliveInterval=30", "-R0:127.0.0.1:3000", "a.pinggy.io"],
    /https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.pinggy\.link/, 30000);
  if (r3.url) return r3; errs.push("pinggy: " + r3.error);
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
// Mantém a transmissão fluida mesmo com a janela do Klap coberta por um jogo
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
app.commandLine.appendSwitch("ignore-gpu-blocklist");
function createWindow() {
  const win = new BrowserWindow({ width: 1180, height: 760, title: "Klap",
    icon: path.join(__dirname, "build", "icon.png"), autoHideMenuBar: true,
    webPreferences: { backgroundThrottling: false, contextIsolation: true, preload: path.join(__dirname, "preload.js") } });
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
}
app.whenReady().then(createWindow);
app.on("window-all-closed", () => app.quit());
