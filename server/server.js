"use strict";
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const { Pool } = require("pg");

const DB = process.env.DATABASE_URL || "";
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const pool = new Pool({
  connectionString: DB, max: 5,
  ssl: DB && !/localhost|127\.0\.0\.1/.test(DB) ? { rejectUnauthorized: false } : false
});
pool.on("error", e => console.error("pg:", e.message));
const q = (t, p) => pool.query(t, p);

/* permissões dos cargos */
const P = { SERVER: 1, CHANNELS: 2, ROLES: 4, KICK: 8, MUTE: 16, INVITE: 32, SEND: 64, DISCONNECT: 128, ADMIN: 256, DELMSG: 512, BAN: 1024, MOVE: 2048 };
const ALL = 4095, DEFAULT_PERMS = P.INVITE | P.SEND;

const SCHEMA = `
create table if not exists users(id serial primary key, username text not null, uname_l text unique not null, pass text not null, created_at timestamptz default now());
alter table users add column if not exists email text;
alter table users add column if not exists email_l text;
alter table users add column if not exists google_sub text;
alter table users add column if not exists display text;
alter table users add column if not exists pronouns text;
alter table users add column if not exists bio text;
alter table users add column if not exists banner_color text;
alter table users add column if not exists accent text;
alter table users add column if not exists avatar bytea;
alter table users add column if not exists av_v int default 0;
alter table users add column if not exists banner bytea;
alter table users add column if not exists bn_v int default 0;
alter table users add column if not exists email_verified boolean default false;
create unique index if not exists users_email on users(email_l);
create unique index if not exists users_gsub on users(google_sub);
create table if not exists email_tokens(token_hash text primary key, user_id int not null, email text not null, expires bigint not null);
create table if not exists sessions(token text primary key, user_id int references users(id) on delete cascade, created_at timestamptz default now());
create table if not exists servers(id serial primary key, name text not null, owner_id int references users(id), invite text unique not null, created_at timestamptz default now());
alter table servers add column if not exists icon bytea;
alter table servers add column if not exists ic_v int default 0;
create table if not exists members(server_id int references servers(id) on delete cascade, user_id int references users(id) on delete cascade, role text not null default 'member', primary key(server_id, user_id));
create table if not exists roles(id serial primary key, server_id int not null, name text not null, color text, perms int not null default 0, is_default boolean not null default false);
create table if not exists member_roles(server_id int not null, user_id int not null, role_id int not null, primary key(user_id, role_id));
create table if not exists channels(id serial primary key, server_id int references servers(id) on delete cascade, name text not null, kind text not null);
create table if not exists messages(id bigserial primary key, channel_id int references channels(id) on delete cascade, user_id int references users(id) on delete set null, name text not null, text text not null, ts timestamptz default now());
create index if not exists msg_ch on messages(channel_id, id desc);
create table if not exists friendships(a int not null, b int not null, requester int not null, status text not null, primary key(a, b));
create table if not exists dm_messages(id bigserial primary key, a int not null, b int not null, user_id int, name text, text text not null, ts timestamptz default now());
create index if not exists dm_ab on dm_messages(a, b, id desc);
alter table users add column if not exists display_l text;
alter table messages add column if not exists att jsonb;
alter table dm_messages add column if not exists att jsonb;
create table if not exists bans(server_id int not null, user_id int not null, primary key(server_id, user_id));
create table if not exists files(key text primary key, user_id int, name text, mime text, size int, data bytea, created_at timestamptz default now());
alter table messages add column if not exists edited boolean default false;
alter table messages add column if not exists reply jsonb;
alter table messages add column if not exists pinned boolean default false;
alter table dm_messages add column if not exists edited boolean default false;
alter table dm_messages add column if not exists reply jsonb;
alter table dm_messages add column if not exists pinned boolean default false;
create table if not exists reactions(kind text not null, msg_id bigint not null, user_id int not null, emoji text not null, primary key(kind, msg_id, user_id, emoji));
update users set display_l=lower(display) where display is not null and display<>'' and display_l is null;
`;
const ready = q(SCHEMA).then(() => console.log("Banco pronto")).catch(e => { console.error("Erro no banco:", e.message); throw e; });
ready.catch(() => {});

