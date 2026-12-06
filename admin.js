'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileP = promisify(execFile);

const cfg = require('./config');
const db = require('./db');
const ndsctl = require('./ndsctl');
const { layout, brand } = require('./views');
const {
  escapeHtml,
  fmtBytes,
  fmtDate,
  fmtDateOnly,
  parseCookies,
  readBody,
  parseForm,
  sendHtml,
  sendText,
  redirect,
  safeEqual,
  randomToken,
} = require('./util');

const STATUS_LABEL = {
  unused: 'Inutilise',
  active: 'Actif',
  exhausted: 'Epuise',
  expired: 'Expire',
  revoked: 'Revoque',
};

function badge(status) {
  return `<span class="badge b-${escapeHtml(status)}">${escapeHtml(
    STATUS_LABEL[status] || status
  )}</span>`;
}

function guard(req, res) {
  const raw = req.headers.authorization || '';
  let ok = false;
  if (raw.startsWith('Basic ')) {
    const decoded = Buffer.from(raw.slice(6), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    const user = idx === -1 ? decoded : decoded.slice(0, idx);
    const pass = idx === -1 ? '' : decoded.slice(idx + 1);
    ok = user === 'admin' && safeEqual(pass, cfg.ADMIN_PASS);
  }
  if (!ok) {
    res.writeHead(401, {
      'WWW-Authenticate': 'Basic realm="TwinFi admin", charset="UTF-8"',
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end('Authentification requise');
    return null;
  }
  const cookies = parseCookies(req);
  let csrf = cookies.tf_csrf;
  const headers = {};
  if (!csrf || !/^[A-Za-z0-9_-]{16,}$/.test(csrf)) {
    csrf = randomToken();
    headers['Set-Cookie'] = `tf_csrf=${csrf}; Path=/; HttpOnly; SameSite=Strict`;
  }
  return { csrf, headers };
}

function checkCsrf(req, form) {
  const cookies = parseCookies(req);
  return (
    cookies.tf_csrf &&
    form._csrf &&
    safeEqual(cookies.tf_csrf, form._csrf)
  );
}

function adminShell({ title, csrf, active, body }) {
  const nav = [
    ['/admin', 'Tableau de bord'],
    ['/admin?status=unused', 'Inutilises'],
    ['/admin?status=used', 'Utilises'],
    ['/admin?status=revoked', 'Revoques'],
  ]
    .map(
      ([href, label]) =>
        `<a href="${href}" class="navlink ${
          active === href ? 'active' : ''
        }">${label}</a>`
    )
    .join('');
  return layout({
    title: `${title} — TwinFi`,
    bodyClass: 'admin',
    body: `<header class="topbar">
      <div class="topbar-inner">
        ${brand()}
        <nav>${nav}</nav>
        <span class="grow"></span>
        <a class="navlink" href="/admin/pdf?status=unused&limit=200">PDF tickets</a>
      </div>
    </header>
    <main class="container">
      ${body}
    </main>
    <input type="hidden" id="csrf" value="${escapeHtml(csrf)}">`,
  });
}

function progress(p) {
  const v = Math.max(0, Math.min(100, Number(p) || 0));
  const cls = v >= 100 ? 'full' : v >= 75 ? 'high' : '';
  return `<div class="bar ${cls}"><span style="width:${v}%"></span></div>`;
}

function dashboard({ csrf, filter, created }) {
  const s = db.stats();
  const tickets = db.listTickets(filter);
  const shown = tickets.slice(0, 500);
  const filterTabs = [
    ['', 'Toutes'],
    ['unused', 'Inutilises'],
    ['active', 'Actifs'],
    ['used', 'Utilises'],
    ['exhausted', 'Epuises'],
    ['expired', 'Expires'],
    ['revoked', 'Revoques'],
  ]
    .map(([v, label]) => {
      const href = v ? `/admin?status=${v}` : '/admin';
      return `<a class="chip ${filter === v ? 'on' : ''}" href="${href}">${label}</a>`;
    })
    .join('');

  const rows = shown
    .map((t) => {
      const actions = `<a class="link" href="/admin/ticket/${encodeURIComponent(
        t.id
      )}">Details</a>`;
      const revoke =
        t.status === 'revoked'
          ? ''
          : `<form method="post" action="/admin/revoke" class="inline" onsubmit="return confirm('Revoquer le ticket ${escapeHtml(
              t.code.toUpperCase()
            )} ?');">
              <input type="hidden" name="_csrf" value="${escapeHtml(csrf)}">
              <input type="hidden" name="id" value="${escapeHtml(t.id)}">
              <button class="link danger" type="submit">Revoquer</button>
             </form>`;
      return `<tr>
        <td class="mono"><b>${escapeHtml(t.code.toUpperCase())}</b></td>
        <td>${fmtBytes(t.volume_bytes)}</td>
        <td class="used-cell">
          ${fmtBytes(t.used_bytes)}
          ${progress(t.percent)}
        </td>
        <td>${fmtBytes(t.remaining_bytes)}</td>
        <td>${badge(t.status)}</td>
        <td>${t.expires_at ? fmtDateOnly(t.expires_at) : '—'}</td>
        <td class="actions">${actions} ${revoke}</td>
      </tr>`;
    })
    .join('');

  const empty = `<tr><td colspan="7" class="muted center pad">Aucun ticket.</td></tr>`;

  return adminShell({
    title: 'Tableau de bord',
    csrf,
    active:
      filter === 'unused'
        ? '/admin?status=unused'
        : filter === 'revoked'
        ? '/admin?status=revoked'
        : filter === 'used' || filter
        ? '/admin?status=used'
        : '/admin',
    body: `
    ${
      created
        ? `<div class="alert ok">${escapeHtml(created)} ticket(s) cree(s).</div>`
        : ''
    }
    <div class="grid stats">
      <div class="stat"><span class="muted">Tickets</span><b>${s.total}</b></div>
      <div class="stat"><span class="muted">Inutilises</span><b>${s.unused}</b></div>
      <div class="stat"><span class="muted">Actifs</span><b>${s.active}</b></div>
      <div class="stat"><span class="muted">Epuises</span><b>${s.exhausted}</b></div>
      <div class="stat"><span class="muted">Expires</span><b>${s.expired}</b></div>
      <div class="stat"><span class="muted">Clients connectes</span><b>${s.active_clients}</b></div>
      <div class="stat"><span class="muted">Donnees consommees</span><b>${fmtBytes(
        s.data_used
      )}</b></div>
    </div>

    <section class="panel">
      <h2>Creer des tickets</h2>
      <form method="post" action="/admin/create" class="create-form">
        <input type="hidden" name="_csrf" value="${escapeHtml(csrf)}">
        <div class="presets">
          <button type="button" class="chip" data-mb="200">200 Mo</button>
          <button type="button" class="chip" data-mb="300">300 Mo</button>
          <button type="button" class="chip" data-mb="500">500 Mo</button>
        </div>
        <label class="field"><span>Volume (Mo)</span>
          <input id="mb" name="mb" type="number" min="1" max="1000000" step="1" value="200" required>
        </label>
        <label class="field"><span>Quantite</span>
          <input name="qty" type="number" min="1" max="200" step="1" value="1" required>
        </label>
        <label class="field"><span>Validite (jours)</span>
          <input name="days" type="number" min="0" max="3650" step="1" value="${cfg.EXPIRY_DAYS}">
        </label>
        <label class="field grow"><span>Note (optionnel)</span>
          <input name="note" type="text" maxlength="120" placeholder="ex: lot du 06/12">
        </label>
        <button class="btn primary" type="submit">Generer</button>
      </form>
      <script>
        document.querySelectorAll('.presets .chip').forEach(function(b){
          b.addEventListener('click',function(){document.getElementById('mb').value=b.dataset.mb;});
        });
      </script>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>Tickets</h2>
        <div class="chips">${filterTabs}</div>
      </div>
      <div class="table-wrap">
        <table class="table">
          <thead><tr>
            <th>Code</th><th>Volume</th><th>Consomme</th><th>Restant</th>
            <th>Statut</th><th>Expire</th><th></th>
          </tr></thead>
          <tbody>${rows || empty}</tbody>
        </table>
      </div>
      <p class="muted small">${tickets.length} ticket(s) — affichage limite a 500.</p>
    </section>`
  });
}

function ticketDetail({ csrf, id }) {
  const t = db.decorate(db.getTicket(id));
  if (!t) return { notFound: true };
  const sessions = db.sessionsForTicket(id);
  const events = db.eventsForTicket(id, 100);
  const sessionRows = sessions
    .map(
      (x) => `<tr>
        <td class="mono">${escapeHtml(x.mac || '—')}</td>
        <td class="mono">${escapeHtml(x.ip || '—')}</td>
        <td>${fmtDate(x.started_at)}</td>
        <td>${x.ended_at ? fmtDate(x.ended_at) : '<span class="badge b-active">en cours</span>'}</td>
        <td>${fmtBytes((x.bytes_down || 0) + (x.bytes_up || 0))}</td>
        <td>${escapeHtml(x.deauth_reason || '—')}</td>
      </tr>`
    )
    .join('');
  const eventRows = events
    .map(
      (e) => `<tr>
        <td>${fmtDate(e.ts)}</td>
        <td>${escapeHtml(e.type)}</td>
        <td class="mono">${escapeHtml(e.detail || '')}</td>
      </tr>`
    )
    .join('');
  return adminShell({
    title: `Ticket ${t.code.toUpperCase()}`,
    csrf,
    active: '/admin',
    body: `
    <p><a class="link" href="/admin">&larr; Retour</a></p>
    <section class="panel">
      <div class="panel-head">
        <h2 class="mono">${escapeHtml(t.code.toUpperCase())}</h2>
        ${badge(t.status)}
      </div>
      <div class="grid stats">
        <div class="stat"><span class="muted">Volume</span><b>${fmtBytes(
          t.volume_bytes
        )}</b></div>
        <div class="stat"><span class="muted">Consomme</span><b>${fmtBytes(
          t.used_bytes
        )}</b></div>
        <div class="stat"><span class="muted">Restant</span><b>${fmtBytes(
          t.remaining_bytes
        )}</b></div>
        <div class="stat"><span class="muted">Expiration</span><b>${fmtDateOnly(
          t.expires_at
        )}</b></div>
      </div>
      ${progress(t.percent)}
      <p class="muted small">Cree le ${fmtDate(t.created_at)}. Note: ${escapeHtml(
        t.note || '—'
      )}</p>
      ${
        t.status === 'revoked'
          ? ''
          : `<form method="post" action="/admin/revoke" class="inline"
               onsubmit="return confirm('Revoquer ce ticket ?');">
              <input type="hidden" name="_csrf" value="${escapeHtml(csrf)}">
              <input type="hidden" name="id" value="${escapeHtml(t.id)}">
              <button class="btn danger" type="submit">Revoquer le ticket</button>
             </form>`
      }
    </section>
    <section class="panel">
      <h2>Sessions</h2>
      <div class="table-wrap"><table class="table">
        <thead><tr><th>MAC</th><th>IP</th><th>Debut</th><th>Fin</th><th>Volume</th><th>Motif</th></tr></thead>
        <tbody>${sessionRows || '<tr><td colspan="6" class="muted center pad">Aucune session.</td></tr>'}</tbody>
      </table></div>
    </section>
    <section class="panel">
      <h2>Evenements</h2>
      <div class="table-wrap"><table class="table">
        <thead><tr><th>Date</th><th>Type</th><th>Detail</th></tr></thead>
        <tbody>${eventRows || '<tr><td colspan="3" class="muted center pad">Aucun evenement.</td></tr>'}</tbody>
      </table></div>
    </section>`,
  });
}

function ticketsForPrint(filter, limit) {
  const list = db.listTickets(filter).slice(0, limit);
  return list;
}

function printSheet(tickets, { auto = false } = {}) {
  const cards = tickets
    .map(
      (t) => `<div class="ticket">
        <div class="ticket-brand">TwinFi</div>
        <div class="ticket-code mono">${escapeHtml(t.code.toUpperCase())}</div>
        <div class="ticket-meta">
          <div><span>Volume</span><b>${fmtBytes(t.volume_bytes)}</b></div>
          <div><span>Validite</span><b>${fmtDateOnly(t.expires_at)}</b></div>
        </div>
        <div class="ticket-foot">
          Wi-Fi <b>${escapeHtml(cfg.AP_SSID)}</b> — ouvrez le portail et saisissez ce code.
        </div>
      </div>`
    )
    .join('');
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8">
  <title>Tickets TwinFi</title>
  <style>
    @page { size: A4; margin: 12mm; }
    * { box-sizing: border-box; }
    body { font-family: "DejaVu Sans", Arial, sans-serif; margin: 0; color: #111; }
    h1 { font-size: 14pt; margin: 0 0 6mm; }
    .sheet { display: grid; grid-template-columns: 1fr 1fr; gap: 6mm; }
    .ticket { border: 1.5px dashed #333; border-radius: 4mm; padding: 6mm; page-break-inside: avoid; }
    .ticket-brand { font-size: 10pt; font-weight: 700; color: #0d6efd; letter-spacing: .5px; }
    .ticket-code { font-size: 24pt; font-weight: 700; letter-spacing: 2px; margin: 3mm 0; font-family: "DejaVu Sans Mono", monospace; }
    .ticket-meta { display: flex; gap: 8mm; font-size: 9pt; }
    .ticket-meta span { display:block; color:#666; font-size:8pt; }
    .ticket-meta b { font-size: 10pt; }
    .ticket-foot { margin-top: 4mm; font-size: 8pt; color: #444; }
    .no-print { margin-bottom: 6mm; }
    @media screen { body { background:#f2f4f8; padding: 16px; } .sheet { max-width: 210mm; margin: 0 auto; background:#fff; padding: 10mm; box-shadow: 0 2px 12px rgba(0,0,0,.12); } .no-print { max-width: 210mm; margin: 0 auto 12px; } }
  </style></head><body>
  <div class="no-print">
    <button onclick="window.print()">Imprimer</button>
    <span>${tickets.length} ticket(s)</span>
  </div>
  <div class="sheet">${cards}</div>
  ${auto ? '<script>window.print()</script>' : ''}
  </body></html>`;
}

async function generatePdf(html) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twinfi-pdf-'));
  const inFile = path.join(dir, 'tickets.html');
  const outFile = path.join(dir, 'tickets.pdf');
  try {
    fs.writeFileSync(inFile, html);
    await execFileP(cfg.WEASYPRINT, [inFile, outFile], { timeout: 60000 });
    return fs.readFileSync(outFile);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      /* ignore */
    }
  }
}

async function deauthTicketSessions(ticketId, reason) {
  const sessions = db.activeSessionsForTicket(ticketId);
  for (const s of sessions) {
    try {
      ndsctl.deauth(s.ip);
      db.recordDeauth({
        token: s.token,
        bytesUp: s.bytes_up,
        bytesDown: s.bytes_down,
        endedAt: Math.floor(Date.now() / 1000),
        reason,
        mac: s.mac,
        ip: s.ip,
      });
    } catch (e) {
      db.addEvent('deauth_failed', ticketId, s.mac, s.ip, e.message);
    }
  }
  return sessions.length;
}

async function handleAdmin(req, res, url) {
  const auth = guard(req, res);
  if (!auth) return;

  const { csrf, headers } = auth;
  const p = url.pathname;

  if (p === '/admin/static/style.css') {
    return serveCss(res);
  }

  if (req.method === 'POST') {
    const body = await readBody(req);
    const form = parseForm(body);
    if (!checkCsrf(req, form)) {
      return sendHtml(res, 403, 'Jeton CSRF invalide. Rechargez la page.');
    }

    if (p === '/admin/create') {
      const mb = Math.min(1000000, Math.max(1, Number(form.mb) || 0));
      const qty = Math.min(200, Math.max(1, parseInt(form.qty, 10) || 1));
      const days = Math.max(0, Math.min(3650, parseInt(form.days, 10) || 0));
      const note = String(form.note || '').slice(0, 120);
      if (!mb) return sendHtml(res, 400, 'Volume invalide.');
      const volumeBytes = Math.round(mb * 1024 * 1024);
      db.createTickets({ volumeBytes, days, note }, qty);
      return redirect(
        res,
        `/admin?created=${qty}`,
        Object.keys(headers).length ? headers : undefined
      );
    }

    if (p === '/admin/revoke') {
      const id = form.id;
      const t = db.getTicket(id);
      if (!t) return sendHtml(res, 404, 'Ticket introuvable.');
      db.revokeTicket(id);
      await deauthTicketSessions(id, 'revoked');
      return redirect(res, `/admin/ticket/${encodeURIComponent(id)}`);
    }

    return sendHtml(res, 404, 'Route inconnue.');
  }

  if (p === '/admin' || p === '/admin/') {
    const filter = url.searchParams.get('status') || '';
    const created = url.searchParams.get('created');
    const html = dashboard({ csrf, filter, created });
    return sendHtml(res, 200, html, headers);
  }

  const mTicket = p.match(/^\/admin\/ticket\/([A-Za-z0-9-]+)$/);
  if (mTicket) {
    const html = ticketDetail({ csrf, id: mTicket[1] });
    if (html && html.notFound) return sendHtml(res, 404, 'Ticket introuvable.', headers);
    return sendHtml(res, 200, html, headers);
  }

  if (p === '/admin/print') {
    const filter = url.searchParams.get('status') || 'unused';
    const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit'), 10) || 100));
    const auto = url.searchParams.get('auto') === '1';
    const html = printSheet(ticketsForPrint(filter, limit), { auto });
    return sendHtml(res, 200, html, headers);
  }

  if (p === '/admin/pdf') {
    const filter = url.searchParams.get('status') || 'unused';
    const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit'), 10) || 100));
    const tickets = ticketsForPrint(filter, limit);
    try {
      const pdf = await generatePdf(printSheet(tickets));
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="twinfi-tickets-${filter}-${Date.now()}.pdf"`,
        'Cache-Control': 'no-store',
        'Content-Length': pdf.length,
      });
      return res.end(pdf);
    } catch (e) {
      return sendText(
        res,
        500,
        `Generation PDF impossible: ${e.message}\n` +
          `Ouvrez /admin/print?status=${filter}&limit=${limit} et utilisez l'impression du navigateur.`
      );
    }
  }

  if (p === '/admin/export.csv') {
    const filter = url.searchParams.get('status') || '';
    const list = db.listTickets(filter);
    const lines = [
      'code,label,note,volume_bytes,used_bytes,remaining_bytes,status,created_at,expires_at',
    ];
    for (const t of list) {
      lines.push(
        [
          t.code.toUpperCase(),
          JSON.stringify(t.label || ''),
          JSON.stringify(t.note || ''),
          t.volume_bytes,
          t.used_bytes,
          t.remaining_bytes,
          t.status,
          t.created_at,
          t.expires_at || '',
        ].join(',')
      );
    }
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="twinfi-tickets.csv"',
      'Cache-Control': 'no-store',
    });
    return res.end(lines.join('\n'));
  }

  return sendHtml(res, 404, 'Route inconnue.', headers);
}

function serveCss(res) {
  const file = path.join(__dirname, 'public', 'style.css');
  try {
    const css = fs.readFileSync(file);
    res.writeHead(200, {
      'Content-Type': 'text/css; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
    });
    res.end(css);
  } catch (e) {
    res.writeHead(404);
    res.end('css introuvable');
  }
}

module.exports = { handleAdmin, serveCss, deauthTicketSessions };
