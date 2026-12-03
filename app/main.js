const { app, BrowserWindow, session, desktopCapturer, ipcMain, shell, screen, globalShortcut, Tray, Menu, nativeImage } = require("electron");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const { spawn, execFile } = require("child_process");
let autoUpdater = null;
try { autoUpdater = require("electron-updater").autoUpdater; } catch (e) { /* sem atualizador no modo de desenvolvimento */ }

app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("ignore-gpu-blocklist");
app.commandLine.appendSwitch("enable-gpu-rasterization");
app.commandLine.appendSwitch("enable-zero-copy");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
app.setAppUserModelId("com.amigos.klap");

let tray = null, quitting = false, keepBg = true;
let mainWin = null, ov = null, ovData = null, ovPos = "tl", game = null, watcher = null;
const preload = path.join(__dirname, "preload.js");

/* ---------- uma só janela do Klap + links klap://invite/codigo ---------- */
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
let pendingLink = (process.argv.find(a => /^klap:\/\//i.test(a)) || null);
function handleLink(u) {
  if (!/^klap:\/\//i.test(u || "")) return;
  if (mainWin && !mainWin.isDestroyed()) {
    showMain(); mainWin.webContents.send("deeplink", u);
  } else pendingLink = u;
}
app.on("second-instance", (e, argv) => {
  const u = argv.find(a => /^klap:\/\//i.test(a));
  if (u) handleLink(u); else showMain();
});
function showMain() {
  if (!mainWin || mainWin.isDestroyed()) return;
  if (mainWin.isMinimized()) mainWin.restore();
  mainWin.show(); mainWin.focus();
}
function makeTray() {
  if (tray) return;
  try {
    const img = nativeImage.createFromPath(path.join(__dirname, "build", "icon.png")).resize({ width: 16, height: 16 });
    tray = new Tray(img);
    tray.setToolTip("Klap");
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: "Abrir o Klap", click: showMain },
      { type: "separator" },
      { label: "Sair do Klap (fica offline e sai da call)", click: () => { quitting = true; app.quit(); } }
    ]));
    tray.on("click", showMain);
  } catch (e) { tray = null; }
}
ipcMain.on("set-bg", (e, v) => { keepBg = !!v; });
ipcMain.on("quit-app", () => { quitting = true; app.quit(); });
ipcMain.on("win-ctl", (e, a) => {
  const w = BrowserWindow.fromWebContents(e.sender); if (!w) return;
  if (a === "min") w.minimize(); else if (a === "max") { if (w.isMaximized()) w.unmaximize(); else w.maximize(); } else if (a === "close") w.close();
});
ipcMain.handle("win-ismax", e => { const w = BrowserWindow.fromWebContents(e.sender); return !!w && w.isMaximized(); });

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
let ovHidden = false; // Ctrl + ` liga e desliga
function refreshOverlay() {
  const focused = mainWin && !mainWin.isDestroyed() && mainWin.isFocused();
  const show = ovData && ovData.on && ovData.members && ovData.members.length && !focused && !ovHidden;
  if (!show) { if (ov && !ov.isDestroyed()) ov.hide(); return; }
  const w = ensureOverlay();
  w.setBounds(ovBounds(ovPos));
  if (!w.webContents.isLoading()) w.webContents.send("ov", ovData);
  if (!w.isVisible()) w.showInactive();
}
ipcMain.on("overlay", (e, d) => { ovData = d; if (d && d.pos) ovPos = d.pos; refreshOverlay(); });

/* ---------- detecção de jogo (janela em primeiro plano) ---------- */
const NOT_GAMES = new Set(["klap","explorer","chrome","msedge","firefox","opera","brave","vivaldi","iexplore","vlc","mpc-hc","mpc-hc64","potplayermini64","spotify",
  "discord","teams","ms-teams","zoom","obs64","obs32","code","devenv","powerpnt","winword","excel","outlook","taskmgr","searchhost","startmenuexperiencehost",
  "shellexperiencehost","applicationframehost","systemsettings","mstsc","notepad","cmd","powershell","windowsterminal","wt","slack","telegram","whatsapp","steam",
  "steamwebhelper","epicgameslauncher","battle.net","galaxyclient","origin","eadesktop","riotclientservices","riotclientux","ubisoftconnect","upc","lockapp","logonui"]);