/* ---------- utilidades ---------- */
const scrypt = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw, salt, 64, (e, k) => e ? rej(e) : res(k.toString("hex"))));
async function hashPw(pw) { const salt = crypto.randomBytes(16).toString("hex"); return salt + ":" + await scrypt(pw, salt); }
async function checkPw(pw, stored) {
  const [salt, h] = String(stored).split(":");
  if (!salt || !h) return false;
  const k = await scrypt(pw, salt);
  return crypto.timingSafeEqual(Buffer.from(k, "hex"), Buffer.from(h, "hex"));
}
/* ---------- e-mail de verdade (Brevo, por HTTPS) ---------- */
const dns = require("dns").promises;
const BREVO_KEY = process.env.BREVO_API_KEY || "", MAIL_FROM = process.env.MAIL_FROM || "", MAIL_NAME = process.env.MAIL_FROM_NAME || "Klap";
const MAIL_ON = !!(BREVO_KEY && MAIL_FROM);
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\/$/, "");
function postJson(host, path, headers, body) {
  return new Promise(res => {
    const data = JSON.stringify(body);
    const r = https.request({ host, path, method: "POST", headers: Object.assign({}, headers, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) }) }, resp => {
      let b = ""; resp.on("data", d => b += d); resp.on("end", () => res({ status: resp.statusCode, body: b }));
    });
    r.on("error", e => res({ status: 0, body: String(e.message) }));
    r.setTimeout(15000, () => r.destroy(new Error("tempo esgotado")));
    r.write(data); r.end();
  });
}
async function sendMail(to, subject, html) {
  if (!MAIL_ON) return false;
  const r = await postJson("api.brevo.com", "/v3/smtp/email", { "api-key": BREVO_KEY, accept: "application/json" },
    { sender: { name: MAIL_NAME, email: MAIL_FROM }, to: [{ email: to }], subject, htmlContent: html });
  if (r.status >= 200 && r.status < 300) return true;
  console.error("brevo:", r.status, String(r.body).slice(0, 200)); return false;
}
async function mailDomainOk(email) {
  if (process.env.SKIP_MX) return true;
  try {
    const mx = await Promise.race([dns.resolveMx(email.split("@")[1]), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 4000))]);
    return mx.length > 0;
  } catch (e) { return !/ENOTFOUND|ENODATA|NXDOMAIN/i.test(String(e.code || e.message)); }
}
async function sendVerify(user) {
  const token = crypto.randomBytes(24).toString("hex");
  await q("delete from email_tokens where user_id=$1", [user.id]);
  await q("insert into email_tokens(token_hash, user_id, email, expires) values($1,$2,$3,$4)", [sha(token), user.id, user.email, Date.now() + 86400000]);
  const link = PUBLIC_URL + "/verify?t=" + token;
  const html = '<div style="font-family:Segoe UI,Arial,sans-serif;max-width:480px;margin:auto;padding:24px;color:#14202b">' +
    '<h2 style="color:#6757f0;margin:0 0 12px">Klap</h2><p>Olá, <b>' + String(user.username).replace(/[<>&]/g, "") + '</b>! Confirme o seu e-mail para ativar a conta.</p>' +
    '<p><a href="' + link + '" style="background:#6757f0;color:#fff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:600;display:inline-block">Confirmar e-mail</a></p>' +
    '<p style="color:#667">Se o botão não abrir, copie este link no navegador:<br>' + link + '</p><p style="color:#667">Se não foi você, ignore este e-mail. O link vale por 24 horas.</p></div>';
  return sendMail(user.email, "Confirme seu e-mail no Klap", html);
}
const resends = new Map();
const sha = t => crypto.createHash("sha256").update(t).digest("hex");
const tries = new Map();
function limited(ip) {
  const now = Date.now();
  const a = (tries.get(ip) || []).filter(t => now - t < 60000); a.push(now); tries.set(ip, a);
  return a.length > 10;
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const clip = (s, n) => String(s == null ? "" : s).trim().slice(0, n);
const colorOk = c => /^#[0-9a-fA-F]{6}$/.test(String(c || "")) ? String(c) : null;
function parseImg(d, max) {
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(d || ""));
  if (!m) return null;
  const b = Buffer.from(m[2], "base64");
  return b.length && b.length <= max ? b : null;
}
const sniff = b => b[0] === 0x89 ? "image/png" : (b[0] === 0xff ? "image/jpeg" : "image/webp");
function getJson(url) {
  return new Promise((res, rej) => {
    https.get(url, r => { let b = ""; r.on("data", d => b += d); r.on("end", () => { try { res({ status: r.statusCode, body: JSON.parse(b) }); } catch (e) { rej(e); } }); }).on("error", rej);
  });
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
function calcPerms(role, roleRows, myIds) {
  if (role === "owner" || role === "admin") return ALL;
  const def = roleRows.find(x => x.is_default);
  let p = def ? def.perms : DEFAULT_PERMS;
  for (const x of roleRows) if (myIds.includes(x.id)) p |= x.perms;
  if (p & P.ADMIN) return ALL;
  return p & ALL;
}
async function refresh(c) {
  const m = await q("select server_id, role from members where user_id=$1", [c.user.id]);
  c.roles = new Map();
  const ids = m.rows.map(r => r.server_id);
  if (!ids.length) return;
  const rr = await q("select id, server_id, perms, is_default from roles where server_id = any($1)", [ids]);
  const mr = await q("select server_id, role_id from member_roles where user_id=$1", [c.user.id]);
  for (const r of m.rows)
    c.roles.set(r.server_id, { role: r.role, perms: calcPerms(r.role,
      rr.rows.filter(x => x.server_id === r.server_id), mr.rows.filter(x => x.server_id === r.server_id).map(x => x.role_id)) });
}
const need = (c, sid, bit) => { const r = c.roles.get(sid); return !!r && (r.perms & bit) === bit; };
const myPerms = (c, sid) => { const r = c.roles.get(sid); return r ? r.perms : 0; };

async function loadState(uid) {
  const sv = await q("select s.id, s.name, s.invite, s.owner_id, s.ic_v, m.role from servers s join members m on m.server_id=s.id where m.user_id=$1 order by s.id", [uid]);
  const ids = sv.rows.map(r => r.id);
  if (!ids.length) return [];
  const ch = await q("select id, server_id, name, kind from channels where server_id = any($1) order by id", [ids]);
  const mem = await q("select m.server_id, u.id, u.username, u.display, u.av_v, m.role from members m join users u on u.id=m.user_id where m.server_id = any($1) order by u.username", [ids]);
  const rl = await q("select id, server_id, name, color, perms, is_default from roles where server_id = any($1) order by id", [ids]);
  const mr = await q("select server_id, user_id, role_id from member_roles where server_id = any($1)", [ids]);
  const bn = await q("select b.server_id, u.id, u.username from bans b join users u on u.id=b.user_id where b.server_id = any($1)", [ids]);
  return sv.rows.map(s => {
    const roles = rl.rows.filter(r => r.server_id === s.id);
    const perms = calcPerms(s.role, roles, mr.rows.filter(x => x.server_id === s.id && x.user_id === uid).map(x => x.role_id));
    return {
      id: s.id, name: s.name, ic: s.ic_v || 0, owner: s.owner_id, role: s.role, perms,
      invite: (perms & P.INVITE) ? s.invite : null,
      bans: (perms & P.BAN) ? bn.rows.filter(b => b.server_id === s.id).map(b => ({ id: b.id, name: b.username })) : [],
      roles: roles.map(r => ({ id: r.id, name: r.name, color: r.color, perms: r.perms, def: !!r.is_default })),
      channels: ch.rows.filter(c => c.server_id === s.id).map(c => ({ id: c.id, name: c.name, kind: c.kind })),
      members: mem.rows.filter(x => x.server_id === s.id).map(x => ({
        id: x.id, name: x.username, display: x.display || "", av: x.av_v || 0, role: x.role,
        roles: mr.rows.filter(y => y.server_id === s.id && y.user_id === x.id).map(y => y.role_id), online: online(x.id) }))
    };
  });
}
function voiceState(sid) {
  const v = {};
  for (const c of conns.values()) {
    if (c.user && c.voice && c.voice.server === sid)
      (v[c.voice.channel] = v[c.voice.channel] || []).push({ id: c.cid, uid: c.user.id, name: c.user.username, sharing: c.sharing, cam: c.cam, forced: c.forced, sdeaf: c.sdeaf, mute: !!c.smute, deaf: !!c.sdf });
  }
  return v;
}
function pushVoice(sid) {
  const v = voiceState(sid);
  for (const [ws, c] of conns) if (c.user && c.roles.has(sid)) send(ws, { t: "voice", server: sid, voice: v });
}
async function sendState(ws, x, extra) {
  await refresh(x);
  send(ws, Object.assign({ t: "state", servers: await loadState(x.user.id) }, extra || {}));
}
async function pushState(sid, selWs, selId) {
  const r = await q("select user_id from members where server_id=$1", [sid]);
  const ids = new Set(r.rows.map(x => x.user_id));
  for (const [w, x] of conns) {
    if (!x.user || !ids.has(x.user.id)) continue;
    await sendState(w, x, w === selWs ? { select: selId } : null);
    send(w, { t: "voice", server: sid, voice: voiceState(sid) });
  }
}
const userAct = new Map();
function presence(uid, on) { for (const [ws, c] of conns) if (c.user && c.user.id !== uid) send(ws, { t: "presence", uid, on }); }
function pushUser(row) {
  const u = { id: row.id, name: row.username, display: row.display || "", av: row.av_v || 0, bn: row.bn_v || 0 };
  for (const [ws, c] of conns) if (c.user) send(ws, { t: "userupd", u });
}

/* ---------- amigos e mensagens diretas ---------- */
const pair = (x, y) => x < y ? [x, y] : [y, x];
async function friendList(uid) {
  const r = await q("select f.requester, f.status, u.id, u.username, u.display, u.av_v from friendships f join users u on u.id = (case when f.a=$1 then f.b else f.a end) where f.a=$1 or f.b=$1", [uid]);
  return r.rows.map(x => ({ id: x.id, name: x.username, display: x.display || "", av: x.av_v || 0,
    status: x.status === "accepted" ? "friend" : (x.requester === uid ? "out" : "in"), online: online(x.id) }));
}
async function pushFriends(uid) {
  const list = await friendList(uid);
  for (const [w, c] of conns) if (c.user && c.user.id === uid) send(w, { t: "friends", list });
}
async function dmList(uid) {
  const r = await q("select (case when a=$1 then b else a end) as peer, max(id) as last from dm_messages where a=$1 or b=$1 group by (case when a=$1 then b else a end) order by last desc limit 30", [uid]);
  const ids = r.rows.map(x => x.peer);
  if (!ids.length) return [];
  const u = await q("select id, username, display, av_v from users where id = any($1)", [ids]);
  return ids.map(id => u.rows.find(x => x.id === id)).filter(Boolean)
    .map(x => ({ id: x.id, name: x.username, display: x.display || "", av: x.av_v || 0, online: online(x.id) }));
}
async function canDm(a, b) {
  if (a === b) return false;
  const [x, y] = pair(a, b);
  const f = await q("select 1 from friendships where a=$1 and b=$2 and status='accepted'", [x, y]);
  if (f.rows.length) return true;
  const s = await q("select 1 from members p join members o on o.server_id=p.server_id where p.user_id=$1 and o.user_id=$2", [a, b]);
  return s.rows.length > 0;
}

/* ---------- reações, respostas, edição, fixar ---------- */
const TBL = { m: "messages", d: "dm_messages" };
const EMO_OK = s => { const t = String(s || ""); return t.length > 0 && t.length <= 16 && !/[<>&"'\s]/.test(t); };
async function withRx(kind, rows) {
  if (!rows.length) return rows;
  const r = await q("select msg_id, emoji, user_id from reactions where kind=$1 and msg_id = any($2)", [kind, rows.map(x => Number(x.id))]);
  const map = new Map();
  for (const x of r.rows) { const k = Number(x.msg_id); if (!map.has(k)) map.set(k, {}); const o = map.get(k); (o[x.emoji] = o[x.emoji] || []).push(x.user_id); }
  return rows.map(x => Object.assign({}, x, { rx: map.get(Number(x.id)) || {} }));
}
async function rxOf(kind, id) { return (await withRx(kind, [{ id }]))[0].rx; }
async function replyRef(kind, ref, scope) {
  if (!ref || !Number.isFinite(Number(ref.id))) return null;
  const r = kind === "m"
    ? await q("select id, user_id, name, text, att from messages where id=$1 and channel_id=$2", [Number(ref.id), scope])
    : await q("select id, user_id, name, text, att from dm_messages where id=$1 and a=$2 and b=$3", [Number(ref.id), scope[0], scope[1]]);
  const x = r.rows[0]; if (!x) return null;
  return { id: Number(x.id), uid: x.user_id, name: x.name, text: String(x.text || "").slice(0, 120), att: !!x.att };
}

/* ---------- autenticação ---------- */
const meOf = r => ({ id: r.id, username: r.username, display: r.display || "", email: r.email || "", av: r.av_v || 0, bn: r.bn_v || 0 });
async function finishAuth(ws, c, row, token) {
  c.user = { id: row.id, username: row.username }; await refresh(c);
  send(ws, { t: "auth", token, me: meOf(row), cid: c.cid, servers: await loadState(row.id), google: !!GOOGLE_CLIENT_ID });
  send(ws, { t: "friends", list: await friendList(row.id) });
  send(ws, { t: "dms", list: await dmList(row.id) });
  for (const sid of c.roles.keys()) send(ws, { t: "voice", server: sid, voice: voiceState(sid) });
  send(ws, { t: "acts", list: [...userAct].map(([u, act]) => ({ uid: u, act })) });
  presence(row.id, true);
}
async function newSession(c, uid) {
  const token = crypto.randomBytes(32).toString("hex");
  await q("insert into sessions(token, user_id) values($1,$2)", [sha(token), uid]);
  c.th = sha(token); return token;
}
const USER_COLS = "id, username, display, email, email_l, email_verified, google_sub, av_v, bn_v, pass";
async function authCmd(ws, c, m) {
  if (limited(c.ip)) return send(ws, { t: "autherr", msg: "Muitas tentativas. Espere um minuto." });
  const password = String(m.password || "");
  if (m.t === "register") {
    const username = clip(m.username, 20), email = clip(m.email, 120).toLowerCase();
    if (!/^[A-Za-z0-9_.]{3,20}$/.test(username)) return send(ws, { t: "autherr", msg: "Usuário: 3 a 20 letras, números, _ ou ." });
    if (!EMAIL_RE.test(email)) return send(ws, { t: "autherr", msg: "Informe um e-mail válido." });
    if (password.length < 6 || password.length > 100) return send(ws, { t: "autherr", msg: "A senha precisa ter de 6 a 100 caracteres." });
    const ex = await q("select username, email_l from users where uname_l=$1 or email_l=$2 or display_l=$1", [username.toLowerCase(), email]);
    if (ex.rows.length) return send(ws, { t: "autherr", msg: ex.rows[0].email_l === email ? "Esse e-mail já está em uso." : "Esse nome de usuário já existe." });
    if (!MAIL_ON) return send(ws, { t: "autherr", msg: "O envio de e-mail ainda não foi configurado neste servidor, então não dá para criar contas (a confirmação por e-mail é obrigatória). Veja o LEIA-ME." });
    if (!(await mailDomainOk(email))) return send(ws, { t: "autherr", msg: "Esse e-mail parece não existir (o domínio não foi encontrado). Confira se digitou certo." });
    const r = await q("insert into users(username, uname_l, pass, email, email_l, email_verified) values($1,$2,$3,$4,$5,$6) returning " + USER_COLS, [username, username.toLowerCase(), await hashPw(password), email, email, !MAIL_ON]);
    if (!MAIL_ON) return finishAuth(ws, c, r.rows[0], await newSession(c, r.rows[0].id));
    if (!(await sendVerify({ id: r.rows[0].id, username, email }))) {
      await q("delete from users where id=$1", [r.rows[0].id]);
      return send(ws, { t: "autherr", msg: "Não consegui enviar o e-mail de confirmação agora. Confira o e-mail e tente de novo em instantes." });
    }
    return send(ws, { t: "verify", email });
  }
  const id = clip(m.username, 120).toLowerCase();
  if (!id || !password) return send(ws, { t: "autherr", msg: "Informe usuário (ou e-mail) e senha." });
  const r = await q("select " + USER_COLS + " from users where uname_l=$1 or email_l=$1", [id]);
  if (!r.rows.length || !(await checkPw(password, r.rows[0].pass))) return send(ws, { t: "autherr", msg: "Usuário ou senha incorretos." });
  const u = r.rows[0];
  if (MAIL_ON && u.email_l && !u.email_verified && !u.google_sub)
    return send(ws, { t: "autherr", msg: "Confirme o seu e-mail antes de entrar. Enviamos um link para " + u.email + ".", needVerify: true, user: u.username });
  return finishAuth(ws, c, u, await newSession(c, u.id));
}
async function googleAuth(ws, c, m) {
  if (!GOOGLE_CLIENT_ID) return send(ws, { t: "autherr", msg: "O login com Google não está configurado neste servidor." });
  if (limited(c.ip)) return send(ws, { t: "autherr", msg: "Muitas tentativas. Espere um minuto." });
  const g = await getJson("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(String(m.idToken || "")));
  const b = g.body || {};
  if (g.status !== 200 || b.aud !== GOOGLE_CLIENT_ID || String(b.email_verified) !== "true" || !b.sub || !b.email)
    return send(ws, { t: "autherr", msg: "Não consegui confirmar a sua conta Google." });
  const email = String(b.email).toLowerCase();
  let r = await q("select " + USER_COLS + " from users where google_sub=$1", [b.sub]);
  if (!r.rows.length) {
    r = await q("select " + USER_COLS + " from users where email_l=$1", [email]);
    if (r.rows.length) {
      // o Google confirmou que o e-mail é dele: assume a conta e invalida a senha antiga
      await q("update users set email_verified=true, google_sub=$1, pass=$2 where id=$3", [b.sub, await hashPw(crypto.randomBytes(16).toString("hex")), r.rows[0].id]);
      await q("delete from sessions where user_id=$1", [r.rows[0].id]);
    } else {
      let base = String(b.name || email.split("@")[0]).replace(/[^A-Za-z0-9_.]/g, "").slice(0, 16);
      if (base.length < 3) base = "user" + base;
      let made = null;
      for (let i = 0; i < 8 && !made; i++) {
        const un = i === 0 ? base : base.slice(0, 15) + Math.floor(Math.random() * 90 + 10) + (i > 3 ? Math.floor(Math.random() * 10) : "");
        const ex = await q("select 1 from users where uname_l=$1", [un.toLowerCase()]);
        if (ex.rows.length) continue;
        made = (await q("insert into users(username, uname_l, pass, email, email_l, google_sub, email_verified) values($1,$2,$3,$4,$5,$6,true) returning " + USER_COLS,
          [un, un.toLowerCase(), await hashPw(crypto.randomBytes(16).toString("hex")), email, email, b.sub])).rows[0];
      }
      if (!made) return send(ws, { t: "autherr", msg: "Não consegui criar a conta. Tente de novo." });
      r = { rows: [made] };
    }
  }
  return finishAuth(ws, c, r.rows[0], await newSession(c, r.rows[0].id));
}
async function resume(ws, c, m) {
  const r = await q("select u.id, u.username, u.display, u.email, u.av_v, u.bn_v from sessions s join users u on u.id=s.user_id where s.token=$1", [sha(String(m.token || ""))]);
  if (!r.rows.length) return send(ws, { t: "autherr", msg: "Sessão expirada. Entre novamente." });
  c.th = sha(String(m.token));
  return finishAuth(ws, c, r.rows[0], String(m.token));
}

/* ---------- comandos ---------- */
const slug = s => Array.from(String(s || "").trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9\u00c0-\u017f_\-\p{Extended_Pictographic}\u200d\ufe0f]/gu, "")).slice(0, 24).join("");
const err = (ws, msg) => send(ws, { t: "err", msg });
async function okAtt(a, uid) {
  if (!a || typeof a !== "object" || !/^[a-f0-9]{24}$/.test(String(a.key || ""))) return null;
  const r = await q("select key, name, mime, size from files where key=$1", [a.key]);
  return r.rows[0] || null;
}
async function handle(ws, c, m) {
  await ready;
  if (m.t === "register" || m.t === "login") return authCmd(ws, c, m);
  if (m.t === "resend") {
    const id = clip(m.username, 120).toLowerCase(), key = c.ip + "|" + id;
    if (Date.now() - (resends.get(key) || 0) < 60000) return send(ws, { t: "info", msg: "Espere um minuto antes de pedir outro e-mail." });
    resends.set(key, Date.now());
    const r = await q("select id, username, email, email_verified, google_sub from users where uname_l=$1 or email_l=$1", [id]);
    if (r.rows.length && MAIL_ON && !r.rows[0].email_verified && !r.rows[0].google_sub) await sendVerify(r.rows[0]);
    return send(ws, { t: "info", msg: "Se a conta existir e ainda estiver pendente, enviamos um novo e-mail de confirmação." });
  }
  if (m.t === "google") return googleAuth(ws, c, m);
  if (m.t === "resume") return resume(ws, c, m);
  if (!c.user) return;
  const uid = c.user.id;
  switch (m.t) {
    case "logout": {
      if (c.th) await q("delete from sessions where token=$1", [c.th]);
      const was = c.user; if (c.voice) { const sid = c.voice.server; c.voice = null; pushVoice(sid); }
      c.user = null; c.roles = new Map();
      if (was && !online(was.id)) { presence(was.id, false); if (userAct.delete(was.id)) for (const [w, x] of conns) if (x.user) send(w, { t: "activity", uid: was.id, act: null }); }
      try { ws.close(); } catch (e) { /* ignora */ }
      break;
    }

    /* ---- perfil ---- */
    case "profile.get": {
      const r = await q("select id, username, display, pronouns, bio, banner_color, accent, av_v, bn_v, created_at from users where id=$1", [Number(m.id)]);
      if (r.rows[0]) send(ws, { t: "profile", p: Object.assign({}, r.rows[0], { online: online(r.rows[0].id) }) });
      break;
    }
    case "profile.update": {
      const dn = clip(m.display, 32);
      if (dn) {
        const dup = await q("select 1 from users where id<>$1 and (display_l=$2 or uname_l=$2)", [uid, dn.toLowerCase()]);
        if (dup.rows.length) return err(ws, "Esse nome já está em uso por outra pessoa. Escolha um diferente.");
      }
      await q("update users set display=$1, display_l=$7, pronouns=$2, bio=$3, banner_color=$4, accent=$5 where id=$6",
        [dn, clip(m.pronouns, 24), clip(m.bio, 190), colorOk(m.banner_color), colorOk(m.accent), uid, dn ? dn.toLowerCase() : null]);
      const r = await q("select id, username, display, av_v, bn_v from users where id=$1", [uid]);
      pushUser(r.rows[0]); break;
    }
    case "profile.avatar":
    case "profile.banner": {
      const isAv = m.t === "profile.avatar";
      const buf = m.clear ? null : parseImg(m.data, isAv ? 250000 : 600000);
      if (!m.clear && !buf) return err(ws, "Imagem inválida ou grande demais.");
      if (isAv) await q("update users set avatar=$1, av_v=coalesce(av_v,0)+1 where id=$2", [buf, uid]);
      else await q("update users set banner=$1, bn_v=coalesce(bn_v,0)+1 where id=$2", [buf, uid]);
      const r = await q("select id, username, display, av_v, bn_v from users where id=$1", [uid]);
      pushUser(r.rows[0]); break;
    }
    case "account.email": {
      const email = clip(m.email, 120).toLowerCase();
      if (!EMAIL_RE.test(email)) return err(ws, "Informe um e-mail válido.");
      const ex = await q("select id from users where email_l=$1", [email]);
      if (ex.rows.length && ex.rows[0].id !== uid) return err(ws, "Esse e-mail já está em uso.");
      if (!(await mailDomainOk(email))) return err(ws, "Esse e-mail parece não existir.");
      await q("update users set email=$1, email_l=$1, email_verified=$2 where id=$3", [email, !MAIL_ON, uid]);
      if (MAIL_ON) { await sendVerify({ id: uid, username: c.user.username, email }); send(ws, { t: "info", msg: "Enviamos um e-mail de confirmação para " + email + "." }); }
      else send(ws, { t: "info", msg: "E-mail atualizado." });
      break;
    }

    case "activity": {
      const name = clip(m.name, 60);
      const icon = /^data:image\/png;base64,[A-Za-z0-9+/=]{20,14000}$/.test(String(m.icon || "")) ? m.icon : "";
      const act = name ? { name, icon } : null;
      if (act) userAct.set(uid, act); else userAct.delete(uid);
      for (const [w, x] of conns) if (x.user) send(w, { t: "activity", uid, act });
      break;
    }

    /* ---- amigos ---- */
    case "friend.add": {
      const r = await q("select id from users where uname_l=$1", [clip(m.username, 20).toLowerCase()]);
      if (!r.rows.length) return err(ws, "Não encontrei esse usuário.");
      const other = r.rows[0].id;
      if (other === uid) return err(ws, "Você não pode adicionar a si mesmo.");
      const [a, b] = pair(uid, other);
      const ex = await q("select requester, status from friendships where a=$1 and b=$2", [a, b]);
      if (ex.rows.length) {
        const f = ex.rows[0];
        if (f.status === "accepted") return err(ws, "Vocês já são amigos.");
        if (f.requester === uid) return err(ws, "Você já enviou um pedido para essa pessoa.");
        await q("update friendships set status='accepted' where a=$1 and b=$2", [a, b]);
      } else await q("insert into friendships(a, b, requester, status) values($1,$2,$3,'pending')", [a, b, uid]);
      await pushFriends(uid); await pushFriends(other); break;
    }
    case "friend.accept": {
      const other = Number(m.id), [a, b] = pair(uid, other);
      await q("update friendships set status='accepted' where a=$1 and b=$2 and requester=$3 and status='pending'", [a, b, other]);
      await pushFriends(uid); await pushFriends(other); break;
    }
    case "friend.remove": {
      const other = Number(m.id), [a, b] = pair(uid, other);
      await q("delete from friendships where a=$1 and b=$2", [a, b]);
      await pushFriends(uid); await pushFriends(other); break;
    }

    /* ---- mensagens diretas ---- */
    case "dm.history": {
      const peer = Number(m.peer);
      if (!(await canDm(uid, peer))) break;
      const [a, b] = pair(uid, peer);
      const r = await q("select id, user_id as uid, name, text, att, ts, edited, reply, pinned from dm_messages where a=$1 and b=$2 order by id desc limit 60", [a, b]);
      send(ws, { t: "dmhist", peer, msgs: await withRx("d", r.rows.reverse()) }); break;
    }
    case "dm.chat": {
      const peer = Number(m.peer), text = String(m.text || "").slice(0, 2000);
      const att = await okAtt(m.att, uid);
      if ((!text.trim() && !att) || !(await canDm(uid, peer))) break;
      const [a, b] = pair(uid, peer);
      const reply = await replyRef("d", m.reply, [a, b]);
      const r = await q("insert into dm_messages(a, b, user_id, name, text, att, reply) values($1,$2,$3,$4,$5,$6,$7) returning id, ts", [a, b, uid, c.user.username, text, att ? JSON.stringify(att) : null, reply ? JSON.stringify(reply) : null]);
      const msg = { id: r.rows[0].id, a, b, uid, name: c.user.username, text, att, reply, rx: {}, ts: r.rows[0].ts };
      for (const [w, x] of conns) if (x.user && (x.user.id === a || x.user.id === b)) send(w, { t: "dm", msg });
      break;
    }

    case "dm.delete": {
      const r = await q("select id, a, b, user_id from dm_messages where id=$1", [Number(m.id)]);
      const row = r.rows[0]; if (!row || row.user_id !== uid) break;
      await q("delete from dm_messages where id=$1", [row.id]); await q("delete from reactions where kind='d' and msg_id=$1", [row.id]);
      for (const [w, x] of conns) if (x.user && (x.user.id === row.a || x.user.id === row.b)) send(w, { t: "dmdel", a: row.a, b: row.b, id: row.id });
      break;
    }

    /* ---- servidores ---- */
    case "server.create": {
      const name = clip(m.name, 32);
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
      await q("insert into roles(server_id, name, color, perms, is_default) values($1,'@everyone',null,$2,true)", [sid, DEFAULT_PERMS]);
      await q("insert into channels(server_id, name, kind) values($1,'geral','text'),($1,'Sala 1','voice'),($1,'Sala 2','voice')", [sid]);
      await pushState(sid, ws, sid); break;
    }
    case "server.join": {
      const r = await q("select id from servers where invite=$1", [String(m.code || "").trim().toLowerCase()]);
      if (!r.rows.length) return err(ws, "Convite inválido.");
      const sid = r.rows[0].id;
      if ((await q("select 1 from bans where server_id=$1 and user_id=$2", [sid, uid])).rows.length) return err(ws, "Você foi banido deste servidor.");
      await q("insert into members(server_id, user_id, role) values($1,$2,'member') on conflict do nothing", [sid, uid]);
      await pushState(sid, ws, sid); break;
    }
    case "server.update": {
      const sid = Number(m.server); if (!need(c, sid, P.SERVER)) break;
      const name = clip(m.name, 32); if (name.length < 2) break;
      await q("update servers set name=$1 where id=$2", [name, sid]); await pushState(sid); break;
    }
    case "server.icon": {
      const sid = Number(m.server); if (!need(c, sid, P.SERVER)) break;
      const buf = m.clear ? null : parseImg(m.data, 250000);
      if (!m.clear && !buf) return err(ws, "Imagem inválida ou grande demais.");
      await q("update servers set icon=$1, ic_v=coalesce(ic_v,0)+1 where id=$2", [buf, sid]); await pushState(sid); break;
    }
    case "server.leave":
    case "server.delete": {
      const sid = Number(m.server), mine = c.roles.get(sid);
      if (!mine) break;
      if (m.t === "server.leave") {
        if (mine.role === "owner") return err(ws, "O dono não pode sair. Exclua o servidor ou passe o controle.");
        await q("delete from members where server_id=$1 and user_id=$2", [sid, uid]);
        await q("delete from member_roles where server_id=$1 and user_id=$2", [sid, uid]);
        if (c.voice && c.voice.server === sid) { c.voice = null; pushVoice(sid); }
        await sendState(ws, c); await pushState(sid); break;
      }
      if (mine.role !== "owner") break;
      const ids = [...conns.entries()].filter(([w, x]) => x.user && x.roles.has(sid));
      await q("delete from messages where channel_id in (select id from channels where server_id=$1)", [sid]);
      for (const t of ["member_roles", "roles", "members", "channels"]) await q("delete from " + t + " where server_id=$1", [sid]);
      await q("delete from servers where id=$1", [sid]);
      for (const [w, x] of conns) if (x.voice && x.voice.server === sid) x.voice = null;
      for (const [w, x] of ids) await sendState(w, x);
      break;
    }
    case "channel.create": {
      const sid = Number(m.server); if (!need(c, sid, P.CHANNELS)) break;
      const kind = m.kind === "voice" ? "voice" : "text";
      const name = kind === "text" ? slug(m.name) : clip(m.name, 24);
      if (!name) break;
      await q("insert into channels(server_id, name, kind) values($1,$2,$3)", [sid, name, kind]); await pushState(sid); break;
    }
    case "channel.update": {
      const ci = await chanInfo(m.id);
      if (!ci || !need(c, ci.server_id, P.CHANNELS)) break;
      const name = ci.kind === "text" ? slug(m.name) : Array.from(clip(m.name, 40)).slice(0, 24).join("");
      if (!name) return err(ws, "Dê um nome ao canal.");
      await q("update channels set name=$1 where id=$2", [name, ci.id]);
      chanCache.delete(ci.id); await pushState(ci.server_id); break;
    }
    case "invite.info": {
      const code = String(m.code || "").trim().toLowerCase();
      const r = await q("select s.id, s.name, s.ic_v, (select count(*) from members x where x.server_id=s.id) as n from servers s where s.invite=$1", [code]);
      if (!r.rows.length) return send(ws, { t: "invinfo", code, ok: false });
      const x = r.rows[0];
      send(ws, { t: "invinfo", code, ok: true, id: x.id, name: x.name, ic: x.ic_v || 0, n: Number(x.n) }); break;
    }
    case "channel.delete": {
      const ci = await chanInfo(m.id);
      if (!ci || !need(c, ci.server_id, P.CHANNELS)) break;
      await q("delete from messages where channel_id=$1", [ci.id]); await q("delete from channels where id=$1", [ci.id]);
      chanCache.delete(ci.id);
      for (const x of conns.values()) if (x.voice && x.voice.channel === ci.id) x.voice = null;
      await pushState(ci.server_id); pushVoice(ci.server_id); break;
    }

    /* ---- cargos e membros ---- */
    case "role.create": {
      const sid = Number(m.server); if (!need(c, sid, P.ROLES)) break;
      const name = clip(m.name, 24) || "Novo cargo";
      await q("insert into roles(server_id, name, color, perms, is_default) values($1,$2,$3,$4,false)",
        [sid, name, colorOk(m.color) || "#99aab5", (Number(m.perms) || 0) & ALL & myPerms(c, sid)]);
      await pushState(sid); break;
    }
    case "role.update": {
      const r = await q("select id, server_id, perms, is_default from roles where id=$1", [Number(m.id)]);
      const role = r.rows[0]; if (!role || !need(c, role.server_id, P.ROLES)) break;
      const mine = myPerms(c, role.server_id);
      if ((role.perms & ~mine) !== 0) return err(ws, "Você não pode editar um cargo com mais permissões que as suas.");
      const perms = (Number(m.perms) || 0) & ALL & mine;
      if (role.is_default) await q("update roles set perms=$1 where id=$2", [perms, role.id]);
      else await q("update roles set name=$1, color=$2, perms=$3 where id=$4", [clip(m.name, 24) || "Cargo", colorOk(m.color) || "#99aab5", perms, role.id]);
      await pushState(role.server_id); break;
    }
    case "role.delete": {
      const r = await q("select id, server_id, perms, is_default from roles where id=$1", [Number(m.id)]);
      const role = r.rows[0]; if (!role || role.is_default || !need(c, role.server_id, P.ROLES)) break;
      if ((role.perms & ~myPerms(c, role.server_id)) !== 0) return err(ws, "Você não pode apagar um cargo com mais permissões que as suas.");
      await q("delete from member_roles where role_id=$1", [role.id]); await q("delete from roles where id=$1", [role.id]);
      await pushState(role.server_id); break;
    }
    case "member.roles": {
      const sid = Number(m.server), target = Number(m.user);
      if (!need(c, sid, P.ROLES)) break;
      const mine = myPerms(c, sid);
      const all = await q("select id, perms, is_default from roles where server_id=$1", [sid]);
      const valid = new Map(all.rows.filter(x => !x.is_default).map(x => [x.id, x]));
      const want = [...new Set((Array.isArray(m.roles) ? m.roles : []).map(Number))].filter(id => valid.has(id));
      const cur = (await q("select role_id from member_roles where server_id=$1 and user_id=$2", [sid, target])).rows.map(x => x.role_id);
      const changed = [...want.filter(x => !cur.includes(x)), ...cur.filter(x => !want.includes(x))];
      for (const id of changed) { const rr = valid.get(id); if (rr && (rr.perms & ~mine) !== 0) return err(ws, "Você não pode mexer em cargos com mais permissões que as suas."); }
      await q("delete from member_roles where server_id=$1 and user_id=$2", [sid, target]);
      for (const id of want) await q("insert into member_roles(server_id, user_id, role_id) values($1,$2,$3)", [sid, target, id]);
      await pushState(sid); break;
    }
    case "member.kick": {
      const sid = Number(m.server), target = Number(m.user);
      if (!need(c, sid, P.KICK) || target === uid) break;
      const t = await q("select role from members where server_id=$1 and user_id=$2", [sid, target]);
      if (!t.rows.length || t.rows[0].role === "owner") break;
      await q("delete from members where server_id=$1 and user_id=$2", [sid, target]);
      await q("delete from member_roles where server_id=$1 and user_id=$2", [sid, target]);
      for (const [w, x] of conns) if (x.user && x.user.id === target) {
        if (x.voice && x.voice.server === sid) { x.voice = null; send(w, { t: "vkicked" }); }
        await sendState(w, x);
      }
      pushVoice(sid); await pushState(sid); break;
    }

    case "member.ban": {
      const sid = Number(m.server), target = Number(m.user);
      if (!need(c, sid, P.BAN) || target === uid) break;
      const t = await q("select role from members where server_id=$1 and user_id=$2", [sid, target]);
      if (!t.rows.length || t.rows[0].role === "owner") break;
      await q("insert into bans(server_id, user_id) values($1,$2) on conflict do nothing", [sid, target]);
      await q("delete from members where server_id=$1 and user_id=$2", [sid, target]);
      await q("delete from member_roles where server_id=$1 and user_id=$2", [sid, target]);
      for (const [w, x] of conns) if (x.user && x.user.id === target) {
        if (x.voice && x.voice.server === sid) { x.voice = null; send(w, { t: "vkicked" }); }
        await sendState(w, x);
      }
      pushVoice(sid); await pushState(sid); break;
    }
    case "member.unban": {
      const sid = Number(m.server); if (!need(c, sid, P.BAN)) break;
      await q("delete from bans where server_id=$1 and user_id=$2", [sid, Number(m.user)]); await pushState(sid); break;
    }

    /* ---- chat e voz ---- */
    case "history": {
      const ci = await chanInfo(m.ch);
      if (!ci || !c.roles.has(ci.server_id)) break;
      const r = await q("select id, user_id as uid, name, text, att, ts, edited, reply, pinned from messages where channel_id=$1 order by id desc limit 60", [ci.id]);
      send(ws, { t: "history", ch: ci.id, msgs: (await withRx("m", r.rows.reverse())).map(x => ({ ...x, ch: ci.id })) });
      break;
    }
    case "chat": {
      const ci = await chanInfo(m.ch);
      if (!ci || !need(c, ci.server_id, P.SEND)) break;
      const text = String(m.text || "").slice(0, 2000), att = await okAtt(m.att, uid);
      if (!text.trim() && !att) break;
      const reply = await replyRef("m", m.reply, ci.id);
      const r = await q("insert into messages(channel_id, user_id, name, text, att, reply) values($1,$2,$3,$4,$5,$6) returning id, ts", [ci.id, uid, c.user.username, text, att ? JSON.stringify(att) : null, reply ? JSON.stringify(reply) : null]);
      const msg = { id: r.rows[0].id, ch: ci.id, uid, name: c.user.username, text, att, reply, rx: {}, ts: r.rows[0].ts };
      for (const [w, x] of conns) if (x.user && x.roles.has(ci.server_id)) send(w, { t: "chat", msg });
      break;
    }
    case "msg.delete": {
      const ci = await chanInfo(m.ch);
      if (!ci || !c.roles.has(ci.server_id)) break;
      const r = await q("select user_id from messages where id=$1 and channel_id=$2", [Number(m.id), ci.id]);
      if (!r.rows.length) break;
      if (r.rows[0].user_id !== uid && !need(c, ci.server_id, P.DELMSG)) break;
      await q("delete from messages where id=$1", [Number(m.id)]);
      await q("delete from reactions where kind='m' and msg_id=$1", [Number(m.id)]);
      for (const [w, x] of conns) if (x.user && x.roles.has(ci.server_id)) send(w, { t: "msgdel", ch: ci.id, id: Number(m.id) });
      break;
    }
    case "msg.edit": {
      const ci = await chanInfo(m.ch);
      if (!ci || !c.roles.has(ci.server_id)) break;
      const text = String(m.text || "").slice(0, 2000); if (!text.trim()) break;
      const r = await q("update messages set text=$1, edited=true where id=$2 and channel_id=$3 and user_id=$4 returning id", [text, Number(m.id), ci.id, uid]);
      if (!r.rows.length) break;
      for (const [w, x] of conns) if (x.user && x.roles.has(ci.server_id)) send(w, { t: "msgedit", k: "m", ch: ci.id, id: Number(m.id), text });
      break;
    }
    case "dm.edit": {
      const text = String(m.text || "").slice(0, 2000); if (!text.trim()) break;
      const r = await q("update dm_messages set text=$1, edited=true where id=$2 and user_id=$3 returning id, a, b", [text, Number(m.id), uid]);
      if (!r.rows.length) break;
      const row = r.rows[0];
      for (const [w, x] of conns) if (x.user && (x.user.id === row.a || x.user.id === row.b)) send(w, { t: "msgedit", k: "d", a: row.a, b: row.b, id: row.id, text });
      break;
    }
    case "msg.pin": {
      const ci = await chanInfo(m.ch);
      if (!ci || !c.roles.has(ci.server_id) || !need(c, ci.server_id, P.DELMSG)) break;
      await q("update messages set pinned=$1 where id=$2 and channel_id=$3", [!!m.on, Number(m.id), ci.id]);
      for (const [w, x] of conns) if (x.user && x.roles.has(ci.server_id)) send(w, { t: "msgpin", k: "m", ch: ci.id, id: Number(m.id), on: !!m.on });
      break;
    }
    case "dm.pin": {
      const r = await q("select id, a, b from dm_messages where id=$1", [Number(m.id)]);
      const row = r.rows[0]; if (!row || (row.a !== uid && row.b !== uid)) break;
      await q("update dm_messages set pinned=$1 where id=$2", [!!m.on, row.id]);
      for (const [w, x] of conns) if (x.user && (x.user.id === row.a || x.user.id === row.b)) send(w, { t: "msgpin", k: "d", a: row.a, b: row.b, id: row.id, on: !!m.on });
      break;
    }
    case "react": {
      if (!EMO_OK(m.emoji)) break;
      const id = Number(m.id);
      if (m.k === "d") {
        const r = await q("select id, a, b from dm_messages where id=$1", [id]);
        const row = r.rows[0]; if (!row || (row.a !== uid && row.b !== uid)) break;
        const del = await q("delete from reactions where kind='d' and msg_id=$1 and user_id=$2 and emoji=$3", [id, uid, m.emoji]);
        if (!del.rowCount) await q("insert into reactions(kind, msg_id, user_id, emoji) values('d',$1,$2,$3) on conflict do nothing", [id, uid, m.emoji]);
        const rx = await rxOf("d", id);
        for (const [w, x] of conns) if (x.user && (x.user.id === row.a || x.user.id === row.b)) send(w, { t: "rx", k: "d", a: row.a, b: row.b, id, rx });
      } else {
        const ci = await chanInfo(m.ch);
        if (!ci || !c.roles.has(ci.server_id)) break;
        const r = await q("select id from messages where id=$1 and channel_id=$2", [id, ci.id]); if (!r.rows.length) break;
        const del = await q("delete from reactions where kind='m' and msg_id=$1 and user_id=$2 and emoji=$3", [id, uid, m.emoji]);
        if (!del.rowCount) await q("insert into reactions(kind, msg_id, user_id, emoji) values('m',$1,$2,$3) on conflict do nothing", [id, uid, m.emoji]);
        const rx = await rxOf("m", id);
        for (const [w, x] of conns) if (x.user && x.roles.has(ci.server_id)) send(w, { t: "rx", k: "m", ch: ci.id, id, rx });
      }
      break;
    }
    case "mstate": { c.smute = !!m.mute; c.sdf = !!m.deaf; if (c.voice) pushVoice(c.voice.server); break; }
    case "ping": send(ws, { t: "pong" }); break;
    case "bye": { try { ws.close(); } catch (e) { /* ignora */ } break; }
    case "vjoin": {
      const ci = await chanInfo(m.ch);
      if (!ci || ci.kind !== "voice" || !c.roles.has(ci.server_id)) break;
      for (const [ow, x] of conns) if (x !== c && x.user && x.user.id === uid && x.voice) {
        if (m.re) { const os = x.voice.server; x.voice = null; x.sharing = false; x.cam = false; pushVoice(os); try { ow.terminate(); } catch (e) { /* ignora */ } }
        else return send(ws, { t: "vdenied", msg: "Sua conta já está em uma call em outro aparelho. Saia de lá primeiro." });
      }
      const old = c.voice ? c.voice.server : null;
      const ids = [];
      for (const x of conns.values()) if (x !== c && x.voice && x.voice.channel === ci.id) ids.push(x.cid);
      c.voice = { server: ci.server_id, channel: ci.id }; c.sharing = false; c.cam = false; c.smute = !!m.mute; c.sdf = !!m.deaf;
      send(ws, { t: "vpeers", ids });
      send(ws, { t: "forcemute", on: !!c.forced }); send(ws, { t: "forcedeaf", on: !!c.sdeaf });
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
    case "hostdeaf": {
      if (!c.voice) break;
      const sid = c.voice.server; if (!need(c, sid, P.MUTE)) break;
      for (const [tw, t] of conns) {
        if (t.cid !== String(m.id) || !t.voice || t.voice.server !== sid) continue;
        const tr = t.roles.get(sid);
        if (tr && tr.role === "owner" && c.roles.get(sid).role !== "owner") continue;
        t.sdeaf = !!m.on; send(tw, { t: "forcedeaf", on: t.sdeaf });
      }
      pushVoice(sid); break;
    }
    case "move": {
      if (!c.voice) break;
      const sid = c.voice.server; if (!need(c, sid, P.MOVE)) break;
      const ci = await chanInfo(m.ch);
      if (!ci || ci.kind !== "voice" || ci.server_id !== sid) break;
      for (const [tw, t] of conns) {
        if (t.cid !== String(m.id) || !t.voice || t.voice.server !== sid || t.voice.channel === ci.id) continue;
        const tr = t.roles.get(sid);
        if (tr && tr.role === "owner" && c.roles.get(sid).role !== "owner") continue;
        t.voice = null; t.sharing = false; t.cam = false; send(tw, { t: "vmove", ch: ci.id });
      }
      pushVoice(sid); break;
    }
    case "hostmute":
    case "kick": {
      if (!c.voice) break;
      const sid = c.voice.server;
      if (!need(c, sid, m.t === "kick" ? P.DISCONNECT : P.MUTE)) break;
      for (const [tw, t] of conns) {
        if (t.cid !== String(m.id) || !t.voice || t.voice.server !== sid) continue;
        const tr = t.roles.get(sid);
        if (tr && tr.role === "owner" && c.roles.get(sid).role !== "owner") continue;
        if (m.t === "hostmute") { t.forced = !!m.on; send(tw, { t: "forcemute", on: t.forced }); }
        else { t.voice = null; t.sharing = false; t.cam = false; send(tw, { t: "vkicked" }); }
      }
      pushVoice(sid);
      break;
    }
  }
}

/* ---------- servidor ---------- */
const page = (res, code, title, text) => {
  res.writeHead(code, { "Content-Type": "text/html; charset=utf-8" });
  res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Klap</title>' +
    '<body style="font-family:Segoe UI,Arial,sans-serif;background:#0f1523;color:#e9eefb;display:grid;place-items:center;min-height:100vh;margin:0;text-align:center">' +
    '<div style="max-width:420px;padding:24px"><div style="width:64px;height:64px;border-radius:18px;background:#6757f0;margin:0 auto 18px;display:grid;place-items:center;font-size:34px;font-weight:800">K</div>' +
    '<h1 style="margin:0 0 8px">' + title + '</h1><p style="color:#8b99b8">' + text + '</p></div></body>');
};
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const IMG_OK = /^image\/(png|jpeg|gif|webp)$/;
const srv = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") { res.writeHead(204, CORS); return res.end(); }
  if (req.method === "POST" && (req.url || "").startsWith("/upload")) {
    const fail = (c, t) => { res.writeHead(c, Object.assign({ "Content-Type": "application/json" }, CORS)); res.end(JSON.stringify({ error: t })); };
    try {
      await ready;
      const tok = String(req.headers.authorization || "").replace(/^Bearer /, "");
      const u = await q("select user_id from sessions where token=$1", [sha(tok)]);
      if (!u.rows.length) return fail(401, "Sessão inválida.");
      const MAX = 8 * 1024 * 1024, chunks = []; let n = 0, over = false;
      req.on("data", d => { n += d.length; if (n > MAX) { over = true; req.destroy(); } else chunks.push(d); });
      req.on("error", () => {});
      await new Promise(r => { req.on("end", r); req.on("close", r); });
      if (over) return fail(413, "Arquivo grande demais (máximo 8 MB).");
      if (!n) return fail(400, "Arquivo vazio.");
      const url = new URL(req.url, "http://x");
      const name = String(url.searchParams.get("name") || "arquivo").replace(/[\\/\r\n"]/g, "_").slice(0, 120) || "arquivo";
      const mime = IMG_OK.test(String(req.headers["content-type"] || "")) ? String(req.headers["content-type"]) : "application/octet-stream";
      const key = crypto.randomBytes(12).toString("hex");
      await q("insert into files(key, user_id, name, mime, size, data) values($1,$2,$3,$4,$5,$6)", [key, u.rows[0].user_id, name, mime, n, Buffer.concat(chunks)]);
      res.writeHead(200, Object.assign({ "Content-Type": "application/json" }, CORS)); return res.end(JSON.stringify({ key, name, mime, size: n }));
    } catch (e) { return fail(500, "Falha ao enviar."); }
  }
  const fm = /^\/f\/([a-f0-9]{24})/.exec(req.url || "");
  if (fm) {
    try {
      await ready;
      const r = await q("select name, mime, data from files where key=$1", [fm[1]]);
      if (!r.rows.length) { res.writeHead(404, CORS); return res.end(); }
      const f = r.rows[0], inline = IMG_OK.test(f.mime);
      res.writeHead(200, Object.assign({ "Content-Type": f.mime, "X-Content-Type-Options": "nosniff", "Cache-Control": "public, max-age=31536000, immutable",
        "Content-Disposition": (inline ? "inline" : "attachment") + "; filename*=UTF-8''" + encodeURIComponent(f.name) }, CORS));
      return res.end(f.data);
    } catch (e) { res.writeHead(500, CORS); return res.end(); }
  }
  const v = /^\/verify\?t=([a-f0-9]{48})/.exec(req.url || "");
  if (v) {
    try {
      await ready;
      const h = sha(v[1]);
      const r = await q("select user_id, email, expires from email_tokens where token_hash=$1", [h]);
      const row = r.rows[0];
      if (!row || Number(row.expires) < Date.now()) return page(res, 400, "Link inválido ou vencido", "Peça um novo e-mail de confirmação na tela de entrada do Klap.");
      await q("update users set email_verified=true where id=$1 and email_l=$2", [row.user_id, String(row.email).toLowerCase()]);
      await q("delete from email_tokens where token_hash=$1", [h]);
      return page(res, 200, "E-mail confirmado!", "Pronto. Volte ao Klap e entre na sua conta.");
    } catch (e) { return page(res, 500, "Algo deu errado", "Tente de novo daqui a pouco."); }
  }
  const iv = /^\/i\/([a-f0-9]{8})/.exec(req.url || "");
  if (iv) {
    try {
      await ready;
      const r = await q("select name from servers where invite=$1", [iv[1]]);
      if (!r.rows.length) return page(res, 404, "Convite inválido", "Este convite não existe mais.");
      const nm = String(r.rows[0].name).replace(/[<>&"]/g, "");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Convite do Klap</title>' +
        '<body style="font-family:Segoe UI,Arial,sans-serif;background:#0f1523;color:#e9eefb;display:grid;place-items:center;min-height:100vh;margin:0;text-align:center">' +
        '<div style="max-width:420px;padding:24px"><div style="width:64px;height:64px;border-radius:18px;background:#6757f0;margin:0 auto 18px;display:grid;place-items:center;font-size:34px;font-weight:800">K</div>' +
        '<p style="color:#8b99b8;margin:0 0 6px">Você foi convidado para</p><h1 style="margin:0 0 22px">' + nm + '</h1>' +
        '<a href="klap://invite/' + iv[1] + '" style="background:#6757f0;color:#fff;padding:13px 26px;border-radius:12px;text-decoration:none;font-weight:600;display:inline-block">Abrir no Klap</a>' +
        '<p style="color:#8b99b8;font-size:14px;margin-top:22px">Se nada acontecer, abra o Klap e cole este link em uma conversa ou peça para a pessoa te enviar o convite pelo próprio Klap.</p></div></body>');
    } catch (e) { return page(res, 500, "Algo deu errado", "Tente de novo daqui a pouco."); }
  }
  const ml = /^\/m\/(\d+)\/(\d+)/.exec(req.url || "");
  if (ml) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Klap</title>' +
      '<body style="font-family:Segoe UI,Arial,sans-serif;background:#0f1523;color:#e9eefb;display:grid;place-items:center;min-height:100vh;margin:0;text-align:center"><div style="padding:24px">' +
      '<h1 style="margin:0 0 18px">Mensagem no Klap</h1><a href="klap://msg/' + ml[1] + '/' + ml[2] + '" style="background:#6757f0;color:#fff;padding:13px 26px;border-radius:12px;text-decoration:none;font-weight:600;display:inline-block">Abrir no Klap</a></div></body>');
  }
  const m = /^\/([abs])\/(\d+)/.exec(req.url || "");
  if (m) {
    try {
      await ready;
      const col = { a: ["users", "avatar"], b: ["users", "banner"], s: ["servers", "icon"] }[m[1]];
      const r = await q("select " + col[1] + " as img from " + col[0] + " where id=$1", [Number(m[2])]);
      const img = r.rows[0] && r.rows[0].img;
      if (!img) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { "Content-Type": sniff(img), "Cache-Control": "public, max-age=31536000, immutable", "Access-Control-Allow-Origin": "*" });
      return res.end(img);
    } catch (e) { res.writeHead(500); return res.end(); }
  }
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" }); res.end("Klap: servidor ativo");
});
const wss = new WebSocketServer({ server: srv, maxPayload: 1024 * 1024 });
wss.on("connection", (ws, req) => {
  const c = {
    cid: String(seq++), user: null, th: null, roles: new Map(), voice: null, sharing: false, cam: false, forced: false,
    q: Promise.resolve(), ip: (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress
  };
  conns.set(ws, c); ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("message", raw => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    c.q = c.q.then(() => handle(ws, c, m)).catch(e => { console.error(e); err(ws, "Algo deu errado no servidor."); });
  });
  ws.on("close", () => {
    conns.delete(ws);
    if (c.voice) { const sid = c.voice.server; c.voice = null; pushVoice(sid); }
    if (c.user && !online(c.user.id)) {
      presence(c.user.id, false);
      if (userAct.delete(c.user.id)) for (const [w, x] of conns) if (x.user) send(w, { t: "activity", uid: c.user.id, act: null });
    }
  });
});
setInterval(() => {
  for (const ws of conns.keys()) { if (ws.isAlive === false) { ws.terminate(); continue; } ws.isAlive = false; ws.ping(); }
}, 15000);
srv.listen(process.env.PORT || 3000, () => console.log("Klap ativo"));
