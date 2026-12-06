'use strict';

const fs = require('fs');
const crypto = require('crypto');
const cfg = require('./config');
const db = require('./db');
const ndsctl = require('./ndsctl');
const { nowSec } = require('./util');

let offset = 0;
let timer = null;
let lastError = null;
let lastOk = 0;
const deauthAttempts = new Map();
const unknownSince = new Map();
const UNKNOWN_GRACE_SEC = 15;

function processLine(line) {
  const f = line.split('\t');
  const kind = f[0];
  if (kind === 'AUTH' && f.length >= 7) {
    const [, ts, mac, ip, token, ticketId, sessionStart] = f;
    if (!token || !ticketId) return;
    if (!db.getTicket(ticketId)) return;
    db.recordAuthEvent({
      ticketId,
      token,
      mac,
      ip,
      startedAt: Number(sessionStart) || Number(ts),
    });
  } else if (kind === 'DEAUTH' && f.length >= 9) {
    const [, ts, method, mac, bytesIn, bytesOut, , sessionEnd, token] = f;
    if (!token) return;
    db.recordDeauth({
      token,
      bytesUp: Number(bytesOut) || 0,
      bytesDown: Number(bytesIn) || 0,
      endedAt: Number(sessionEnd) || Number(ts),
      reason: method || 'deauth',
      mac,
    });
  } else if (kind === 'DENY' && f.length >= 7) {
    const [, ts, mac, ip, token, ticketId, reason] = f;
    db.addEvent('deny', ticketId, mac, ip, reason || 'denied');
  }
}

function ingestAuthLog() {
  let st;
  try {
    st = fs.statSync(cfg.AUTHLOG);
  } catch (e) {
    return;
  }
  if (st.size < offset) offset = 0;
  if (offset === 0 && st.size > 4 * 1024 * 1024) {
    offset = st.size - 2 * 1024 * 1024;
  }
  if (st.size === offset) return;
  const len = Math.min(st.size - offset, 2 * 1024 * 1024);
  const buf = Buffer.alloc(len);
  let fd;
  try {
    fd = fs.openSync(cfg.AUTHLOG, 'r');
    fs.readSync(fd, buf, 0, len, offset);
  } catch (e) {
    return;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (e) {
        /* ignore */
      }
    }
  }
  const text = buf.toString('utf8');
  const lastNl = text.lastIndexOf('\n');
  if (lastNl === -1) return;
  const complete = text.slice(0, lastNl + 1);
  offset += Buffer.byteLength(complete, 'utf8');
  for (const line of complete.split('\n')) {
    if (line.trim()) processLine(line);
  }
}

function validateCustom(raw) {
  if (!raw) return null;
  let text;
  try {
    text = Buffer.from(String(raw), 'base64').toString('utf8');
  } catch (e) {
    return null;
  }
  const m = /ticket=([0-9a-f-]{36}),sig=([0-9a-f]{64})/i.exec(text);
  if (!m) return null;
  const ticket = db.getTicket(m[1]);
  if (!ticket) return null;
  const expected = crypto
    .createHmac('sha256', cfg.FASKEY)
    .update(m[1])
    .digest('hex');
  if (expected !== m[2].toLowerCase()) return null;
  const t = db.decorate(ticket);
  if (!t) return null;
  if (
    t.status === 'revoked' ||
    t.status === 'expired' ||
    t.status === 'exhausted' ||
    Number(t.remaining_bytes) <= 0
  ) {
    return null;
  }
  return t;
}

function reconcileClients(clients) {
  const now = nowSec();
  const seen = new Set();
  for (const c of clients) {
    if (!c.token || c.token === 'none' || c.state !== 'Authenticated') continue;
    seen.add(c.token);
    const s = db.getSessionByToken(c.token);
    if (s && s.ended_at == null) {
      unknownSince.delete(c.token);
      continue;
    }
    const t = s ? null : validateCustom(c.custom);
    if (t) {
      unknownSince.delete(c.token);
      db.recordAuthEvent({
        ticketId: t.id,
        token: c.token,
        mac: c.mac,
        ip: c.ip,
        startedAt: c.session_start || now,
      });
      continue;
    }
    const first = unknownSince.get(c.token);
    if (first == null) {
      unknownSince.set(c.token, now);
      continue;
    }
    if (now - first < UNKNOWN_GRACE_SEC) continue;
    const last = deauthAttempts.get(c.token) || 0;
    if (Date.now() - last < 60000) continue;
    deauthAttempts.set(c.token, Date.now());
    try {
      ndsctl.deauth(c.ip);
      db.addEvent('deauth_unknown', null, c.mac, c.ip, `token=${c.token}`);
    } catch (e) {
      db.addEvent(
        'deauth_failed',
        null,
        c.mac,
        c.ip,
        `unknown: ${e.message}`
      );
    }
  }
  for (const token of [...unknownSince.keys()]) {
    if (!seen.has(token)) unknownSince.delete(token);
  }
}

