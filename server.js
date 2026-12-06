'use strict';

const http = require('http');
const cfg = require('./config');
const { handleFas } = require('./fas');
const { handleAdmin, serveCss } = require('./admin');
const { startPoller, getStatus } = require('./poller');
const { sendText, sendJson } = require('./util');

process.on('unhandledRejection', (err) => {
  console.error('[twinfi] promesse rejetee:', err);
});

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch (e) {
    return sendText(res, 400, 'Requete invalide');
  }
  const p = url.pathname;

  if (p === '/static/style.css') {
    return serveCss(res);
  }

  if (p === '/healthz') {
    return sendJson(res, 200, { ok: true, ...getStatus() });
  }

  if (p === '/admin' || p.startsWith('/admin/')) {
    return Promise.resolve(handleAdmin(req, res, url)).catch((err) => {
      console.error('[twinfi] admin error:', err);
      if (!res.headersSent) sendText(res, 500, 'Erreur interne');
    });
  }

  if (
    p === '/' ||
    p === '/login' ||
    p === '/landing' ||
    p === '/health'
  ) {
    return Promise.resolve(handleFas(req, res, url)).catch((err) => {
      console.error('[twinfi] fas error:', err);
      if (!res.headersSent) sendText(res, 500, 'Erreur interne');
    });
  }

  return sendText(res, 404, 'Introuvable');
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(
      `[twinfi] Le port ${cfg.PORT} est deja utilise. ` +
        `Arretez l'autre instance ou changez TWINFI_PORT.`
    );
  } else if (err.code === 'EADDRNOTAVAIL') {
    console.error(
      `[twinfi] Impossible de se lier a ${cfg.BIND}:${cfg.PORT} (interface absente ?). ` +
        `Demarrez le point d'acces TwinFi ou utilisez TWINFI_BIND=127.0.0.1.`
    );
  } else {
    console.error('[twinfi] erreur serveur:', err);
  }
  process.exit(1);
});

server.listen(cfg.PORT, cfg.BIND, () => {
  console.log(`[twinfi] Portail en ecoute sur http://${cfg.BIND}:${cfg.PORT}`);
  console.log(`[twinfi] Admin: http://${cfg.BIND}:${cfg.PORT}/admin (utilisateur: admin)`);
  console.log(`[twinfi] DB: ${cfg.DB_PATH}`);
  console.log(`[twinfi] SURVIVAL_CHECK: server est en vie immediatement apres listen`);
  try {
    startPoller();
    console.log(`[twinfi] Surveillance des quotas active (${cfg.POLL_MS} ms)`);
  } catch (err) {
    console.error('[twinfi] Erreur lors du demarrage du poller:', err);
  }
  console.log(`[twinfi] SURVIVAL_CHECK: server Continue de vivre apres startPoller`);
});

function shutdown(sig) {
  console.log(`[twinfi] ${sig} recu, arret...`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
