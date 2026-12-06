'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BASE = __dirname;

const DATA_DIR = process.env.TWINFI_DATA || '/var/lib/twinfi';
const DB_PATH = process.env.TWINFI_DB || path.join(DATA_DIR, 'twinfi.db');
// Cle FAS partagee avec openNDS (option faskey) ; generee au premier demarrage.
const SECRET_PATH = process.env.TWINFI_SECRET || path.join(DATA_DIR, 'secret.key');
const ADMIN_PASS_PATH =
  process.env.TWINFI_ADMIN_PASS || path.join(DATA_DIR, 'admin.pass');

const BIND = process.env.TWINFI_BIND || '127.0.0.1';
const PORT = parseInt(process.env.TWINFI_PORT || '2090', 10);

const NDSCTL = process.env.TWINFI_NDSCTL || '/usr/bin/ndsctl';
const USE_SUDO = process.env.TWINFI_SUDO !== '0';
const MOCK_NDSCTL = process.env.TWINFI_MOCK || '';
const AUTHLOG = process.env.TWINFI_AUTHLOG || '/run/twinfi/auth.log';
const POLL_MS = parseInt(process.env.TWINFI_POLL_MS || '5000', 10);

const EXPIRY_DAYS = parseInt(process.env.TWINFI_EXPIRY_DAYS || '30', 10);
// Nom du reseau affiche sur les tickets imprimes (doit suivre TWINFI_AP_SSID).
const AP_SSID = process.env.TWINFI_AP_SSID || 'Internet for Everyone';
const PUBLIC_URL =
  process.env.TWINFI_PUBLIC_URL || `http://status.client:${PORT}`;
// Chemin vers weasyprint (facultatif : seule l'export PDF des tickets l'utilise).
// "weasyprint" nu est resolu via le PATH.
const WEASYPRINT = process.env.TWINFI_WEASYPRINT || 'weasyprint';

function ensureDataDir() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o750 });
  } catch (e) {
    console.error(
      `[twinfi] Impossible de creer ${DATA_DIR}: ${e.message}\n` +
        `         En production: sudo mkdir -p ${DATA_DIR} && sudo chown $USER ${DATA_DIR}`
    );
    throw e;
  }
}

function ensureSecret() {
  try {
    const s = fs.readFileSync(SECRET_PATH, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(s)) return s;
  } catch (e) {
    /* absent: on genere */
  }
  const s = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(SECRET_PATH, s + '\n', { mode: 0o600 });
  try {
    fs.chmodSync(SECRET_PATH, 0o600);
  } catch (e) {
    /* ignore */
  }
  console.log(
    `[twinfi] Nouvelle cle FAS generee dans ${SECRET_PATH}\n` +
      `         A reporter dans opennds.conf: faskey ${s}`
  );
  return s;
}

function ensureAdminPass() {
  try {
    const s = fs.readFileSync(ADMIN_PASS_PATH, 'utf8').trim();
    if (s) return s;
  } catch (e) {
    /* absent: on genere */
  }
  const s = crypto
    .randomBytes(12)
    .toString('base64')
    .replace(/[+/=]/g, '')
    .slice(0, 12);
  fs.writeFileSync(ADMIN_PASS_PATH, s + '\n', { mode: 0o600 });
  try {
    fs.chmodSync(ADMIN_PASS_PATH, 0o600);
  } catch (e) {
    /* ignore */
  }
  console.log(
    `[twinfi] Mot de passe admin genere: ${s}  (fichier ${ADMIN_PASS_PATH})`
  );
  return s;
}

ensureDataDir();

const FASKEY = ensureSecret();
const ADMIN_PASS = ensureAdminPass();

module.exports = {
  BASE,
  DATA_DIR,
  DB_PATH,
  SECRET_PATH,
  ADMIN_PASS_PATH,
  FASKEY,
  ADMIN_PASS,
  BIND,
  PORT,
  NDSCTL,
  USE_SUDO,
  MOCK_NDSCTL,
  AUTHLOG,
  POLL_MS,
  EXPIRY_DAYS,
  AP_SSID,
  PUBLIC_URL,
  WEASYPRINT,
};
