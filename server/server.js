"use strict";
const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const { Pool } = require("pg");

const DB = process.env.DATABASE_URL || "";
const pool = new Pool({
  connectionString: DB, max: 5,
  ssl: DB && !/localhost|127\.0\.0\.1/.test(DB) ? { rejectUnauthorized: false } : false
});
pool.on("error", e => console.error("pg:", e.message));
const q = (t, p) => pool.query(t, p);

const SCHEMA = `
create table if not exists users(id serial primary key, username text not null, uname_l text unique not null, pass text not null, created_at timestamptz default now());
create table if not exists sessions(token text primary key, user_id int references users(id) on delete cascade, created_at timestamptz default now());
create table if not exists servers(id serial primary key, name text not null, owner_id int references users(id), invite text unique not null, created_at timestamptz default now());
create table if not exists members(server_id int references servers(id) on delete cascade, user_id int references users(id) on delete cascade, role text not null default 'member', primary key(server_id, user_id));
create table if not exists channels(id serial primary key, server_id int references servers(id) on delete cascade, name text not null, kind text not null);
create table if not exists messages(id bigserial primary key, channel_id int references channels(id) on delete cascade, user_id int references users(id) on delete set null, name text not null, text text not null, ts timestamptz default now());
create index if not exists msg_ch on messages(channel_id, id desc);
`;
const ready = q(SCHEMA).then(() => console.log("Banco pronto")).catch(e => { console.error("Erro no banco:", e.message); throw e; });
ready.catch(() => {});

/* ---------- senhas e sessões ---------- */
const scrypt = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw, salt, 64, (e, k) => e ? rej(e) : res(k.toString("hex"))));
async function hashPw(pw) { const salt = crypto.randomBytes(16).toString("hex"); return salt + ":" + await scrypt(pw, salt); }
async function checkPw(pw, stored) {
  const [salt, h] = String(stored).split(":");
  const k = await scrypt(pw, salt);
  return crypto.timingSafeEqual(Buffer.from(k, "hex"), Buffer.from(h, "hex"));
}
const sha = t => crypto.createHash("sha256").update(t).digest("hex");
const tries = new Map();
function limited(ip) {
  const now = Date.now();
  const a = (tries.get(ip) || []).filter(t => now - t < 60000); a.push(now); tries.set(ip, a);
  return a.length > 10;
}

