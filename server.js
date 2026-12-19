'use strict';
// LudoNova server. Zero npm dependencies: Node built-ins only (http, crypto, node:sqlite).
// Realtime = Server-Sent Events (server -> client) + plain POST requests (client -> server).

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const { DatabaseSync } = require('node:sqlite');
const G = require('./game');

const scrypt = promisify(crypto.scrypt);

// ------------------------------------------------------------------ config
const PORT = Number(process.env.PORT) || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'ludonova.db');
const ADMIN_MOBILES = new Set((process.env.ADMIN_MOBILES || '').split(',').map((s) => s.trim()).filter(Boolean));
const TELEGRAM_URL = process.env.TELEGRAM_URL || '';
const ADMIN_KEY = process.env.ADMIN_KEY || ''; // optional second secret: admins must enter it once per login

const CONFIG = {
  tiers: [10, 20, 50, 100, 200, 300, 500, 1000, 1500, 2000, 3000, 5000],
  signupBonus: 100,        // virtual coins every new account starts with
  referralPercent: 2,      // % of the winner's profit paid to the winner's referrer
  turnSeconds: 25,         // time to act before auto-play kicks in
  maxMisses: 3,            // consecutive auto-played turns before a forfeit
  turnsPerPlayer: 25,      // "25 Turn" mode
  timedMinutes: 5,         // "5 Min" mode
  queueTimeoutSeconds: 180,
  roomMinutes: 10,
};
const TURN_MS = CONFIG.turnSeconds * 1000;
const CC = 100; // balances are stored as integer "centicoins" (1 coin = 100) so 2% of 10 coins = 0.2 is exact
const MODES = ['classic', 'turns25', 'timed5'];

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
db.exec(`
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mobile TEXT NOT NULL UNIQUE,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass_hash TEXT NOT NULL,
  pass_salt TEXT NOT NULL,
  avatar TEXT NOT NULL DEFAULT '😎',
  balance INTEGER NOT NULL DEFAULT 0,
  referral_code TEXT NOT NULL UNIQUE,
  referred_by INTEGER REFERENCES users(id),
  is_blocked INTEGER NOT NULL DEFAULT 0,
  played INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS transactions(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  type TEXT NOT NULL,
  amount INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  ref TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_txn_user ON transactions(user_id, id DESC);
CREATE TABLE IF NOT EXISTS matches(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL,
  tier INTEGER NOT NULL,
  p1_id INTEGER NOT NULL, p2_id INTEGER NOT NULL,
  p1_name TEXT NOT NULL, p2_name TEXT NOT NULL,
  winner_id INTEGER,
  status TEXT NOT NULL,
  reason TEXT,
  p1_score INTEGER, p2_score INTEGER,
  created_at INTEGER NOT NULL, ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_match_p1 ON matches(p1_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_match_p2 ON matches(p2_id, id DESC);
CREATE TABLE IF NOT EXISTS deposit_requests(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  amount INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL, resolved_at INTEGER
);db.exec(CREATE TABLE IF NOT EXISTS withdraw_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id), amount INTEGER NOT NULL, upi_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, resolved at
CREATE TABLE IF NOT EXISTS activity_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id INTEGER, action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
);
`);

try { db.exec('ALTER TABLE sessions ADD COLUMN admin_ok INTEGER NOT NULL DEFAULT 0'); } catch (_) { /* column already exists */ }

const q = (sql) => db.prepare(sql);
function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch (_) { /* ignore */ } throw e; }
}
function addTxn(userId, amount, type, note, ref) {
  const u = q('SELECT balance FROM users WHERE id=?').get(userId);
  const nb = u.balance + amount;
  if (nb < 0) throw new HttpError(402, 'Not enough coins');
  q('UPDATE users SET balance=? WHERE id=?').run(nb, userId);
  q('INSERT INTO transactions(user_id,type,amount,balance_after,note,ref,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(userId, type, amount, nb, note || '', ref == null ? null : String(ref), Date.now());
  return nb;
}
function logAct(actorId, action, detail) {
  q('INSERT INTO activity_log(actor_id,action,detail,created_at) VALUES (?,?,?,?)').run(actorId == null ? null : actorId, action, detail || '', Date.now());
}

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (m) => new HttpError(400, m);

// ------------------------------------------------------------------ helpers
const userCode = (id) => 'LN' + (100000 + id);
function publicUser(u) {
  return {
    id: u.id, code: userCode(u.id), username: u.username, mobile: u.mobile, avatar: u.avatar,
    balance: u.balance, referralCode: u.referral_code, isAdmin: ADMIN_MOBILES.has(u.mobile),
    played: u.played, wins: u.wins,
  };
}
const AVATARS = ['😎', '🤠', '🦊', '🐯', '🐼', '🦁', '🐸', '🐵', '🦄', '🐲', '👑', '🚀', '🔥', '⚡', '🎯', '🎲'];

async function hashPw(pw, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const h = (await scrypt(pw, salt, 64)).toString('hex');
  return { salt, h };
}
async function verifyPw(pw, salt, hash) {
  const a = Buffer.from((await scrypt(pw, salt, 64)).toString('hex'));
  const b = Buffer.from(hash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function genReferralCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) {
    let c = '';
    for (let i = 0; i < 6; i++) c += chars[crypto.randomInt(chars.length)];
    if (!q('SELECT 1 FROM users WHERE referral_code=?').get(c)) return c;
  }
}

// naive in-memory rate limiter
const hits = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now();
  const e = hits.get(key);
  if (!e || now - e.start > windowMs) { hits.set(key, { start: now, n: 1 }); return; }
  e.n++;
  if (e.n > max) throw new HttpError(429, 'Too many attempts, please try again later');
}
setInterval(() => { const now = Date.now(); for (const [k, e] of hits) if (now - e.start > 3600e3) hits.delete(k); }, 600e3).unref();

