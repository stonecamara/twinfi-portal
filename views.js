'use strict';

const { escapeHtml } = require('./util');

function layout({ title, body, bodyClass = '', head = '' }) {
  return `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(title || 'TwinFi')}</title>
<link rel="stylesheet" href="/static/style.css?v=2">
${head}
</head>
<body class="${escapeHtml(bodyClass)}">
${body}
</body>
</html>`;
}

function brand() {
  return `<div class="brand"><span class="brand-mark">T</span><span>TwinFi</span></div>`;
}

function portalBrand() {
  return `<div class="portal-brand" aria-label="Internet for Everyone">
    <span class="portal-brand-main">Internet</span>
    <span class="portal-brand-sub">for Everyone</span>
  </div>`;
}

function fasShell(inner) {
  return layout({
    title: 'Internet for Everyone — Connexion Wi-Fi',
    bodyClass: 'fas',
    body: `<main class="card">
      ${portalBrand()}
      ${inner}
      <p class="footnote">Besoin d’aide ? Contactez l’accueil.</p>
    </main>`,
  });
}

module.exports = { layout, brand, portalBrand, fasShell };
