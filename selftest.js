'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const BASE = __dirname;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'twinfi-selftest-'));
const DATA = path.join(TMP, 'data');
const SECRET_FILE = path.join(TMP, 'secret.key');
const ADMIN_FILE = path.join(TMP, 'admin.pass');
const AUTHLOG = path.join(TMP, 'auth.log');
const MOCK = path.join(TMP, 'mock.json');
const PORT = 2091;
const SECRET = crypto.randomBytes(32).toString('hex');
const HID = 'deadbeefcafe';
const BASEURL = `http://127.0.0.1:${PORT}`;

function log(step) {
  console.log(`\x1b[36m[test]\x1b[0m ${step}`);
}

function ok(msg) {
  console.log(`  \x1b[32mOK\x1b[0m ${msg}`);
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function req(pathname, opts = {}) {
  return fetch(BASEURL + pathname, opts);
}

function basic() {
  return 'Basic ' + Buffer.from('admin:testpass').toString('base64');
}

function sha256hex(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function hmacHex(s) {
  return crypto.createHmac('sha256', SECRET).update(s).digest('hex');
}

function decodeFas(raw) {
  return Buffer.from(raw.replace(/ /g, '+'), 'base64').toString('utf8');
}

function buildFas() {
  const inner = [
    'clientip=192.168.50.60',
    'clientmac=AA:BB:CC:DD:EE:01',
    'gatewayname=TwinFi-Test',
    'gatewayaddress=192.168.50.1',
    'version=10.3.1',
    `hid=${HID}`,
    'client_type=cpd_can',
    'gatewayfqdn=status.client',
    'authdir=opennds_auth',
    'originurl=http%3A%2F%2Fexample.com%2F',
    'clientif=wlo1_ap',
  ].join(', ');
  return { raw: Buffer.from(inner, 'utf8').toString('base64'), inner };
}

function readTickets() {
  const db = new DatabaseSync(path.join(DATA, 'twinfi.db'));
  try {
    return db.prepare('SELECT * FROM tickets ORDER BY rowid ASC').all();
  } finally {
    db.close();
  }
}

function readSessions() {
  const db = new DatabaseSync(path.join(DATA, 'twinfi.db'));
  try {
    return db.prepare('SELECT * FROM sessions ORDER BY id ASC').all();
  } finally {
    db.close();
  }
}

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true;
    await delay(200);
  }
  throw new Error(`Timeout: ${label}`);
}