// ------------------------------------------------------------------ realtime (SSE)
const streams = new Map(); // userId -> Set<res>
function push(userId, msg) {
  const set = streams.get(userId);
  if (!set) return;
  const data = `data: ${JSON.stringify(msg)}\n\n`;
  for (const res of set) { try { res.write(data); } catch (_) { /* closed */ } }
}
const pushBalance = (uid) => { const u = q('SELECT balance FROM users WHERE id=?').get(uid); if (u) push(uid, { t: 'balance', balance: u.balance }); };

// ------------------------------------------------------------------ game manager
const matches = new Map();    // matchId -> match
const userMatch = new Map();  // userId -> matchId
const queues = new Map();     // "mode:tier" -> [{userId, ts}]
const userQueue = new Map();  // userId -> key
const rooms = new Map();      // code -> {host, tier, ts}
const userRoom = new Map();   // userId -> code
const lastView = new Map();   // userId -> last finished match view
let practiceSeq = 0;

const busy = (uid) => userMatch.has(uid) || userQueue.has(uid) || userRoom.has(uid);

function view(m, uid) {
  const you = m.players.findIndex((p) => p.userId === uid);
  const myTurn = m.status === 'active' && m.turn === you && m.phase === 'move';
  let result = null;
  if (m.result) {
    const w = m.result.winner;
    let delta = 0;
    if (!m.practice && w !== null) delta = w === you ? m.tier : -m.tier;
    result = { winner: w, reason: m.result.reason, delta, youWon: w === you };
  }
  return {
    id: m.id, mode: m.mode, tier: m.tier, practice: m.practice, you, status: m.status,
    turn: m.turn, phase: m.phase, dice: m.dice, lastRoll: m.lastRoll, lastMove: m.lastMove, lastEvent: m.lastEvent,
    seq: m.seq, deadline: m.deadline, endsAt: m.endsAt, turnsLimit: m.mode === 'turns25' ? CONFIG.turnsPerPlayer : null,
    prize: m.practice ? 0 : m.tier * 2, now: Date.now(),
    players: m.players.map((p) => ({ username: p.username, avatar: p.avatar, color: p.color, tokens: p.tokens, turns: p.turns, score: G.score(p.tokens), bot: p.bot })),
    legal: myTurn ? G.legalMoves(m.players[you].tokens, m.dice) : [],
    result,
  };
}

function broadcast(m) {
  for (const p of m.players) if (!p.bot) push(p.userId, { t: 'state', match: view(m, p.userId) });
  if (m.status === 'finished') for (const p of m.players) if (!p.bot) pushBalance(p.userId);
}

function cleanup(m) {
  for (const p of m.players) {
    if (p.bot) continue;
    lastView.set(p.userId, view(m, p.userId));
    if (userMatch.get(p.userId) === m.id) userMatch.delete(p.userId);
  }
  matches.delete(m.id);
}