/* ---------- estado em memória ---------- */
const conns = new Map();
let seq = 1;
const send = (ws, m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
const online = uid => { for (const c of conns.values()) if (c.user && c.user.id === uid) return true; return false; };
const chanCache = new Map();
async function chanInfo(id) {
  id = Number(id); if (!Number.isInteger(id)) return null;
  if (chanCache.has(id)) return chanCache.get(id);
  const r = await q("select id, server_id, name, kind from channels where id=$1", [id]);
  const v = r.rows[0] || null; if (v) chanCache.set(id, v); return v;
}
async function refresh(c) {
  const r = await q("select server_id, role from members where user_id=$1", [c.user.id]);
  c.roles = new Map(r.rows.map(a => [a.server_id, a.role]));
}
async function loadState(uid) {
  const sv = await q("select s.id, s.name, s.invite, m.role from servers s join members m on m.server_id=s.id where m.user_id=$1 order by s.id", [uid]);
  const ids = sv.rows.map(r => r.id);
  if (!ids.length) return [];
  const ch = await q("select id, server_id, name, kind from channels where server_id = any($1) order by id", [ids]);
  const mem = await q("select m.server_id, u.id, u.username, m.role from members m join users u on u.id=m.user_id where m.server_id = any($1) order by u.username", [ids]);
  return sv.rows.map(s => ({
    id: s.id, name: s.name, invite: s.invite, role: s.role,
    channels: ch.rows.filter(c => c.server_id === s.id).map(c => ({ id: c.id, name: c.name, kind: c.kind })),
    members: mem.rows.filter(x => x.server_id === s.id).map(x => ({ id: x.id, name: x.username, role: x.role, online: online(x.id) }))
  }));
}
function voiceState(sid) {
  const v = {};
  for (const c of conns.values()) {
    if (c.user && c.voice && c.voice.server === sid)
      (v[c.voice.channel] = v[c.voice.channel] || []).push({ id: c.cid, uid: c.user.id, name: c.user.username, sharing: c.sharing, cam: c.cam, forced: c.forced });
  }
  return v;
}
function pushVoice(sid) {
  const v = voiceState(sid);
  for (const [ws, c] of conns) if (c.user && c.roles.has(sid)) send(ws, { t: "voice", server: sid, voice: v });
}
async function pushState(sid, selWs, selId) {
  const r = await q("select user_id from members where server_id=$1", [sid]);
  const ids = new Set(r.rows.map(x => x.user_id));
  for (const [w, x] of conns) {
    if (!x.user || !ids.has(x.user.id)) continue;
    await refresh(x);
    const m = { t: "state", servers: await loadState(x.user.id) };
    if (w === selWs) m.select = selId;
    send(w, m);
    send(w, { t: "voice", server: sid, voice: voiceState(sid) });
  }
}
function presence(uid, on) {
  for (const [ws, c] of conns) if (c.user && c.user.id !== uid) send(ws, { t: "presence", uid, on });
}

/* ---------- autenticação ---------- */
async function finishAuth(ws, c, user, token) {
  c.user = user; await refresh(c);
  send(ws, { t: "auth", token, me: user, cid: c.cid, servers: await loadState(user.id) });
  for (const sid of c.roles.keys()) send(ws, { t: "voice", server: sid, voice: voiceState(sid) });
  presence(user.id, true);
}
async function newSession(c, user) {
  const token = crypto.randomBytes(32).toString("hex");
  await q("insert into sessions(token, user_id) values($1,$2)", [sha(token), user.id]);
  c.th = sha(token); return token;
}
async function authCmd(ws, c, m) {
  if (limited(c.ip)) return send(ws, { t: "autherr", msg: "Muitas tentativas. Espere um minuto." });
  const username = String(m.username || "").trim(), password = String(m.password || "");
  if (!/^[A-Za-z0-9_.]{3,20}$/.test(username)) return send(ws, { t: "autherr", msg: "Usuário: 3 a 20 letras, números, _ ou ." });
  if (password.length < 6 || password.length > 100) return send(ws, { t: "autherr", msg: "A senha precisa ter de 6 a 100 caracteres." });
  const ul = username.toLowerCase();
  if (m.t === "register") {
    const ex = await q("select 1 from users where uname_l=$1", [ul]);
    if (ex.rows.length) return send(ws, { t: "autherr", msg: "Esse nome de usuário já existe." });
    const r = await q("insert into users(username, uname_l, pass) values($1,$2,$3) returning id, username", [username, ul, await hashPw(password)]);
    const user = { id: r.rows[0].id, username: r.rows[0].username };
    return finishAuth(ws, c, user, await newSession(c, user));
  }
  const r = await q("select id, username, pass from users where uname_l=$1", [ul]);
  if (!r.rows.length || !(await checkPw(password, r.rows[0].pass))) return send(ws, { t: "autherr", msg: "Usuário ou senha incorretos." });
  const user = { id: r.rows[0].id, username: r.rows[0].username };
  return finishAuth(ws, c, user, await newSession(c, user));
}
async function resume(ws, c, m) {
  const r = await q("select u.id, u.username from sessions s join users u on u.id=s.user_id where s.token=$1", [sha(String(m.token || ""))]);
  if (!r.rows.length) return send(ws, { t: "autherr", msg: "Sessão expirada. Entre novamente." });
  c.th = sha(String(m.token));
  return finishAuth(ws, c, { id: r.rows[0].id, username: r.rows[0].username }, String(m.token));
}

/* ---------- comandos ---------- */
const slug = s => String(s || "").trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9\u00c0-\u017f_-]/g, "").slice(0, 24);
async function handle(ws, c, m) {
  await ready;
  if (m.t === "register" || m.t === "login") return authCmd(ws, c, m);
  if (m.t === "resume") return resume(ws, c, m);
  if (!c.user) return;
  const uid = c.user.id;
  switch (m.t) {
    case "logout": {
      if (c.th) await q("delete from sessions where token=$1", [c.th]);
      break;
    }
    case "server.create": {
      const name = String(m.name || "").trim().slice(0, 32);
      if (name.length < 2) break;
      let sid = null;
      for (let i = 0; i < 5 && sid === null; i++) {
        try {
          const r = await q("insert into servers(name, owner_id, invite) values($1,$2,$3) returning id", [name, uid, crypto.randomBytes(4).toString("hex")]);
          sid = r.rows[0].id;
        } catch (e) { if (e.code !== "23505") throw e; }
      }
      if (sid === null) break;
      await q("insert into members(server_id, user_id, role) values($1,$2,'owner')", [sid, uid]);
      await q("insert into channels(server_id, name, kind) values($1,'geral','text'),($1,'Sala 1','voice'),($1,'Sala 2','voice')", [sid]);
      await pushState(sid, ws, sid);
      break;
    }
    case "server.join": {
      const r = await q("select id from servers where invite=$1", [String(m.code || "").trim().toLowerCase()]);
      if (!r.rows.length) return send(ws, { t: "err", msg: "Convite inválido." });
      const sid = r.rows[0].id;
      await q("insert into members(server_id, user_id, role) values($1,$2,'member') on conflict do nothing", [sid, uid]);
      await pushState(sid, ws, sid);
      break;
    }
    case "channel.create": {
      const sid = Number(m.server), role = c.roles.get(sid);
      if (role !== "owner" && role !== "admin") break;
      const kind = m.kind === "voice" ? "voice" : "text";
      const name = kind === "text" ? slug(m.name) : String(m.name || "").trim().slice(0, 24);
      if (!name) break;
      await q("insert into channels(server_id, name, kind) values($1,$2,$3)", [sid, name, kind]);
      await pushState(sid);
      break;
    }
    case "history": {
      const ci = await chanInfo(m.ch);
      if (!ci || ci.kind !== "text" || !c.roles.has(ci.server_id)) break;
      const r = await q("select id, user_id as uid, name, text, ts from messages where channel_id=$1 order by id desc limit 60", [ci.id]);
      send(ws, { t: "history", ch: ci.id, msgs: r.rows.reverse().map(x => ({ ...x, ch: ci.id })) });
      break;
    }
    case "chat": {
      const ci = await chanInfo(m.ch);
      if (!ci || ci.kind !== "text" || !c.roles.has(ci.server_id)) break;
      const text = String(m.text || "").slice(0, 2000);
      if (!text.trim()) break;
      const r = await q("insert into messages(channel_id, user_id, name, text) values($1,$2,$3,$4) returning id, ts", [ci.id, uid, c.user.username, text]);
      const msg = { id: r.rows[0].id, ch: ci.id, uid, name: c.user.username, text, ts: r.rows[0].ts };
      for (const [w, x] of conns) if (x.user && x.roles.has(ci.server_id)) send(w, { t: "chat", msg });
      break;
    }
    case "vjoin": {
      const ci = await chanInfo(m.ch);
      if (!ci || ci.kind !== "voice" || !c.roles.has(ci.server_id)) break;
      const old = c.voice ? c.voice.server : null;
      const ids = [];
      for (const x of conns.values()) if (x !== c && x.voice && x.voice.channel === ci.id) ids.push(x.cid);
      c.voice = { server: ci.server_id, channel: ci.id }; c.sharing = false; c.cam = false;
      send(ws, { t: "vpeers", ids });
      if (old !== null && old !== ci.server_id) pushVoice(old);
      pushVoice(ci.server_id);
      break;
    }
    case "vleave": {
      if (!c.voice) break;
      const sid = c.voice.server; c.voice = null; c.sharing = false; c.cam = false; pushVoice(sid);
      break;
    }
    case "share": { if (c.voice) { c.sharing = !!m.on; pushVoice(c.voice.server); } break; }
    case "cam": { if (c.voice) { c.cam = !!m.on; pushVoice(c.voice.server); } break; }
    case "signal": {
      if (!c.voice) break;
      for (const [tw, t] of conns) {
        if (t.cid === String(m.to) && t.voice && t.voice.channel === c.voice.channel) send(tw, { t: "signal", from: c.cid, data: m.data });
      }
      break;
    }
    case "hostmute":
    case "kick": {
      if (!c.voice) break;
      const sid = c.voice.server, role = c.roles.get(sid);
      if (role !== "owner" && role !== "admin") break;
      for (const [tw, t] of conns) {
        if (t.cid !== String(m.id) || !t.voice || t.voice.server !== sid) continue;
        if (t.roles.get(sid) === "owner" && role !== "owner") continue;
        if (m.t === "hostmute") { t.forced = !!m.on; send(tw, { t: "forcemute", on: t.forced }); }
        else { t.voice = null; t.sharing = false; t.cam = false; send(tw, { t: "vkicked" }); }
      }
      pushVoice(sid);
      break;
    }
  }
}

/* ---------- servidor ---------- */
const srv = http.createServer((req, res) => { res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" }); res.end("Klap: servidor ativo"); });
const wss = new WebSocketServer({ server: srv });
wss.on("connection", (ws, req) => {
  const c = {
    cid: String(seq++), user: null, th: null, roles: new Map(), voice: null, sharing: false, cam: false, forced: false,
    q: Promise.resolve(), ip: (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress
  };
  conns.set(ws, c); ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("message", raw => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    c.q = c.q.then(() => handle(ws, c, m)).catch(e => { console.error(e); send(ws, { t: "err", msg: "Algo deu errado no servidor." }); });
  });
  ws.on("close", () => {
    conns.delete(ws);
    if (c.voice) { const sid = c.voice.server; c.voice = null; pushVoice(sid); }
    if (c.user && !online(c.user.id)) presence(c.user.id, false);
  });
});
setInterval(() => {
  for (const ws of conns.keys()) { if (ws.isAlive === false) { ws.terminate(); continue; } ws.isAlive = false; ws.ping(); }
}, 30000);
srv.listen(process.env.PORT || 3000, () => console.log("Klap ativo"));
