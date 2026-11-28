const http = require("http");
const { WebSocketServer } = require("ws");
const TEXT = ["geral", "jogos", "memes"];
const VOICE = ["Sala 1", "Sala 2", "Sala 3"];
const hist = {}; TEXT.forEach(c => hist[c] = []);
const clients = new Map(); let next = 1, running = null;

let hostToken = "";
function startServer(port = 3000, token = "") {
  hostToken = token;
  if (running) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const srv = http.createServer((q, r) => r.end("Sala dos Amigos: servidor ativo"));
    const wss = new WebSocketServer({ server: srv });
    const send = (ws, m) => ws.readyState === 1 && ws.send(JSON.stringify(m));
    const all = m => clients.forEach((c, ws) => send(ws, m));
    const voiceState = () => {
      const v = {}; VOICE.forEach(n => v[n] = []);
      clients.forEach(c => { if (c.voice) v[c.voice].push({ id: c.id, name: c.name, sharing: c.sharing, forced: c.forced }); });
      return v;
    };
    const pushVoice = () => all({ t: "voice", voice: voiceState() });
    wss.on("connection", (ws, req) => {
      const c = { id: String(next++), name: "?", voice: null, sharing: false, forced: false,
        host: false };
      clients.set(ws, c);
      ws.on("message", raw => {
        let m; try { m = JSON.parse(raw); } catch { return; }
        if (m.t === "join") {
          c.name = String(m.name || "Anônimo").slice(0, 24);
          c.host = !!m.token && m.token === hostToken;
          send(ws, { t: "welcome", id: c.id, host: c.host, text: TEXT, voiceCh: VOICE, history: hist, voice: voiceState() });
        } else if (m.t === "chat" && hist[m.ch]) {
          const msg = { ch: m.ch, name: c.name, text: String(m.text || "").slice(0, 1000), ts: Date.now() };
          if (!msg.text.trim()) return;
          hist[m.ch].push(msg); if (hist[m.ch].length > 100) hist[m.ch].shift();
          all({ t: "chat", msg });
        } else if (m.t === "vjoin" && VOICE.includes(m.ch)) {
          const ids = [];
          clients.forEach(o => { if (o !== c && o.voice === m.ch) ids.push(o.id); });
          c.voice = m.ch; c.sharing = false;
          send(ws, { t: "vpeers", ids }); pushVoice();
        } else if (m.t === "vleave") { c.voice = null; c.sharing = false; pushVoice(); }
        else if (m.t === "share") { c.sharing = !!m.on; pushVoice(); }
        else if (m.t === "hostmute" && c.host) {
          clients.forEach((o, ows) => { if (o.id === m.id) { o.forced = !!m.on; send(ows, { t: "forcemute", on: o.forced }); } });
          pushVoice();
        }
        else if (m.t === "signal") {
          clients.forEach((o, ows) => { if (o.id === m.to) send(ows, { t: "signal", from: c.id, data: m.data }); });
        }
      });
      ws.on("close", () => { clients.delete(ws); pushVoice(); });
    });
    srv.once("error", reject);
    srv.listen(port, "0.0.0.0", () => { running = srv; resolve(); });
  });
}
module.exports = { startServer };