const GAME_PATH = /(steamapps[\\\/]common|epic games|riot games|battle\.net|gog galaxy[\\\/]games|ubisoft game launcher[\\\/]games|ea games|origin games|rockstar games|xboxgames)/i;
const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class KW {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
}
'@
while ($true) {
  try {
    $h = [KW]::GetForegroundWindow()
    $procId = [uint32]0
    [void][KW]::GetWindowThreadProcessId($h, [ref]$procId)
    $p = Get-Process -Id $procId
    $r = New-Object KW+RECT
    [void][KW]::GetWindowRect($h, [ref]$r)
    $b = [System.Windows.Forms.Screen]::FromHandle($h).Bounds
    $full = ($r.L -le $b.Left + 1) -and ($r.T -le $b.Top + 1) -and ($r.R -ge $b.Right - 1) -and ($r.B -ge $b.Bottom - 1)
    $path = ''; $prod = ''; $title = ''
    try { $path = $p.Path } catch {}
    try { $prod = $p.MainModule.FileVersionInfo.ProductName } catch {}
    try { $title = $p.MainWindowTitle } catch {}
    $o = @{ name = $p.ProcessName; title = $title; path = $path; full = $full; product = $prod }
    [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
  } catch {}
  Start-Sleep -Seconds 2
}`;
function gameFrom(d) {
  const n = String(d.name || "").toLowerCase();
  if (!n || NOT_GAMES.has(n)) return null;
  const p = String(d.path || "");
  if (!(d.full || GAME_PATH.test(p))) return null;
  let title = (/steamapps[\\\/]common[\\\/]([^\\\/]+)/i.exec(p) || [])[1] || "";
  if (!title) title = String(d.title || "").trim() || String(d.product || "").trim() || d.name;
  return { name: title.slice(0, 60), exe: p, key: n };
}
let candKey = null, candCount = 0, idleCount = 0;
async function onForeground(d) {
  const g = gameFrom(d);
  if (g) {
    idleCount = 0;
    if (game && game.key === g.key) return;
    if (candKey === g.key) candCount++; else { candKey = g.key; candCount = 1; }
    if (candCount < 2) return;
    let icon = "";
    try { if (g.exe) { const img = await app.getFileIcon(g.exe, { size: "normal" }); icon = img.resize({ width: 32, height: 32 }).toDataURL(); if (icon.length > 13000) icon = ""; } } catch (e) { /* sem ícone */ }
    game = { name: g.name, icon, key: g.key };
  } else {
    candKey = null; candCount = 0;
    if (!game) return;
    if (++idleCount < 2) return;
    game = null; idleCount = 0;
  }
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send("game", game ? { name: game.name, icon: game.icon } : null);
  refreshOverlay();
}
function startGameWatcher() {
  if (process.platform !== "win32" || watcher) return;
  try {
    watcher = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", Buffer.from(PS_SCRIPT, "utf16le").toString("base64")], { windowsHide: true });
    let buf = "";
    watcher.stdout.on("data", chunk => {
      buf += chunk.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) { try { onForeground(JSON.parse(line)); } catch (e) { /* linha inválida */ } } }
    });
    watcher.on("exit", () => { watcher = null; });
    watcher.on("error", () => { watcher = null; });
  } catch (e) { watcher = null; }
}
ipcMain.handle("game-now", () => game ? { name: game.name, icon: game.icon } : null);
ipcMain.on("app-version", e => { e.returnValue = app.getVersion(); });
app.on("before-quit", () => { quitting = true; if (watcher) { try { watcher.kill(); } catch (e) { /* ignora */ } } });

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
  try { execFile(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "ie4uinit.exe"), ["-show"], () => {}); } catch (e) { /* ignora */ }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1180, height: 760, minWidth: 420, minHeight: 520, title: "Klap", frame: false, show: false,
    icon: path.join(__dirname, "build", "icon.png"), autoHideMenuBar: true, backgroundColor: "#0f1523",
    webPreferences: { backgroundThrottling: false, autoplayPolicy: "no-user-gesture-required", contextIsolation: true, preload }
  });
  mainWin = win;
  win.once("ready-to-show", () => { win.maximize(); win.show(); });
  const st = () => { if (!win.isDestroyed()) win.webContents.send("win-state", { max: win.isMaximized() }); };
  win.on("maximize", st); win.on("unmaximize", st);
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/i.test(url)) shell.openExternal(url); return { action: "deny" }; });
  win.webContents.on("will-navigate", (e, url) => { if (url !== win.webContents.getURL()) { e.preventDefault(); if (/^https?:/i.test(url)) shell.openExternal(url); } });
  win.webContents.on("did-finish-load", () => { if (pendingLink) { win.webContents.send("deeplink", pendingLink); pendingLink = null; } });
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
  win.on("close", e => {
    if (quitting || !keepBg || !tray) return;
    e.preventDefault(); win.hide(); refreshOverlay();
  });
  win.on("closed", () => { if (ov && !ov.isDestroyed()) ov.destroy(); mainWin = null; });
  win.loadFile("index.html");
  fixShortcuts();
  return win;
}

// ---------- atualizações automáticas ----------
let upd = { state: "idle", version: null, error: null };
let uiSay = () => {};
function ulog(msg) { try { fs.appendFileSync(path.join(app.getPath("userData"), "updater.log"), new Date().toISOString() + " " + msg + "\n"); } catch (e) { /* ignora */ } }
function friendly(e) {
  const t = String((e && e.message) || e || "");
  if (/ENOTFOUND|ECONN|ETIMEDOUT|ERR_INTERNET|ERR_NAME|network|net::/i.test(t)) return "Sem conexão com a internet para procurar atualizações.";
  if (/404|not found|latest\.yml|cannot find|releases\.atom|403|401/i.test(t))
    return "Não encontrei a atualização no GitHub. Confira se o repositório está PÚBLICO e se a versão foi publicada em Releases.";
  return t.slice(0, 220) || "erro desconhecido";
}
async function diagnose(e) {
  const base = friendly(e);
  try {
    const fc = feedConfig();
    if (!fc) return "O Klap instalado não sabe de qual repositório do GitHub baixar atualizações (falta o arquivo update.json). Instale o instalador mais novo da página Releases.";
    const owner = fc.owner, repo = fc.repo;
    const r = await fetch("https://api.github.com/repos/" + owner + "/" + repo + "/releases/latest", { headers: { "User-Agent": "klap-updater" } });
    if (r.status === 404) return "O GitHub respondeu 404 para " + owner + "/" + repo + ": o repositório está PRIVADO ou ainda não tem nenhuma Release publicada.";
    if (!r.ok) return "O GitHub respondeu " + r.status + " ao procurar a atualização.";
    const j = await r.json();
    return "Última Release no GitHub: " + j.tag_name + " (instalada: " + app.getVersion() + "). " + base;
  } catch (x) { return base; }
}
function feedConfig() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, "update.json"), "utf8").replace(/^\uFEFF/, ""));
    if (j && j.owner && j.repo) return { owner: j.owner, repo: j.repo };
  } catch (e) { /* tenta o app-update.yml */ }
  try {
    const y = fs.readFileSync(path.join(process.resourcesPath, "app-update.yml"), "utf8");
    const owner = (/owner:\s*(\S+)/.exec(y) || [])[1], repo = (/repo:\s*(\S+)/.exec(y) || [])[1];
    if (owner && repo) return { owner, repo };
  } catch (e) { /* sem arquivo */ }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(app.getAppPath(), "package.json"), "utf8"));
    const url = typeof pkg.repository === "string" ? pkg.repository : ((pkg.repository && pkg.repository.url) || "");
    const mm = /github\.com[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?(?:[/#?].*)?$/.exec(url);
    if (mm && mm[1] !== "SEU-USUARIO") return { owner: mm[1], repo: mm[2] };
  } catch (e) { /* sem repository */ }
  return null;
}
// O electron-updater LÊ o app-update.yml (pasta resources) ao baixar. Se o instalador veio sem ele,
// o Klap cria um igual na pasta de dados do usuário e manda o atualizador usar esse.
function ensureUpdateConfig(fc) {
  try {
    if (fs.existsSync(path.join(process.resourcesPath, "app-update.yml"))) return null;
    if (!fc) return null;
    const alt = path.join(app.getPath("userData"), "app-update.yml");
    fs.writeFileSync(alt, "provider: github\nowner: " + fc.owner + "\nrepo: " + fc.repo + "\nreleaseType: release\nupdaterCacheDirName: klap-updater\n", "utf8");
    return alt;
  } catch (e) { ulog("não consegui criar o app-update.yml: " + e); return null; }
}
function setupUpdater() {
  const fc = feedConfig();
  if (!fc) ulog("sem update.json, app-update.yml nem repository: não sei de onde baixar atualizações");
  else {
    const alt = ensureUpdateConfig(fc);
    if (alt) { try { autoUpdater.updateConfigPath = alt; ulog("app-update.yml ausente no instalador; usando " + alt); } catch (e) { ulog("updateConfigPath falhou: " + e); } }
    try { autoUpdater.setFeedURL({ provider: "github", owner: fc.owner, repo: fc.repo, releaseType: "release" }); ulog("atualizações de " + fc.owner + "/" + fc.repo); } catch (e) { ulog("setFeedURL falhou: " + e); }
  }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.on("checking-for-update", () => { upd.state = "checking"; ulog("procurando atualização (versão atual " + app.getVersion() + ")"); uiSay({ state: "checking" }); });
  autoUpdater.on("update-available", i => { upd = { state: "downloading", version: i.version, error: null }; ulog("baixando " + i.version); uiSay({ state: "downloading", version: i.version, pct: 0 }); });
  autoUpdater.on("download-progress", p => uiSay({ state: "downloading", pct: Math.round(p.percent) }));
  autoUpdater.on("update-downloaded", () => { upd.state = "downloaded"; ulog("baixada; instalando"); uiSay({ state: "installing" }); setTimeout(() => { quitting = true; autoUpdater.quitAndInstall(true, true); }, 1200); });
  autoUpdater.on("update-not-available", () => { upd = { state: "latest", version: app.getVersion(), error: null }; ulog("sem novidades"); uiSay({ state: "latest" }); });
  autoUpdater.on("error", e => { ulog("erro: " + ((e && e.stack) || e)); diagnose(e).then(msg => { upd = { state: "error", version: null, error: msg }; ulog("diagnóstico: " + msg); uiSay({ state: "error", msg }); }); });
}
ipcMain.handle("update-status", () => ({ current: app.getVersion(), packaged: app.isPackaged, ...upd }));
ipcMain.handle("update-check", async () => {
  if (!app.isPackaged || !autoUpdater) return { current: app.getVersion(), error: "A verificação só funciona no Klap instalado pelo instalador." };
  try {
    const r = await autoUpdater.checkForUpdates();
    return { current: app.getVersion(), latest: r && r.updateInfo ? r.updateInfo.version : null };
  } catch (e) { ulog("erro: " + ((e && e.stack) || e)); const msg = await diagnose(e); upd = { state: "error", version: null, error: msg }; return { current: app.getVersion(), error: msg }; }
});

// A cada abertura: abre a janela principal (tela de carregamento) e confere a versão nova por dentro dela.
function startWithUpdates() {
  createWindow();
  uiSay = d => { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send("upd-ui", d); };
  if (!app.isPackaged || !autoUpdater) return;
  setupUpdater();
  upd.state = "checking";
  setTimeout(() => { if (upd.state === "checking") { upd = { state: "latest", version: app.getVersion(), error: null }; uiSay({ state: "latest" }); } }, 15000);
  ulog("iniciando o Klap " + app.getVersion());
  autoUpdater.checkForUpdates().catch(e => { ulog("erro: " + e); diagnose(e).then(msg => { upd = { state: "error", version: null, error: msg }; uiSay({ state: "error", msg }); }); });
}

function registerOvKey() {
  const toggle = () => { ovHidden = !ovHidden; refreshOverlay(); if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send("ov-toggle", { hidden: ovHidden }); };
  for (const k of ["Control+`", "Control+Backquote", "CommandOrControl+`"]) { try { if (globalShortcut.register(k, toggle)) { ulog("atalho da sobreposição: " + k); return; } } catch (e) { /* tenta o próximo */ } }
}
app.on("will-quit", () => { try { globalShortcut.unregisterAll(); } catch (e) { /* ignora */ } });
app.whenReady().then(() => { makeTray(); registerOvKey(); try { app.setAsDefaultProtocolClient("klap"); } catch (e) { /* ignora */ } startGameWatcher(); startWithUpdates(); });
app.on("window-all-closed", () => app.quit());