function deauthSession(session, reason) {
  if (!session || !session.token) return;
  const key = session.token;
  const last = deauthAttempts.get(key) || 0;
  if (Date.now() - last < 60000) return;
  deauthAttempts.set(key, Date.now());
  try {
    ndsctl.deauth(session.ip);
    db.recordDeauth({
      token: session.token,
      bytesUp: session.bytes_up,
      bytesDown: session.bytes_down,
      endedAt: nowSec(),
      reason,
      mac: session.mac,
      ip: session.ip,
    });
  } catch (e) {
    db.addEvent(
      'deauth_failed',
      session.ticket_id,
      session.mac,
      session.ip,
      `${reason}: ${e.message}`
    );
  }
}

function sweepStatuses() {
  const now = nowSec();
  db.db
    .prepare(
      "UPDATE tickets SET status = 'expired' WHERE status IN ('unused','active') AND expires_at IS NOT NULL AND expires_at < ?"
    )
    .run(now);
  db.db
    .prepare(
      `UPDATE tickets SET status = 'exhausted'
       WHERE status = 'active'
         AND volume_bytes <= (SELECT COALESCE(SUM(bytes_up + bytes_down), 0) FROM sessions WHERE sessions.ticket_id = tickets.id)`
    )
    .run();
}

function enforce() {
  const open = db.db
    .prepare('SELECT * FROM sessions WHERE ended_at IS NULL')
    .all();

  const byTicket = new Map();
  for (const s of open) {
    if (!byTicket.has(s.ticket_id)) byTicket.set(s.ticket_id, []);
    byTicket.get(s.ticket_id).push(s);
  }

  const now = nowSec();
  for (const [ticketId, sessions] of byTicket) {
    const t = db.decorate(db.getTicket(ticketId));
    if (!t) continue;

    if (sessions.length > 1) {
      sessions.sort((a, b) => Number(b.started_at) - Number(a.started_at));
      for (const s of sessions.slice(1)) deauthSession(s, 'duplicate');
    }

    const remainingOpen = sessions.filter((s) => s.ended_at == null);
    if (!remainingOpen.length) continue;

    let reason = null;
    if (t.status === 'revoked') reason = 'revoked';
    else if (t.expires_at && now > Number(t.expires_at)) reason = 'expired';
    else if (t.used_bytes >= t.volume_bytes) reason = 'quota';

    if (reason) {
      for (const s of remainingOpen) deauthSession(s, reason);
    }
  }
}

function tickOnce() {
  try {
    ingestAuthLog();
  } catch (e) {
    lastError = `auth.log: ${e.message}`;
  }

  let clients = null;
  try {
    clients = ndsctl.getClients();
    lastOk = nowSec();
    lastError = null;
  } catch (e) {
    lastError = e.message;
  }

  if (clients) {
    try {
      reconcileClients(clients);
    } catch (e) {
      lastError = `reconcile: ${e.message}`;
    }
    const byToken = new Map();
    for (const c of clients) {
      if (c.token && c.token !== 'none') byToken.set(c.token, c);
    }
    const open = db.db
      .prepare('SELECT * FROM sessions WHERE ended_at IS NULL')
      .all();
    for (const s of open) {
      const c = byToken.get(s.token);
      if (!c) continue;
      db.updateLive({
        token: s.token,
        bytesUp: c.bytes_up,
        bytesDown: c.bytes_down,
        at: nowSec(),
      });
    }
  }

  try {
    sweepStatuses();
    enforce();
  } catch (e) {
    lastError = `enforce: ${e.message}`;
  }
}

function startPoller() {
  if (timer) return;
  tickOnce();
  timer = setInterval(tickOnce, cfg.POLL_MS);
  if (timer.unref) timer.unref();
}

function getStatus() {
  return { lastError, lastOk, poll_ms: cfg.POLL_MS };
}

module.exports = {
  startPoller,
  tickOnce,
  ingestAuthLog,
  enforce,
  getStatus,
  db,
};