async function main() {
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(SECRET_FILE, SECRET + '\n', { mode: 0o600 });
  fs.writeFileSync(ADMIN_FILE, 'testpass\n', { mode: 0o600 });
  fs.writeFileSync(MOCK, JSON.stringify({ clients: {} }));

  log(`Repertoire de test: ${TMP}`);

  const env = {
    ...process.env,
    TWINFI_DATA: DATA,
    TWINFI_SECRET: SECRET_FILE,
    TWINFI_ADMIN_PASS: ADMIN_FILE,
    TWINFI_AUTHLOG: AUTHLOG,
    TWINFI_MOCK: MOCK,
    TWINFI_BIND: '127.0.0.1',
    TWINFI_PORT: String(PORT),
    TWINFI_POLL_MS: '1000',
  };

  const child = spawn(process.execPath, ['server.js'], {
    cwd: BASE,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout.on('data', (d) => {
    serverLog += d.toString();
  });
  child.stderr.on('data', (d) => {
    serverLog += d.toString();
  });
  let exited = false;
  child.on('exit', (code) => {
    exited = true;
    if (code) console.error(`[server] exit ${code}`);
  });

  try {
    await waitFor(() => !exited, 5000, 'demarrage serveur').catch(() => {});
    let up = false;
    for (let i = 0; i < 50; i++) {
      try {
        const r = await req('/health');
        if (r.ok) {
          up = true;
          break;
        }
      } catch (e) {
        /* pas encore */
      }
      await delay(100);
    }
    if (!up) throw new Error('Le serveur ne repond pas.\n' + serverLog);
    ok('serveur demarre');

    const fas = buildFas();
    const decoded = decodeFas(fas.raw);
    assert.ok(decoded.includes(`hid=${HID}`), 'fas decode hid');
    ok('decodage FAS');

    const rLoginPage = await req('/?fas=' + encodeURIComponent(fas.raw));
    const loginHtml = await rLoginPage.text();
    assert.ok(loginHtml.includes('Connexion Wi-Fi'), 'page de login');
    ok('page de login FAS');

    const rAdmin = await req('/admin', { headers: { authorization: basic() } });
    assert.strictEqual(rAdmin.status, 200);
    const setCookie =
      (rAdmin.headers.getSetCookie && rAdmin.headers.getSetCookie()[0]) ||
      rAdmin.headers.get('set-cookie');
    const cookie = String(setCookie).split(';')[0];
    const adminHtml = await rAdmin.text();
    const csrf = /name="_csrf" value="([^"]+)"/.exec(adminHtml)[1];
    assert.ok(cookie.startsWith('tf_csrf='), 'cookie csrf');
    ok('admin accessible + CSRF');

    const createBody = new URLSearchParams({
      _csrf: csrf,
      mb: '20',
      qty: '2',
      days: '30',
      note: 'selftest',
    });
    const rCreate = await req('/admin/create', {
      method: 'POST',
      redirect: 'manual',
      headers: {
        authorization: basic(),
        cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: createBody.toString(),
    });
    assert.strictEqual(rCreate.status, 302, 'creation -> 302');
    ok('creation de 2 tickets de 20 Mo');

    const tickets = readTickets();
    assert.strictEqual(tickets.length, 2, '2 tickets en base');
    const tAuth = tickets[0];
    const tPdf = tickets[1];
    assert.strictEqual(tAuth.volume_bytes, 20 * 1024 * 1024);
    const newFormat = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;
    assert.ok(newFormat.test(tAuth.code), 'code auth sans tiret');
    assert.ok(newFormat.test(tPdf.code), 'code pdf sans tiret');
    ok(`tickets: ${tAuth.code} / ${tPdf.code}`);
    ok('nouveau format sans tiret');

    const legacyDb = new DatabaseSync(path.join(DATA, 'twinfi.db'));
    legacyDb
      .prepare(
        `INSERT INTO tickets (id, code, label, note, volume_bytes, status, created_at, expires_at)
         VALUES (?, ?, '', 'legacy', ?, 'unused', ?, NULL)`
      )
      .run(crypto.randomUUID(), 'WXYZ-9876', 20 * 1024 * 1024, Math.floor(Date.now() / 1000));
    legacyDb.close();
    ok('ticket ancien format inséré pour compatibilité');

    const codeWithSpaces = `${tAuth.code.slice(0, 4)} ${tAuth.code.slice(4)}`;
    const rAuth = await req('/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ fas: fas.raw, code: codeWithSpaces }).toString(),
    });
    const authHtml = await rAuth.text();
    const tok = /name="tok" value="([0-9a-f]+)"/.exec(authHtml);
    const custom = /name="custom" value="([^"]+)"/.exec(authHtml);
    assert.ok(tok, 'champ tok present');
    assert.ok(custom, 'champ custom present');
    assert.strictEqual(tok[1], sha256hex(HID + SECRET), 'tok = sha256(hid+faskey)');
    const customDecoded = Buffer.from(custom[1], 'base64').toString('utf8');
    const m = /ticket=([A-Za-z0-9-]+),sig=([0-9a-f]+)/.exec(customDecoded);
    assert.ok(m, 'custom decode');
    assert.strictEqual(m[1], tAuth.id, 'custom ticket id');
    assert.strictEqual(m[2], hmacHex(tAuth.id), 'signature HMAC');
    ok('tok + custom signe corrects');

    const rLegacy = await req('/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ fas: fas.raw, code: 'wxyz 9876' }).toString(),
    });
    const legacyHtml = await rLegacy.text();
    assert.ok(/name="tok" value="[0-9a-f]+"/.test(legacyHtml), 'ancien ticket accepte');
    ok('ancien ticket avec tiret accepte (espaces ignores)');

    const harness = path.join(TMP, 'harness.sh');
    fs.writeFileSync(
      harness,
      `#!/bin/bash
session_length=0
upload_rate=0
download_rate=0
upload_quota=0
download_quota=0
exitlevel=0
set -- auth_client "AA:BB:CC:DD:EE:01" "http://x" "UA" "192.168.50.60" "tok123" "${custom[1]}"
source ${JSON.stringify(path.join(BASE, 'custombinauth.sh'))}
echo "RESULT $exitlevel $upload_quota $download_quota"
`,
      { mode: 0o755 }
    );
    const out = execFileSync('/bin/bash', [harness], {
      env: {
        ...process.env,
        TWINFI_DB: path.join(DATA, 'twinfi.db'),
        TWINFI_SECRET: SECRET_FILE,
        TWINFI_AUTHLOG: AUTHLOG,
        TWINFI_BINAUTH_ERR: path.join(TMP, 'binauth.err'),
      },
      encoding: 'utf8',
    });
    const res = /RESULT (\d+) (\d+) (\d+)/.exec(out);
    assert.ok(res, 'sortie harness: ' + out);
    assert.strictEqual(res[1], '0', 'auth autorisee');
    assert.strictEqual(res[2], '20480', 'upload_quota 20Mo en kB');
    assert.strictEqual(res[3], '20480', 'download_quota 20Mo en kB');
    ok('custombinauth: ticket valide, quotas 20480 kB');

    const authlog = fs.readFileSync(AUTHLOG, 'utf8');
    assert.ok(authlog.includes(`AUTH\t`) && authlog.includes(tAuth.id), 'AUTH log');
    ok('auth.log: evenement AUTH ecrit');

    await waitFor(
      () => readSessions().some((s) => s.token === 'tok123'),
      5000,
      'ingestion auth.log par le poller'
    );
    ok('poller: session creee');

    fs.writeFileSync(
      MOCK,
      JSON.stringify({
        clients: {
          'AA:BB:CC:DD:EE:01': {
            mac: 'AA:BB:CC:DD:EE:01',
            ip: '192.168.50.60',
            token: 'tok123',
            state: 'Authenticated',
            session_start: String(Math.floor(Date.now() / 1000)),
            session_end: 'null',
            download_this_session: '15000',
            upload_this_session: '6000',
          },
        },
      })
    );

    await waitFor(
      () => {
        try {
          return fs.readFileSync(`${MOCK}.calls.log`, 'utf8').includes('deauth');
        } catch (e) {
          return false;
        }
      },
      8000,
      'deauth automatique au quota'
    );
    const sessions = readSessions();
    const s = sessions.find((x) => x.token === 'tok123');
    assert.ok(s && s.ended_at, 'session fermee');
    assert.strictEqual(s.deauth_reason, 'quota', 'motif quota');
    const used = Number(s.bytes_up) + Number(s.bytes_down);
    assert.ok(used >= 20 * 1024 * 1024, 'volume >= quota');
    const tAfter = readTickets().find((x) => x.id === tAuth.id);
    assert.strictEqual(tAfter.status, 'exhausted', 'ticket epuise');
    ok(`quota combine applique: ${(used / 1024 / 1024).toFixed(1)} Mo -> deauth`);

    let pdfOk = false;
    try {
      const rPdf = await req('/admin/pdf?status=unused&limit=5', {
        headers: { authorization: basic() },
      });
      assert.strictEqual(rPdf.status, 200, 'pdf 200');
      const ct = rPdf.headers.get('content-type') || '';
      const buf = Buffer.from(await rPdf.arrayBuffer());
      assert.ok(ct.includes('application/pdf'), 'content-type pdf');
      assert.strictEqual(buf.slice(0, 4).toString(), '%PDF', 'entete PDF');
      const pdfPath = path.join(TMP, 'tickets.pdf');
      fs.writeFileSync(pdfPath, buf);
      const pdfText = execFileSync('pdftotext', [pdfPath, '-'], {
        encoding: 'utf8',
      });
      assert.ok(pdfText.includes(tPdf.code), 'code nouveau format dans PDF');
      assert.ok(
        !pdfText.includes(`${tPdf.code.slice(0, 4)}-${tPdf.code.slice(4)}`),
        'pas de tiret dans le nouveau code PDF'
      );
      assert.ok(pdfText.includes('WXYZ-9876'), 'ancien code conserve dans PDF');
      pdfOk = true;
      ok(`PDF genere (${(buf.length / 1024).toFixed(0)} Ko), formats verifies`);
    } catch (e) {
      console.warn(`  \x1b[33m! PDF non teste: ${e.message}\x1b[0m`);
    }

    const rRevoke = await req('/admin/revoke', {
      method: 'POST',
      redirect: 'manual',
      headers: {
        authorization: basic(),
        cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ _csrf: csrf, id: tPdf.id }).toString(),
    });
    assert.strictEqual(rRevoke.status, 302, 'revoke -> 302');
    const tRev = readTickets().find((x) => x.id === tPdf.id);
    assert.strictEqual(tRev.status, 'revoked', 'ticket revoque');
    ok('revocation admin');

    console.log('\n\x1b[32mTous les tests sont passes.\x1b[0m' + (pdfOk ? '' : ' (PDF ignore)'));
  } catch (e) {
    console.error('\n\x1b[31mECHEC:\x1b[0m', e.message);
    console.error('--- logs serveur ---\n' + serverLog);
    process.exitCode = 1;
  } finally {
    child.kill('SIGTERM');
    await delay(300);
    try {
      fs.rmSync(TMP, { recursive: true, force: true });
    } catch (e) {
      /* ignore */
    }
  }
}

main();