function startMatch(a, b, mode, tier, practice) {
  const fee = tier * CC;
  const mk = (u, color) => ({ userId: u.id, username: u.username, avatar: u.avatar, color, tokens: [-1, -1, -1, -1], turns: 0, misses: 0, bot: false });
  const players = [mk(a, 'red'), b ? mk(b, 'yellow') : { userId: null, username: 'LudoBot', avatar: '🤖', color: 'yellow', tokens: [-1, -1, -1, -1], turns: 0, misses: 0, bot: true }];
  let id;
  if (practice) {
    id = 'P' + (++practiceSeq);
  } else {
    id = String(tx(() => {
      addTxn(a.id, -fee, 'game_entry', `Entry fee (${mode}, ${tier})`);
      addTxn(b.id, -fee, 'game_entry', `Entry fee (${mode}, ${tier})`);
      const r = q('INSERT INTO matches(mode,tier,p1_id,p2_id,p1_name,p2_name,status,created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(mode, tier, a.id, b.id, a.username, b.username, 'active', Date.now());
      return Number(r.lastInsertRowid);
    }));
    logAct(a.id, 'match_start', `match ${id} ${a.username} vs ${b.username} ${mode}/${tier}`);
  }
  const m = {
    id, mode, tier, fee, practice: !!practice, players, turn: crypto.randomInt(2), phase: 'roll', dice: null, sixes: 0,
    lastRoll: null, lastMove: null, lastEvent: 'Match started', seq: 1, deadline: null, endsAt: null, status: 'active',
    result: null, timer: null, endTimer: null,
  };
  if (mode === 'timed5') {
    m.endsAt = Date.now() + CONFIG.timedMinutes * 60e3;
    m.endTimer = setTimeout(() => { if (m.status === 'active') { finish(m, decideByScore(m), 'time_up'); afterChange(m); } }, CONFIG.timedMinutes * 60e3);
  }
  matches.set(id, m);
  for (const p of players) if (!p.bot) userMatch.set(p.userId, id);
  if (!practice) { pushBalance(a.id); pushBalance(b.id); }
  afterChange(m);
  return m;
}

function decideByScore(m) {
  const [x, y] = m.players;
  const sx = G.score(x.tokens), sy = G.score(y.tokens);
  if (sx !== sy) return sx > sy ? 0 : 1;
  const fx = G.finishedCount(x.tokens), fy = G.finishedCount(y.tokens);
  if (fx !== fy) return fx > fy ? 0 : 1;
  return null;
}

function passTurn(m) {
  m.players[m.turn].turns++;
  m.sixes = 0;
  m.turn = 1 - m.turn;
  m.phase = 'roll';
  m.dice = null;
  if (m.mode === 'turns25' && m.players.every((p) => p.turns >= CONFIG.turnsPerPlayer)) finish(m, decideByScore(m), 'turns_over');
}

function doRoll(m, pi, auto) {
  if (m.status !== 'active' || m.turn !== pi || m.phase !== 'roll') throw new HttpError(409, 'Not your turn to roll');
  const p = m.players[pi];
  if (!auto && !p.bot) p.misses = 0;
  const d = crypto.randomInt(1, 7);
  m.seq++;
  m.dice = d;
  m.lastMove = null;
  m.lastRoll = { player: pi, value: d, n: (m.lastRoll ? m.lastRoll.n : 0) + 1 };
  if (d === 6) m.sixes++; else m.sixes = 0;
  if (m.sixes >= 3) {
    m.lastEvent = `${p.username} rolled three 6s in a row, turn lost`;
    passTurn(m);
    return;
  }
  const legal = G.legalMoves(p.tokens, d);
  if (legal.length === 0) {
    m.lastEvent = `${p.username} rolled ${d}, no move possible`;
    passTurn(m);
    return;
  }
  const distinct = G.distinctMoves(p.tokens, legal);
  if (distinct.length === 1) { m.lastEvent = `${p.username} rolled ${d}`; doMove(m, pi, distinct[0]); return; }
  m.phase = 'move';
  m.lastEvent = `${p.username} rolled ${d}`;
}

function doMove(m, pi, ti) {
  const p = m.players[pi];
  const d = m.dice;
  const r = G.applyMove(m.players, pi, ti, d);
  m.seq++;
  m.lastMove = { player: pi, token: ti, from: r.from, to: r.to, captured: r.captured };
  m.dice = null;
  m.phase = 'roll';
  let msg = `${p.username} rolled ${d}`;
  if (r.captured.length) msg += `, captured ${m.players[r.captured[0].player].username}'s token!`;
  else if (r.reachedHome) msg += ', token reached home!';
  m.lastEvent = msg;
  if (G.allHome(p.tokens)) { finish(m, pi, 'all_home'); return; }
  if (d === 6 || r.captured.length || r.reachedHome) m.lastEvent += ' Roll again.';
  else passTurn(m);
}

function finish(m, winner, reason) {
  if (m.status !== 'active') return;
  m.status = 'finished';
  clearTimeout(m.timer); clearTimeout(m.endTimer);
  m.result = { winner, reason };
  m.dice = null; m.deadline = null; m.phase = 'roll';
  m.seq++;
  if (m.practice) return;
  const [a, b] = m.players;
  tx(() => {
    if (winner === null) {
      addTxn(a.userId, m.fee, 'game_refund', 'Match drawn, entry refunded', m.id);
      addTxn(b.userId, m.fee, 'game_refund', 'Match drawn, entry refunded', m.id);
    } else {
      const w = m.players[winner], l = m.players[1 - winner];
      addTxn(w.userId, 2 * m.fee, 'game_win', `Won vs ${l.username} (${m.mode}, ${m.tier})`, m.id);
      const ref = q('SELECT referred_by FROM users WHERE id=?').get(w.userId).referred_by;
      if (ref) {
        const reward = Math.floor((m.fee * CONFIG.referralPercent) / 100); // 2% of the winner's profit (= entry fee)
        if (reward > 0) addTxn(ref, reward, 'referral_reward', `Referral reward: ${w.username} won a match`, w.userId);
      }
      q('UPDATE users SET wins=wins+1 WHERE id=?').run(w.userId);
    }
    q('UPDATE users SET played=played+1 WHERE id IN (?,?)').run(a.userId, b.userId);
    q('UPDATE matches SET status=?, winner_id=?, reason=?, p1_score=?, p2_score=?, ended_at=? WHERE id=?')
      .run('finished', winner === null ? null : m.players[winner].userId, reason, G.score(a.tokens), G.score(b.tokens), Date.now(), Number(m.id));
  });
  const ref = winner === null ? null : q('SELECT referred_by FROM users WHERE id=?').get(m.players[winner].userId).referred_by;
  if (ref) pushBalance(ref);
  logAct(null, 'match_end', `match ${m.id} winner=${winner === null ? 'draw' : m.players[winner].username} reason=${reason}`);
}

function scheduleTimer(m) {
  clearTimeout(m.timer);
  if (m.status !== 'active') return;
  const p = m.players[m.turn];
  if (p.bot) m.timer = setTimeout(() => botAct(m), 900 + Math.random() * 700);
  else m.timer = setTimeout(() => timeoutAct(m), TURN_MS + 400);
}

function afterChange(m) {
  if (m.status === 'active') {
    m.deadline = m.players[m.turn].bot ? null : Date.now() + TURN_MS;
    scheduleTimer(m);
  }
  broadcast(m);
  if (m.status === 'finished') cleanup(m);
}

function botAct(m) {
  if (m.status !== 'active') return;
  try {
    if (m.phase === 'roll') doRoll(m, m.turn, true);
    else doMove(m, m.turn, G.chooseMove(m.players, m.turn, G.legalMoves(m.players[m.turn].tokens, m.dice), m.dice));
  } catch (e) { console.error('botAct', e.message); }
  afterChange(m);
}

function timeoutAct(m) {
  if (m.status !== 'active') return;
  const pi = m.turn;
  const p = m.players[pi];
  p.misses++;
  try {
    if (p.misses >= CONFIG.maxMisses) {
      m.lastEvent = `${p.username} was inactive and forfeited`;
      finish(m, 1 - pi, 'timeout');
    } else {
      m.lastEvent = `${p.username} ran out of time, auto-played`;
      if (m.phase === 'roll') doRoll(m, pi, true);
      if (m.status === 'active' && m.turn === pi && m.phase === 'move') {
        doMove(m, pi, G.chooseMove(m.players, pi, G.legalMoves(p.tokens, m.dice), m.dice));
      }
    }
  } catch (e) { console.error('timeoutAct', e.message); }
  afterChange(m);
}

function activeMatchOf(uid) {
  const id = userMatch.get(uid);
  return id ? matches.get(id) : null;
}

function leaveQueue(uid) {
  const key = userQueue.get(uid);
  if (!key) return false;
  const arr = (queues.get(key) || []).filter((e) => e.userId !== uid);
  if (arr.length) queues.set(key, arr); else queues.delete(key);
  userQueue.delete(uid);
  return true;
}

function ensureCanPlay(user, tier) {
  if (!CONFIG.tiers.includes(tier)) throw bad('Invalid coin tier');
  if (busy(user.id)) throw new HttpError(409, 'You are already in a match, queue or room');
  const fresh = q('SELECT balance, is_blocked FROM users WHERE id=?').get(user.id);
  if (fresh.is_blocked) throw new HttpError(403, 'Account blocked');
  if (fresh.balance < tier * CC) throw new HttpError(402, `You need at least ${tier} coins for this tier`);
}

function findMatch(user, mode, tier) {
  if (!MODES.includes(mode)) throw bad('Invalid game mode');
  tier = Number(tier);
  ensureCanPlay(user, tier);
  const key = `${mode}:${tier}`;
  const list = queues.get(key) || [];
  while (list.length) {
    const idx = list.findIndex((e) => e.userId !== user.id);
    if (idx < 0) break;
    const [opp] = list.splice(idx, 1);
    userQueue.delete(opp.userId);
    const o = q('SELECT * FROM users WHERE id=?').get(opp.userId);
    if (!o || o.is_blocked || o.balance < tier * CC) { push(opp.userId, { t: 'queue', status: 'cancelled', reason: 'Not enough coins' }); continue; }
    if (list.length) queues.set(key, list); else queues.delete(key);
    const me = q('SELECT * FROM users WHERE id=?').get(user.id);
    startMatch(o, me, mode, tier, false);
    return { status: 'matched' };
  }
  if (list.length) queues.set(key, list); else queues.delete(key);
  const arr = queues.get(key) || [];
  arr.push({ userId: user.id, ts: Date.now() });
  queues.set(key, arr);
  userQueue.set(user.id, key);
  push(user.id, { t: 'queue', status: 'waiting', mode, tier });
  return { status: 'waiting' };
}

setInterval(() => {
  const now = Date.now();
  for (const [key, list] of queues) {
    for (const e of list.filter((x) => now - x.ts > CONFIG.queueTimeoutSeconds * 1000)) {
      leaveQueue(e.userId);
      push(e.userId, { t: 'queue', status: 'cancelled', reason: 'No opponent found, try again or play a practice match' });
    }
  }
  for (const [code, r] of rooms) {
    if (now - r.ts > CONFIG.roomMinutes * 60e3) {
      rooms.delete(code); userRoom.delete(r.host);
      push(r.host, { t: 'room', status: 'closed' });
    }
  }
}, 5000).unref();

// startup recovery: refund any match that was in progress when the server last stopped
tx(() => {
  const stale = q("SELECT * FROM matches WHERE status='active'").all();
  for (const m of stale) {
    for (const uid of [m.p1_id, m.p2_id]) addTxn(uid, m.tier * CC, 'game_refund', 'Server restarted, entry refunded', m.id);
    q("UPDATE matches SET status='aborted', reason='server_restart', ended_at=? WHERE id=?").run(Date.now(), m.id);
  }
  if (stale.length) console.log(`Recovered ${stale.length} interrupted match(es), entries refunded.`);
});

// ------------------------------------------------------------------ routes
const routes = [];
function route(method, pattern, auth, fn) {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:([a-z]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, auth, fn });
}
const int = (v, name) => { const n = Number(v); if (!Number.isInteger(n)) throw bad(`Invalid ${name}`); return n; };

