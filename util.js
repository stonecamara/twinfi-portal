'use strict';

const crypto = require('crypto');

function escapeHtml(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function fmtBytes(n) {
  n = Number(n) || 0;
  const units = ['o', 'Ko', 'Mo', 'Go', 'To'];
  let i = 0;
  let x = Math.abs(n);
  while (x >= 1024 && i < units.length - 1) {
    x /= 1024;
    i++;
  }
  const sign = n < 0 ? '-' : '';
  const val = i === 0 ? String(Math.round(x)) : x.toFixed(x >= 100 ? 0 : 1);
  return `${sign}${val} ${units[i]}`;
}

function fmtDate(ts) {
  if (!ts) return '—';
  const d = new Date(Number(ts) * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(
    d.getHours()
  )}:${p(d.getMinutes())}`;
}

function fmtDateOnly(ts) {
  if (!ts) return 'sans limite';
  const d = new Date(Number(ts) * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`;
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  raw.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  });
  return out;
}

function readBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Corps de requete trop volumineux'));
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function parseForm(body) {
  const out = {};
  const params = new URLSearchParams(body || '');
  for (const [k, v] of params) out[k] = v;
  return out;
}

function sendHtml(res, status, html, extraHeaders) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(extraHeaders || {}),
  });
  res.end(html);
}

function sendText(res, status, text, extraHeaders) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(extraHeaders || {}),
  });
  res.end(text);
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

function redirect(res, location, headers) {
  res.writeHead(302, { Location: location, ...(headers || {}) });
  res.end();
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function randomToken(bytes = 18) {
  return crypto.randomBytes(bytes).toString('base64url');
}

module.exports = {
  escapeHtml,
  nowSec,
  fmtBytes,
  fmtDate,
  fmtDateOnly,
  parseCookies,
  readBody,
  parseForm,
  sendHtml,
  sendText,
  sendJson,
  redirect,
  safeEqual,
  randomToken,
};
