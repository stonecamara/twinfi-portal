'use strict';

const fs = require('fs');
const { execFileSync } = require('child_process');
const cfg = require('./config');

function isRoot() {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

function run(args, opts = {}) {
  if (cfg.MOCK_NDSCTL) {
    if (args[0] === 'json') {
      return fs.readFileSync(cfg.MOCK_NDSCTL, 'utf8');
    }
    if (args[0] === 'deauth') {
      fs.appendFileSync(
        `${cfg.MOCK_NDSCTL}.calls.log`,
        `${Date.now()} deauth ${args.slice(1).join(' ')}\n`
      );
      return 'OK';
    }
    if (args[0] === 'status') {
      return 'mock status';
    }
    return 'OK';
  }

  const timeout = opts.timeout || 8000;
  const useSudo = cfg.USE_SUDO && !isRoot();
  const bin = useSudo ? 'sudo' : cfg.NDSCTL;
  const fullArgs = useSudo ? ['-n', cfg.NDSCTL, ...args] : args;
  try {
    return execFileSync(bin, fullArgs, {
      encoding: 'utf8',
      timeout,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (e) {
    const msg =
      (e.stderr && e.stderr.toString().trim()) ||
      (e.stdout && e.stdout.toString().trim()) ||
      e.message;
    const err = new Error(`ndsctl ${args.join(' ')} a echoue: ${msg}`);
    err.code = e.status;
    err.stdout = e.stdout;
    throw err;
  }
}

function sanitizeJson(text) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const code = text.charCodeAt(i);
    if (inStr) {
      if (esc) {
        out += ch;
        esc = false;
      } else if (ch === '\\') {
        out += ch;
        esc = true;
      } else if (ch === '"') {
        out += ch;
        inStr = false;
      } else if (code < 0x20) {
        out += '\\u' + code.toString(16).padStart(4, '0');
      } else {
        out += ch;
      }
    } else if (ch === '"') {
      out += ch;
      inStr = true;
    } else {
      out += ch;
    }
  }
  return out;
}

function getClients() {
  const out = run(['json']);
  const start = out.indexOf('{');
  if (start === -1) throw new Error('ndsctl json: reponse JSON introuvable');
  let data;
  try {
    data = JSON.parse(sanitizeJson(out.slice(start)));
  } catch (e) {
    throw new Error(`ndsctl json: JSON invalide (${e.message})`);
  }
  const clients = [];
  const list = data.clients || {};
  for (const key of Object.keys(list)) {
    const c = list[key] || {};
    const downKb = Number(c.download_this_session || 0);
    const upKb = Number(c.upload_this_session || 0);
    clients.push({
      mac: c.mac || key,
      ip: c.ip || '',
      token: c.token || '',
      state: c.state || '',
      custom: c.custom || '',
      session_start: Number(c.session_start || 0),
      session_end:
        c.session_end && c.session_end !== 'null'
          ? Number(c.session_end)
          : null,
      bytes_down: Math.max(0, Math.round(downKb * 1024)),
      bytes_up: Math.max(0, Math.round(upKb * 1024)),
      download_quota_kb:
        c.download_quota && c.download_quota !== 'null'
          ? Number(c.download_quota)
          : null,
      upload_quota_kb:
        c.upload_quota && c.upload_quota !== 'null'
          ? Number(c.upload_quota)
          : null,
    });
  }
  return clients;
}

function deauth(ipOrMac) {
  return run(['deauth', ipOrMac]);
}

module.exports = { run, getClients, deauth, isRoot };