function sessionFor(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  q('INSERT INTO sessions(token,user_id,created_at) VALUES (?,?,?)').run(token, userId, Date.now());
  return token;
}

route('GET', '/api/health', 'none', () => ({ ok: true }));

route('POST', '/api/signup', 'none', async ({ body, ip }) => {
  rateLimit('signup:' + ip, 10, 3600e3);
  const mobile = String(body.mobile || '').replace(/[\s-]/g, '');
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  if (!/^\d{10,15}$/.test(mobile)) throw bad('Enter a valid mobile number (10-15 digits)');
  if (!/^[A-Za-z0-9_]{3,16}$/.test(username)) throw bad('Username: 3-16 letters, numbers or underscore');
  if (password.length < 8) throw bad('Password must be at least 8 characters');
  if (password.length > 72) throw bad('Password is too long');
  let referredBy = null;
  const refCode = String(body.referral || '').trim().toUpperCase();
  if (refCode) {
    const r = q('SELECT id FROM users WHERE referral_code=?').get(refCode);
    if (!r) throw bad('Invalid referral code');
    referredBy = r.id;
  }
  if (q('SELECT 1 FROM users WHERE mobile=?').get(mobile)) throw new HttpError(409, 'This mobile number is already registered');
  if (q('SELECT 1 FROM users WHERE username=?').get(username)) throw new HttpError(409, 'This username is taken');
  const { salt, h } = await hashPw(password);
  let userId;
  try {
    userId = tx(() => {
      const r = q('INSERT INTO users(mobile,username,pass_hash,pass_salt,avatar,balance,referral_code,referred_by,created_at) VALUES (?,?,?,?,?,0,?,?,?)')
        .run(mobile, username, h, salt, AVATARS[crypto.randomInt(AVATARS.length)], genReferralCode(), referredBy, Date.now());
      const id = Number(r.lastInsertRowid);
      addTxn(id, CONFIG.signupBonus * CC, 'signup_bonus', 'Welcome bonus');
      return id;
    });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) throw new HttpError(409, 'Mobile or username already registered');
    throw e;
  }
  logAct(userId, 'signup', `${username} (${mobile})${referredBy ? ' referred by user ' + referredBy : ''}`);
  const user = q('SELECT * FROM users WHERE id=?').get(userId);
  return { token: sessionFor(userId), user: publicUser(user) };
});

