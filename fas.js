'use strict';

const crypto = require('crypto');
const cfg = require('./config');
const db = require('./db');
const { fasShell } = require('./views');
const {
  escapeHtml,
  fmtBytes,
  fmtDateOnly,
  nowSec,
  readBody,
  parseForm,
  sendHtml,
  sendText,
} = require('./util');

const attempts = new Map();

function rateLimited(ip) {
  const now = Date.now();
  const rec = attempts.get(ip);
  if (!rec || now - rec.start > 60000) {
    attempts.set(ip, { start: now, count: 1 });
    return false;
  }
  rec.count += 1;
  return rec.count > 20;
}

function decodeFas(raw) {
  if (!raw) return null;
  const cleaned = String(raw).replace(/ /g, '+');
  let text;
  try {
    text = Buffer.from(cleaned, 'base64').toString('utf8');
  } catch (e) {
    return null;
  }
  if (!text || text.indexOf('=') === -1) return null;
  const obj = {};
  for (const part of text.split(', ')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    const k = part.slice(0, i).trim();
    obj[k] = part.slice(i + 1);
  }
  for (const k of ['gatewayurl', 'originurl']) {
    if (obj[k]) {
      try {
        obj[k] = decodeURIComponent(obj[k]);
      } catch (e) {
        /* garde la valeur brute */
      }
    }
  }
  return obj;
}

function computeTok(hid) {
  return crypto
    .createHash('sha256')
    .update(String(hid || '') + cfg.FASKEY)
    .digest('hex');
}

function signTicket(ticketId) {
  return crypto
    .createHmac('sha256', cfg.FASKEY)
    .update(String(ticketId))
    .digest('hex');
}

function clientNotice(fasObj) {
  if (!fasObj) return null;
  const session = db.lastSessionForClient({
    mac: fasObj.clientmac,
    ip: fasObj.clientip,
  });
  if (!session) return null;
  let ticket = db.getTicket(session.ticket_id);
  if (!ticket) return null;
  db.recomputeStatus(ticket.id);
  ticket = db.decorate(db.getTicket(ticket.id));
  if (!ticket) return null;

  const macMatch =
    !!fasObj.clientmac &&
    String(session.mac || '').toLowerCase() ===
      String(fasObj.clientmac).toLowerCase();
  const code = macMatch
    ? `Le ticket <b class="mono">${escapeHtml(ticket.code.toUpperCase())}</b>`
    : 'Votre précédent forfait';

  if (ticket.status === 'exhausted') {
    return {
      tone: 'warn',
      title: 'Forfait épuisé',
      message: `${code} a atteint sa limite de ${fmtBytes(
        ticket.volume_bytes
      )}. Entrez un nouveau ticket pour reprendre la connexion.`,
      ticket,
    };
  }
  if (ticket.status === 'revoked') {
    return {
      tone: 'danger',
      title: 'Ticket révoqué',
      message: `${code} a été révoqué. Contactez l’accueil pour obtenir un nouveau ticket.`,
      ticket,
    };
  }
  if (ticket.status === 'expired') {
    return {
      tone: 'neutral',
      title: 'Forfait expiré',
      message: `${code} a expiré le ${fmtDateOnly(
        ticket.expires_at
      )}. Entrez un nouveau ticket pour vous reconnecter.`,
      ticket,
    };
  }
  return null;
}

function noticeHtml(notice) {
  if (!notice) return '';
  const t = notice.ticket;
  const pct = Math.max(0, Math.min(100, Number(t.percent) || 0));
  const icons = {
    warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.3 3.7 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.7a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>',
    danger:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m15 9-6 6M9 9l6 6"/></svg>',
    neutral:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  };
  return `<section class="notice ${notice.tone}" role="status" aria-live="polite">
    <div class="notice-head">
      <span class="notice-icon" aria-hidden="true">${icons[notice.tone] || icons.warn}</span>
      <div class="notice-copy">
        <strong>${escapeHtml(notice.title)}</strong>
        <p>${notice.message}</p>
      </div>
    </div>
    <div class="usage">
      <div class="usage-line">
        <span>${fmtBytes(t.used_bytes)} utilisés</span>
        <span>${fmtBytes(t.volume_bytes)}</span>
      </div>
      <div class="progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}">
        <span style="width:${pct}%"></span>
      </div>
    </div>
  </section>`;
}

function loginPage({ fas, error, notice }) {
  const err = error
    ? `<div class="alert" role="alert">${escapeHtml(error)}</div>`
    : '';
  return fasShell(
    `<h1>${notice ? 'Nouveau ticket' : 'Connectez-vous'}</h1>
    <p class="lead">${
      notice
        ? 'Votre forfait précédent est terminé. Activez un nouveau ticket pour reprendre votre connexion.'
        : 'Entrez le code de votre ticket pour accéder à Internet.'
    }</p>
    ${noticeHtml(notice)}
    ${err}
    <form method="post" action="/login" class="stack" autocomplete="off">
      <input type="hidden" name="fas" value="${escapeHtml(fas || '')}">
      <label class="field">
        <span>${notice ? 'Code du nouveau ticket' : 'Code du ticket'}</span>
        <input class="code-input" name="code" inputmode="text" autocapitalize="characters"
               spellcheck="false" placeholder="ABCD2345" maxlength="15"
               pattern="[A-Za-z0-9\\- ]{8,15}" aria-describedby="code-help"
               enterkeyhint="go" required autofocus>
      </label>
      <button type="submit" class="btn primary">${notice ? 'Activer mon nouveau ticket' : 'Se connecter'}</button>
    </form>
    <p class="hint" id="code-help">Le code se trouve sur votre ticket (format <b>XXXXXXXX</b>).</p>`
  );
}

