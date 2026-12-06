'use strict';

const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const cfg = require('./config');
const { nowSec } = require('./util');

const db = new DatabaseSync(cfg.DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA busy_timeout = 5000;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec(`
CREATE TABLE IF NOT EXISTS tickets (
  id            TEXT PRIMARY KEY,
  code          TEXT UNIQUE NOT NULL,
  label         TEXT NOT NULL DEFAULT '',
  note          TEXT NOT NULL DEFAULT '',
  volume_bytes  INTEGER NOT NULL,
  status        TEXT NOT NULL DEFAULT 'unused',
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER,
  first_used_at INTEGER,
  revoked_at    INTEGER
);
CREATE TABLE IF NOT EXISTS sessions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id     TEXT NOT NULL,
  token         TEXT UNIQUE,
  mac           TEXT,
  ip            TEXT,
  started_at    INTEGER NOT NULL,
  last_seen     INTEGER,
  ended_at      INTEGER,
  bytes_down    INTEGER NOT NULL DEFAULT 0,
  bytes_up      INTEGER NOT NULL DEFAULT 0,
  deauth_reason TEXT,
  FOREIGN KEY (ticket_id) REFERENCES tickets(id)
);
CREATE INDEX IF NOT EXISTS idx_sessions_ticket ON sessions(ticket_id);
CREATE INDEX IF NOT EXISTS idx_sessions_open ON sessions(ended_at);
CREATE TABLE IF NOT EXISTS events (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ts        INTEGER NOT NULL,
  type      TEXT NOT NULL,
  ticket_id TEXT,
  mac       TEXT,
  ip        TEXT,
  detail    TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_ticket ON events(ticket_id);
CREATE TABLE IF NOT EXISTS settings (
  k TEXT PRIMARY KEY,
  v TEXT
);
`);

const cache = new Map();
function prep(sql) {
  let st = cache.get(sql);
  if (!st) {
    st = db.prepare(sql);
    cache.set(sql, st);
  }
  return st;
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function genCode() {
  const part = (n) => {
    let s = '';
    const buf = crypto.randomBytes(n);
    for (let i = 0; i < n; i++) s += CODE_ALPHABET[buf[i] % CODE_ALPHABET.length];
    return s;
  };
  return part(8);
}

function normalizeCode(code) {
  return String(code || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function codeVariants(code) {
  const normalized = normalizeCode(code);
  if (!normalized) return [];
  const variants = [normalized];
  if (normalized.length === 8) {
    variants.push(`${normalized.slice(0, 4)}-${normalized.slice(4)}`);
  }
  return variants;
}

function codeExists(code) {
  const variants = codeVariants(code);
  if (!variants.length) return false;
  const where = variants.map(() => '?').join(' OR code = ');
  return !!prep(`SELECT 1 FROM tickets WHERE code = ${where}`).get(...variants);
}

function createTicket({ volumeBytes, days, note = '', label = '' }) {
  const now = nowSec();
  const expires =
    days && Number(days) > 0 ? now + Math.round(Number(days) * 86400) : null;
  let code;
  do {
    code = genCode();
  } while (codeExists(code));
  const id = crypto.randomUUID();
  prep(
    `INSERT INTO tickets (id, code, label, note, volume_bytes, status, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, 'unused', ?, ?)`
  ).run(id, code, label, note, Math.round(volumeBytes), now, expires);
  return getTicket(id);
}

function createTickets(opts, qty) {
  const out = [];
  for (let i = 0; i < qty; i++) out.push(createTicket(opts));
  return out;
}

function getTicket(id) {
  return prep('SELECT * FROM tickets WHERE id = ?').get(id) || null;
}

function getTicketByCode(code) {
  const variants = codeVariants(code);
  if (!variants.length) return null;
  const where = variants.map(() => '?').join(' OR code = ');
  return (
    prep(`SELECT * FROM tickets WHERE code = ${where}`).get(...variants) || null
  );
}

function usedBytes(ticketId) {
  const row = prep(
    'SELECT COALESCE(SUM(bytes_up + bytes_down), 0) AS used FROM sessions WHERE ticket_id = ?'
  ).get(ticketId);
  return Number(row ? row.used : 0);
}

function usedBytesAll() {
  const row = prep(
    'SELECT COALESCE(SUM(bytes_up + bytes_down), 0) AS used FROM sessions'
  ).get();
  return Number(row ? row.used : 0);
}

function decorate(t) {
  if (!t) return null;
  const used = usedBytes(t.id);
  const remaining = Math.max(0, Number(t.volume_bytes) - used);
  const active = prep(
    'SELECT COUNT(*) AS n FROM sessions WHERE ticket_id = ? AND ended_at IS NULL'
  ).get(t.id);
  return {
    ...t,
    used_bytes: used,
    remaining_bytes: remaining,
    active_count: Number(active ? active.n : 0),
    percent: Number(t.volume_bytes)
      ? Math.min(100, Math.round((used / Number(t.volume_bytes)) * 100))
      : 0,
  };
}

function recomputeStatus(ticketId) {
  const t = getTicket(ticketId);
  if (!t) return;
  if (t.status === 'revoked') return;
  const used = usedBytes(ticketId);
  const now = nowSec();
  let status;
  if (used >= Number(t.volume_bytes)) status = 'exhausted';
  else if (t.expires_at && now > Number(t.expires_at)) status = 'expired';
  else if (used > 0) status = 'active';
  else status = 'unused';
  if (status !== t.status) {
    prep('UPDATE tickets SET status = ? WHERE id = ?').run(status, ticketId);
  }
}

function listTickets(filter) {
  let where = '';
  const params = [];
  if (filter === 'unused') {
    where = "WHERE t.status = 'unused'";
  } else if (filter === 'used') {
    where = "WHERE t.status IN ('active','exhausted','expired')";
  } else if (filter === 'active') {
    where = "WHERE t.status = 'active'";
  } else if (filter === 'revoked') {
    where = "WHERE t.status = 'revoked'";
  } else if (filter) {
    where = 'WHERE t.status = ?';
    params.push(filter);
  }
  const rows = prep(
    `SELECT t.* FROM tickets t ${where} ORDER BY t.created_at DESC, t.code ASC`
  ).all(...params);
  return rows.map(decorate);
}

function getSessionByToken(token) {
  return prep('SELECT * FROM sessions WHERE token = ?').get(token) || null;
}

function activeSessionsForTicket(ticketId) {
  return prep(
    'SELECT * FROM sessions WHERE ticket_id = ? AND ended_at IS NULL ORDER BY started_at ASC'
  ).all(ticketId);
}

function lastSessionForClient({ mac, ip }) {
  const m = String(mac || '').trim();
  if (m) {
    return (
      prep(
        'SELECT * FROM sessions WHERE lower(mac) = lower(?) ORDER BY started_at DESC, id DESC LIMIT 1'
      ).get(m) || null
    );
  }
  const addr = String(ip || '').trim();
  if (addr) {
    return (
      prep(
        'SELECT * FROM sessions WHERE ip = ? ORDER BY started_at DESC, id DESC LIMIT 1'
      ).get(addr) || null
    );
  }
  return null;
}

function recordAuthEvent({ ticketId, token, mac, ip, startedAt }) {
  const ts = Number(startedAt) || nowSec();
  const r = prep(
    `INSERT OR IGNORE INTO sessions (ticket_id, token, mac, ip, started_at, last_seen)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(ticketId, token, mac || '', ip || '', ts, ts);
  if (r.changes) {
    prep(
      'UPDATE tickets SET first_used_at = COALESCE(first_used_at, ?) WHERE id = ?'
    ).run(ts, ticketId);
    addEvent('auth', ticketId, mac, ip, `token=${token}`);
    recomputeStatus(ticketId);
  }
  return r.changes;
}

function recordDeauth({ token, bytesUp, bytesDown, endedAt, reason, mac, ip }) {
  const s = getSessionByToken(token);
  if (!s) return false;
  const end = Number(endedAt) || nowSec();
  const up = Math.max(0, Number(bytesUp) || 0);
  const down = Math.max(0, Number(bytesDown) || 0);
  const wasOpen = s.ended_at == null;
  prep(
    `UPDATE sessions
       SET bytes_up = ?, bytes_down = ?, ended_at = ?, last_seen = ?, deauth_reason = ?
     WHERE token = ?`
  ).run(up, down, end, end, reason || 'deauth', token);
  if (wasOpen) {
    addEvent('deauth', s.ticket_id, mac || s.mac, ip || s.ip, `${reason || 'deauth'} up=${up} down=${down}`);
  }
  recomputeStatus(s.ticket_id);
  return wasOpen;
}

function updateLive({ token, bytesUp, bytesDown, at }) {
  const s = getSessionByToken(token);
  if (!s || s.ended_at != null) return null;
  const up = Math.max(0, Number(bytesUp) || 0);
  const down = Math.max(0, Number(bytesDown) || 0);
  prep(
    'UPDATE sessions SET bytes_up = ?, bytes_down = ?, last_seen = ? WHERE token = ? AND ended_at IS NULL'
  ).run(up, down, Number(at) || nowSec(), token);
  recomputeStatus(s.ticket_id);
  return getTicket(s.ticket_id);
}

function revokeTicket(id) {
  const t = getTicket(id);
  if (!t) return null;
  prep("UPDATE tickets SET status = 'revoked', revoked_at = ? WHERE id = ?").run(
    nowSec(),
    id
  );
  addEvent('revoke', id, '', '', 'ticket revoked');
  return getTicket(id);
}

function addEvent(type, ticketId, mac, ip, detail) {
  prep(
    'INSERT INTO events (ts, type, ticket_id, mac, ip, detail) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(nowSec(), type, ticketId || null, mac || null, ip || null, detail || '');
}

function eventsForTicket(id, limit = 100) {
  return prep(
    'SELECT * FROM events WHERE ticket_id = ? ORDER BY id DESC LIMIT ?'
  ).all(id, limit);
}

function sessionsForTicket(id) {
  return prep(
    'SELECT * FROM sessions WHERE ticket_id = ? ORDER BY started_at DESC'
  ).all(id);
}

function stats() {
  const count = (status) =>
    Number(
      prep('SELECT COUNT(*) AS n FROM tickets WHERE status = ?').get(status).n
    );
  const total = Number(prep('SELECT COUNT(*) AS n FROM tickets').get().n);
  const activeClients = Number(
    prep('SELECT COUNT(*) AS n FROM sessions WHERE ended_at IS NULL').get().n
  );
  return {
    total,
    unused: count('unused'),
    active: count('active'),
    exhausted: count('exhausted'),
    expired: count('expired'),
    revoked: count('revoked'),
    active_clients: activeClients,
    data_used: usedBytesAll(),
  };
}

function recentEvents(limit = 20) {
  return prep('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(limit);
}

function setSetting(k, v) {
  prep(
    'INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'
  ).run(k, String(v));
}

function getSetting(k, def = null) {
  const r = prep('SELECT v FROM settings WHERE k = ?').get(k);
  return r ? r.v : def;
}

module.exports = {
  db,
  normalizeCode,
  createTicket,
  createTickets,
  getTicket,
  getTicketByCode,
  listTickets,
  usedBytes,
  recomputeStatus,
  getSessionByToken,
  activeSessionsForTicket,
  lastSessionForClient,
  recordAuthEvent,
  recordDeauth,
  updateLive,
  revokeTicket,
  addEvent,
  eventsForTicket,
  sessionsForTicket,
  stats,
  recentEvents,
  setSetting,
  getSetting,
  decorate,
};