route('POST', '/api/login', 'none', async ({ body, ip }) => {
  const mobile = String(body.mobile || '').replace(/[\s-]/g, '');
  const password = String(body.password || '');
  rateLimit(`login:${ip}:${mobile}`, 10, 10 * 60e3);
  const u = q('SELECT * FROM users WHERE mobile=?').get(mobile);
  // always run a hash to keep timing similar whether or not the account exists
  const ok = u ? await verifyPw(password, u.pass_salt, u.pass_hash) : (await hashPw(password), false);
  if (!ok) throw new HttpError(401, 'Wrong mobile number or password');
  if (u.is_blocked) throw new HttpError(403, 'This account is blocked. Contact support.');
  hits.delete(`login:${ip}:${mobile}`);
  logAct(u.id, 'login', u.username);
  return { token: sessionFor(u.id), user: publicUser(u) };
});

route('POST', '/api/logout', 'user', ({ token }) => { q('DELETE FROM sessions WHERE token=?').run(token); return { ok: true }; });

route('GET', '/api/me', 'user', ({ user }) => {
  const m = activeMatchOf(user.id);
  const key = userQueue.get(user.id);
  const code = userRoom.get(user.id);
  return {
    user: { ...publicUser(user), adminLocked: isAdminListed(user) && !isAdminActive(user) },
    config: { tiers: CONFIG.tiers, avatars: AVATARS, referralPercent: CONFIG.referralPercent, turnSeconds: CONFIG.turnSeconds, turnsPerPlayer: CONFIG.turnsPerPlayer, timedMinutes: CONFIG.timedMinutes, telegram: TELEGRAM_URL },
    activeMatch: m ? view(m, user.id) : null,
    queue: key ? { mode: key.split(':')[0], tier: Number(key.split(':')[1]) } : null,
    room: code ? { code, tier: rooms.get(code).tier } : null,
  };
});

route('POST', '/api/profile', 'user', ({ user, body }) => {
  if (!AVATARS.includes(body.avatar)) throw bad('Invalid avatar');
  q('UPDATE users SET avatar=? WHERE id=?').run(body.avatar, user.id);
  return { ok: true };
});

// ---- matchmaking
route('POST', '/api/match/find', 'user', ({ user, body }) => findMatch(user, String(body.mode), Number(body.tier)));
route('POST', '/api/match/cancel', 'user', ({ user }) => { leaveQueue(user.id); push(user.id, { t: 'queue', status: 'cancelled' }); return { ok: true }; });
route('POST', '/api/match/practice', 'user', ({ user }) => {
  if (busy(user.id)) throw new HttpError(409, 'You are already in a match, queue or room');
  startMatch(q('SELECT * FROM users WHERE id=?').get(user.id), null, 'classic', 0, true);
  return { status: 'matched' };
});

// ---- private rooms
route('POST', '/api/room/create', 'user', ({ user, body }) => {
  const tier = Number(body.tier);
  ensureCanPlay(user, tier);
  let code;
  do { code = ''; for (let i = 0; i < 5; i++) code += 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[crypto.randomInt(32)]; } while (rooms.has(code));
  rooms.set(code, { host: user.id, tier, ts: Date.now() });
  userRoom.set(user.id, code);
  push(user.id, { t: 'room', status: 'open', code, tier });
  return { code, tier };
});
route('POST', '/api/room/join', 'user', ({ user, body }) => {
  const code = String(body.code || '').trim().toUpperCase();
  const r = rooms.get(code);
  if (!r) throw new HttpError(404, 'Room not found or expired');
  if (r.host === user.id) throw bad('You created this room, share the code with a friend');
  ensureCanPlay(user, r.tier);
  const host = q('SELECT * FROM users WHERE id=?').get(r.host);
  if (host.balance < r.tier * CC || host.is_blocked) { rooms.delete(code); userRoom.delete(r.host); push(r.host, { t: 'room', status: 'closed' }); throw new HttpError(409, 'Room is no longer available'); }
  rooms.delete(code); userRoom.delete(r.host);
  startMatch(host, q('SELECT * FROM users WHERE id=?').get(user.id), 'private', r.tier, false);
  return { status: 'matched' };
});
route('POST', '/api/room/cancel', 'user', ({ user }) => {
  const code = userRoom.get(user.id);
  if (code) { rooms.delete(code); userRoom.delete(user.id); }
  push(user.id, { t: 'room', status: 'closed' });
  return { ok: true };
});