function authPage({ fasObj, ticket, tok, custom }) {
  const gw = fasObj.gatewayaddress || '192.168.50.1';
  const gwHost = gw.replace(/:\d+$/, '');
  const authdir = fasObj.authdir || 'opennds_auth';
  const action = `http://${gw}/${authdir}/`;
  let redir = `http://${gwHost}:${cfg.PORT}/landing?ticket=${encodeURIComponent(
    ticket.id
  )}`;
  if (fasObj.originurl && /^https?:\/\//i.test(fasObj.originurl)) {
    redir = fasObj.originurl;
  }
  return fasShell(
    `<h1>Presque terminé…</h1>
    <p class="lead">Votre ticket est valide. La connexion s’active automatiquement.</p>
    <div class="alert ok" role="status"><b>Ticket validé.</b>
      Il vous reste ${fmtBytes(ticket.remaining_bytes)}.</div>
    <form id="authform" method="get" action="${escapeHtml(action)}" class="stack">
      <input type="hidden" name="tok" value="${escapeHtml(tok)}">
      <input type="hidden" name="custom" value="${escapeHtml(custom)}">
      <input type="hidden" name="redir" value="${escapeHtml(redir)}">
      <button type="submit" class="btn primary">Continuer vers Internet</button>
    </form>
    <p class="hint">Si rien ne se passe, appuyez sur le bouton.</p>
    <script>setTimeout(function(){document.getElementById('authform').submit();},400);</script>`
  );
}

function landingPage(ticket) {
  const info = ticket
    ? `<div class="alert ok" role="status">Votre accès Internet est actif. Vous pouvez fermer cet onglet.</div>
       <div class="stats">
         <div><span class="muted">Ticket</span><b>${escapeHtml(ticket.code.toUpperCase())}</b></div>
         <div><span class="muted">Volume restant</span><b>${fmtBytes(
           ticket.remaining_bytes
         )}</b></div>
         <div><span class="muted">Valable jusqu’au</span><b>${fmtDateOnly(
           ticket.expires_at
         )}</b></div>
       </div>`
    : `<div class="alert ok" role="status">Votre accès Internet est actif. Vous pouvez fermer cet onglet.</div>`;
  return fasShell(
    `<h1>Bonne navigation !</h1>
     ${info}
     <button class="btn primary" onclick="window.close()">Fermer</button>`
  );
}

function infoPage() {
  return fasShell(
    `<h1>Bienvenue</h1>
     <p class="lead">Connectez-vous au réseau Wi-Fi pour ouvrir la page de connexion.</p>
     <p class="hint">La page s’ouvre automatiquement après la connexion. Si besoin, actualisez cette page.</p>`
  );
}

async function handleFas(req, res, url) {
  const path = url.pathname;

  if (path === '/health') {
    return sendText(res, 200, 'ok');
  }

  if (path === '/landing') {
    const id = url.searchParams.get('ticket');
    let ticket = id ? db.getTicket(id) : null;
    if (ticket) {
      db.recomputeStatus(ticket.id);
      ticket = db.decorate(db.getTicket(ticket.id));
    }
    return sendHtml(res, 200, landingPage(ticket));
  }

  if (path === '/login' && req.method === 'POST') {
    const ip = req.socket.remoteAddress || '?';
    if (rateLimited(ip)) {
      return sendHtml(
        res,
        429,
        loginPage({ fas: '', error: 'Trop de tentatives. Patientez une minute.' })
      );
    }
    const body = await readBody(req);
    const form = parseForm(body);
    const fasObj = decodeFas(form.fas);
    const code = form.code || '';
    const ticket = db.getTicketByCode(code);
    if (ticket) db.recomputeStatus(ticket.id);
    const fresh = ticket ? db.decorate(db.getTicket(ticket.id)) : null;

    let error = null;
    if (!fresh) error = 'Code inconnu. Verifiez votre ticket.';
    else if (fresh.status === 'revoked') error = 'Ce ticket a ete revoque.';
    else if (fresh.status === 'expired') error = 'Ce ticket a expire.';
    else if (fresh.status === 'exhausted') error = 'Ce ticket est epuise.';
    else if (fresh.remaining_bytes <= 0) error = 'Ce ticket est epuise.';
    else if (
      fresh.expires_at &&
      nowSec() > Number(fresh.expires_at)
    )
      error = 'Ce ticket a expire.';

    if (error) {
      return sendHtml(
        res,
        200,
        loginPage({
          fas: form.fas,
          error,
          notice: clientNotice(fasObj),
        })
      );
    }

    const hid = fasObj ? fasObj.hid : '';
    const tok = computeTok(hid);
    const customInner = `ticket=${fresh.id},sig=${signTicket(fresh.id)}`;
    const custom = Buffer.from(customInner, 'utf8').toString('base64');
    db.addEvent('ticket_validated', fresh.id, '', '', `code=${fresh.code}`);
    return sendHtml(
      res,
      200,
      authPage({ fasObj: fasObj || {}, ticket: fresh, tok, custom })
    );
  }

  const fasRaw =
    url.searchParams.get('fas') ||
    (url.searchParams.get('redir') || '').split('fas=')[1] ||
    '';
  const fasObj = decodeFas(fasRaw);
  if (!fasObj) {
    return sendHtml(res, 200, infoPage());
  }
  return sendHtml(
    res,
    200,
    loginPage({ fas: fasRaw, notice: clientNotice(fasObj) })
  );
}

module.exports = {
  handleFas,
  decodeFas,
  computeTok,
  signTicket,
};