// ---- gameplay
route('GET', '/api/game/state', 'user', ({ user }) => {
  const m = activeMatchOf(user.id);
  return { match: m ? view(m, user.id) : (lastView.get(user.id) || null) };
});
route('POST', '/api/game/roll', 'user', ({ user }) => {
  const m = activeMatchOf(user.id);
  if (!m) throw new HttpError(404, 'No active match');
  doRoll(m, m.players.findIndex((p) => p.userId === user.id), false);
  afterChange(m);
  return { ok: true };
});
route('POST', '/api/game/move', 'user', ({ user, body }) => {
  const m = activeMatchOf(user.id);
  if (!m) throw new HttpError(404, 'No active match');
  const pi = m.players.findIndex((p) => p.userId === user.id);
  const ti = int(body.token, 'token');
  if (m.turn !== pi || m.phase !== 'move') throw new HttpError(409, 'Not your turn to move');
  if (!G.legalMoves(m.players[pi].tokens, m.dice).includes(ti)) throw bad('That token cannot move');
  m.players[pi].misses = 0;
  doMove(m, pi, ti);
  afterChange(m);
  return { ok: true };
});
route('POST', '/api/game/leave', 'user', ({ user }) => {
  const m = activeMatchOf(user.id);
  if (!m) return { ok: true };
  const pi = m.players.findIndex((p) => p.userId === user.id);
  m.lastEvent = `${m.players[pi].username} left the match`;
  finish(m, 1 - pi, 'resigned');
  afterChange(m);
  return { ok: true };
});

// ---- wallet
route('GET', '/api/wallet', 'user', ({ user }) => ({
  balance: user.balance,
  transactions: q('SELECT id,type,amount,balance_after,note,created_at FROM transactions WHERE user_id=? ORDER BY id DESC LIMIT 100').all(user.id),
  deposits: q('SELECT id,amount,status,created_at FROM deposit_requests WHERE user_id=? ORDER BY id DESC LIMIT 20').all(user.id),
}));
route('POST', '/api/wallet/deposit-request', 'user', ({ user, body }) => {
  const amount = int(body.amount, 'amount');
  if (amount < 10 || amount > 100000) throw bad('Enter an amount between 10 and 100000 coins');
  if (q("SELECT COUNT(*) c FROM deposit_requests WHERE user_id=? AND status='pending'").get(user.id).c >= 3) throw bad('You already have 3 pending requests');
  q('INSERT INTO deposit_requests(user_id,amount,created_at) VALUES (?,?,?)').run(user.id, amount, Date.now());
  logAct(user.id, 'deposit_request', `${user.username} requested ${amount} demo coins`);
  return { ok: true };
});
route('POST', "/api/wallet/withdraw-request', 'user', ({ user, body }) => {

const amount = int(body.amount, 'amount'); const upild = String(body.upild || ").trim(); if (amount < 10 || amount > 100000) throw bad('Enter an amount between 10 and 100000

coins');JL- F('POST',/api/wallet/withdraw-request',

'user', ({ body, user }) => {

const amount = int(body.amount); const upild = body.upild;

if (amount < 50 || amount > 20000) throw new HttpError(409, "Deposit error: Enter an amount between 50 and 20000

if (!upild || !upild.includes('@')) throw bad('Enter a valid UPI ID');

if (q("SELECT COUNT(*) c FROM

withdraw_requests WHERE user_id=? AND status='pending"").get(user.id).c >= 3) {

throw bad('You already have 3 pending withdraw requests');

}

const row = q('SELECT balance FROM users WHERE id=?').get(user.id);

if (!row || row.balance < amount) throw

bad('Insufficient balance');

const newBalance = row.balance - amount;

q('UPDATE users SET balance=? WHERE

id=?').run(newBalance, user.id);

q('INSERT INTO transactions(user_id,type,am

ount,balance_after,note,created_at) VALUES (?,?,?,?,?,?)')
  .run(user.id, 'withdraw_request', -amount, newBalance, `Withdraw to ${upild}',

Date.now());

q('INSERT INTO withdraw_requests(use

r_id,amount,upi_id,created_at) VALUES (?,?,?,?)')

.run(user.id, amount, upild, Date.now()); logAct(user.id, 'withdraw_request', '$ {user.username} requested withdraw of $ {amount} coins to ${upild}`);

});
route('GET', '/api/admin/qr', 'admin', () => {

  const row = q("SELECT value FROM settings WHERE key = 'qr_code'").get();
  return { qrCode: row ? row.value : null };
});

route('POST', '://api/admin/qr', 'admin', ({ body }) => {
  const qrCode = String(body.qrCode || '').trim();
  q("INSERT OR REPLACE INTO settings (key, value) VALUES ('qr_code', ?)").run(qrCode);
  return { ok: true };
});

// --- user QR get
route('GET', '/api/wallet/qr', 'user', () => {
  const row = q("SELECT value FROM settings WHERE key = 'qr_code'").get();
  return { qrCode: row ? row.value : null };
});
```—
// ---- referral
route('GET', '/api/referral', 'user', ({ user }) => ({
  code: user.referral_code,
  percent: CONFIG.referralPercent,
  friends: q('SELECT username,avatar,created_at FROM users WHERE referred_by=? ORDER BY id DESC LIMIT 100').all(user.id),
  earned: q("SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE user_id=? AND type='referral_reward'").get(user.id).s,
}));

// ---- history
route('GET', '/api/history', 'user', ({ user }) => {
  const rows = q('SELECT * FROM matches WHERE p1_id=? OR p2_id=? ORDER BY id DESC LIMIT 50').all(user.id, user.id);
  return {
    matches: rows.map((m) => {
      const first = m.p1_id === user.id;
      let result = 'active', delta = 0;
      if (m.status === 'aborted') result = 'refunded';
      else if (m.status === 'finished') { result = m.winner_id == null ? 'draw' : (m.winner_id === user.id ? 'win' : 'loss'); delta = result === 'win' ? m.tier : result === 'loss' ? -m.tier : 0; }
      return {
        id: m.id, mode: m.mode, tier: m.tier, opponent: first ? m.p2_name : m.p1_name, opponentId: userCode(first ? m.p2_id : m.p1_id),
        result, delta, yourScore: first ? m.p1_score : m.p2_score, theirScore: first ? m.p2_score : m.p1_score, reason: m.reason, at: m.created_at,
      };
    }),
  };
});

// ---- admin
route('POST', '/api/admin/unlock', 'user', ({ user, token, body, ip }) => {
  if (!isAdminListed(user)) throw new HttpError(403, 'Admin only');
  rateLimit(`adminkey:${ip}:${user.id}`, 5, 15 * 60e3);
  const a = Buffer.from(crypto.createHash('sha256').update(String(body.key || '')).digest('hex'));
  const b = Buffer.from(crypto.createHash('sha256').update(ADMIN_KEY).digest('hex'));
  if (!ADMIN_KEY || !crypto.timingSafeEqual(a, b)) { logAct(user.id, 'admin_key_failed', user.username); throw new HttpError(401, 'Wrong admin key'); }
  q('UPDATE sessions SET admin_ok=1 WHERE token=?').run(token);
  logAct(user.id, 'admin_unlocked', user.username);
  return { ok: true };
});
const adminUserRow = (u) => ({ id: u.id, code: userCode(u.id), username: u.username, mobile: u.mobile, balance: u.balance, played: u.played, wins: u.wins, blocked: !!u.is_blocked, created_at: u.created_at });
route('GET', '/api/admin/users', 'admin', ({ query }) => {
  const s = (query.get('q') || '').trim();
  const rows = s
    ? q('SELECT * FROM users WHERE username LIKE ? OR mobile LIKE ? ORDER BY id DESC LIMIT 100').all(`%${s}%`, `%${s}%`)
    : q('SELECT * FROM users ORDER BY id DESC LIMIT 100').all();
  return { users: rows.map(adminUserRow), total: q('SELECT COUNT(*) c FROM users').get().c };
});
route('GET', '/api/admin/user/:id', 'admin', ({ params }) => {
  const u = q('SELECT * FROM users WHERE id=?').get(int(params.id, 'id'));
  if (!u) throw new HttpError(404, 'User not found');
  return {
    user: adminUserRow(u),
    transactions: q('SELECT type,amount,balance_after,note,created_at FROM transactions WHERE user_id=? ORDER BY id DESC LIMIT 30').all(u.id),
    referred: q('SELECT COUNT(*) c FROM users WHERE referred_by=?').get(u.id).c,
  };
});
route('POST', '/api/admin/user/:id/block', 'admin', ({ user, params, body }) => {
  const id = int(params.id, 'id');
  const target = q('SELECT * FROM users WHERE id=?').get(id);
  if (!target) throw new HttpError(404, 'User not found');
  if (ADMIN_MOBILES.has(target.mobile)) throw bad('Admins cannot be blocked');
  const blocked = body.blocked ? 1 : 0;
  q('UPDATE users SET is_blocked=? WHERE id=?').run(blocked, id);
  if (blocked) {
    q('DELETE FROM sessions WHERE user_id=?').run(id);
    leaveQueue(id);
    const code = userRoom.get(id); if (code) { rooms.delete(code); userRoom.delete(id); }
    const m = activeMatchOf(id);
    if (m) { finish(m, 1 - m.players.findIndex((p) => p.userId === id), 'blocked'); afterChange(m); }
  }
  logAct(user.id, blocked ? 'block_user' : 'unblock_user', `${target.username} (#${id})`);
  return { ok: true };
});
route('POST', '/api/admin/user/:id/coins', 'admin', ({ user, params, body }) => {
  const id = int(params.id, 'id');
  const amount = int(body.amount, 'amount');
  if (amount < 1 || amount > 1000000) throw bad('Amount must be between 1 and 1000000');
  const target = q('SELECT * FROM users WHERE id=?').get(id);
  if (!target) throw new HttpError(404, 'User not found');
  const note = String(body.note || '').slice(0, 100);
  tx(() => addTxn(id, amount * CC, 'admin_deposit', note ? `Admin deposit: ${note}` : 'Admin deposit', user.id));
  logAct(user.id, 'admin_add_coins', `+${amount} to ${target.username} (#${id})`);
  pushBalance(id);
  return { ok: true };
});
route('GET', '/api/admin/deposits', 'admin', () => ({
  requests: q("SELECT d.id,d.amount,d.status,d.created_at,u.username,u.id AS user_id FROM deposit_requests d JOIN users u ON u.id=d.user_id ORDER BY (d.status='pending') DESC, d.id DESC LIMIT 100").all(),
}));
route('POST', '/api/admin/deposits/:id', 'admin', ({ user, params, body }) => {
  const id = int(params.id, 'id');
  const d = q('SELECT * FROM deposit_requests WHERE id=?').get(id);
  if (!d) throw new HttpError(404, 'Request not found');
  if (d.status !== 'pending') throw new HttpError(409, 'Request already handled');
  const approve = !!body.approve;
  tx(() => {
    q('UPDATE deposit_requests SET status=?, resolved_at=? WHERE id=?').run(approve ? 'approved' : 'rejected', Date.now(), id);
    if (approve) addTxn(d.user_id, d.amount * CC, 'admin_deposit', 'Admin deposit (approved request)', id);
  });
  logAct(user.id, approve ? 'deposit_approved' : 'deposit_rejected', `request #${id} (${d.amount} coins, user ${d.user_id})`);
  if (approve) pushBalance(d.user_id);
  return { ok: true };
});
route('GET', '/api/admin/logs', 'admin', () => ({
  logs: q('SELECT l.id,l.action,l.detail,l.created_at,u.username AS actor FROM activity_log l LEFT JOIN users u ON u.id=l.actor_id ORDER BY l.id DESC LIMIT 150').all(),
}));

// ------------------------------------------------------------------ http plumbing
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 10240) { reject(new HttpError(413, 'Request too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { const b = JSON.parse(Buffer.concat(chunks).toString('utf8')); resolve(b && typeof b === 'object' ? b : {}); }
      catch (_) { reject(bad('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}
function sendJson(res, status, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(s);
}
function authFromReq(req) {
  const m = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '');
  if (!m) return null;
  const row = q('SELECT u.*, s.admin_ok AS admin_ok FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.created_at>?').get(m[1], Date.now() - 30 * 864e5);
  return row ? { user: row, token: m[1] } : null;
}
// admin = listed mobile number AND (no ADMIN_KEY configured OR this session entered the key)
const isAdminListed = (u) => ADMIN_MOBILES.has(u.mobile);
const isAdminActive = (u) => isAdminListed(u) && (!ADMIN_KEY || u.admin_ok === 1);
const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

function handleStream(req, res) {
  const a = authFromReq(req);
  if (!a) return sendJson(res, 401, { error: 'Please log in again' });
  if (a.user.is_blocked) return sendJson(res, 403, { error: 'Account blocked' });
  const uid = a.user.id;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 2000\n\n');
  if (!streams.has(uid)) streams.set(uid, new Set());
  streams.get(uid).add(res);
  const hb = setInterval(() => { try { res.write(': ping\n\n'); } catch (_) { /* closed */ } }, 20000);
  req.on('close', () => { clearInterval(hb); const s = streams.get(uid); if (s) { s.delete(res); if (!s.size) streams.delete(uid); } });
  push(uid, { t: 'balance', balance: a.user.balance });
  const m = activeMatchOf(uid);
  if (m) push(uid, { t: 'state', match: view(m, uid) });
  else if (userQueue.has(uid)) { const [mode, tier] = userQueue.get(uid).split(':'); push(uid, { t: 'queue', status: 'waiting', mode, tier: Number(tier) }); }
  else if (userRoom.has(uid)) push(uid, { t: 'room', status: 'open', code: userRoom.get(uid), tier: rooms.get(userRoom.get(uid)).tier });
}

async function handleApi(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/stream') return handleStream(req, res);
  let matched = null, params = {};
  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = r.re.exec(url.pathname);
    if (m) { matched = r; r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); }); break; }
  }
  if (!matched) throw new HttpError(404, 'Not found');
  let user = null, token = null;
  if (matched.auth !== 'none') {
    const a = authFromReq(req);
    if (!a) throw new HttpError(401, 'Please log in again');
    if (a.user.is_blocked) throw new HttpError(403, 'This account is blocked');
    user = a.user; token = a.token;
    if (matched.auth === 'admin' && !isAdminActive(user)) throw new HttpError(403, isAdminListed(user) ? 'Enter the admin key first' : 'Admin only');
  }
  const body = req.method === 'POST' ? await readBody(req) : {};
  const out = await matched.fn({ req, user, token, body, params, query: url.searchParams, ip: clientIp(req) });
  sendJson(res, 200, out);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
const PUBLIC_DIR = path.join(__dirname, 'public');
function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) {
      // SPA fallback
      return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (e2, d2) => {
        if (e2) { res.writeHead(404); return res.end('Not found'); }
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
        res.end(d2);
      });
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'");
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
    else serveStatic(req, res, url);
  } catch (e) {
    if (e instanceof HttpError) { if (!res.headersSent) sendJson(res, e.status, { error: e.message }); }
    else { console.error(e); if (!res.headersSent) sendJson(res, 500, { error: 'Something went wrong' }); }
  }
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`LudoNova running on http://localhost:${PORT}`);
    if (!ADMIN_MOBILES.size) console.log('Tip: set ADMIN_MOBILES=<your mobile number> to enable the admin panel.');
    else if (!ADMIN_KEY) console.log('WARNING: ADMIN_KEY is not set. Anyone who registers an ADMIN_MOBILES number first becomes admin. Set ADMIN_KEY to a long secret.');
  });
}
module.exports = { server, CONFIG, db };
