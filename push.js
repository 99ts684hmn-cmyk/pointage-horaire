'use strict';

// Notifications sur téléphone (Web Push).
// L'appli ajoutée à l'écran d'accueil de l'iPhone (ou un navigateur compatible)
// s'abonne depuis la page /notifications.html. Toutes les 5 minutes, le serveur
// regarde les alertes en attente (relevés : checklist/releves.js → alertes())
// et envoie chaque alerte une seule fois aux téléphones abonnés.
// Les clés de chiffrement (VAPID) sont créées au premier démarrage et rangées
// dans la base : rien à configurer sur l'hébergeur.

const express = require('express');
const webpush = require('web-push');
const { db, getSetting, setSetting } = require('./db');

db.exec(`
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint   TEXT PRIMARY KEY,
    keys       TEXT NOT NULL,
    label      TEXT,
    types      TEXT NOT NULL DEFAULT '["matin","soir","service"]',
    created_at INTEGER NOT NULL,
    last_ok    INTEGER
  );
  -- Alertes déjà envoyées (une clé = une alerte, jamais renvoyée).
  CREATE TABLE IF NOT EXISTS push_sent (
    key     TEXT PRIMARY KEY,
    sent_at INTEGER NOT NULL
  );
`);

// matin / soir / service : rappels de 9 h, 17 h et 18 h 55.
// temp : relevé de températures oublié à son heure limite (option).
const TYPES = ['matin', 'soir', 'service', 'temp'];
const DEFAULT_TYPES = ['matin', 'soir', 'service'];

// Nouveau rappel : ajouté une fois aux téléphones déjà abonnés (chacun peut le décocher ensuite).
for (const t of ['service']) {
  const flag = 'push_type_ajoute_' + t;
  if (getSetting(flag)) continue;
  for (const r of db.prepare('SELECT endpoint, types FROM push_subscriptions').all()) {
    let a; try { a = JSON.parse(r.types); } catch { a = []; }
    if (Array.isArray(a) && !a.includes(t)) db.prepare('UPDATE push_subscriptions SET types = ? WHERE endpoint = ?').run(JSON.stringify([...a, t]), r.endpoint);
  }
  setSetting(flag, '1');
}
const CHECK_EVERY_MS = 5 * 60 * 1000;

function vapid() {
  let pub = getSetting('vapid_public');
  let priv = getSetting('vapid_private');
  if (!pub || !priv) {
    const k = webpush.generateVAPIDKeys();
    pub = k.publicKey; priv = k.privateKey;
    setSetting('vapid_public', pub);
    setSetting('vapid_private', priv);
  }
  // « subject » : adresse du site (exigée par les services de notification).
  const subject = process.env.VAPID_SUBJECT || getSetting('push_subject') || 'https://pointage-horaire.onrender.com';
  return { pub, priv, subject };
}

const parseTypes = (t) => {
  try { const a = JSON.parse(t); return Array.isArray(a) ? a.filter((x) => TYPES.includes(x)) : DEFAULT_TYPES; } catch { return DEFAULT_TYPES; }
};
const cleanTypes = (t) => (Array.isArray(t) ? TYPES.filter((x) => t.includes(x)) : DEFAULT_TYPES);

async function sendTo(row, payload) {
  const v = vapid();
  try {
    await webpush.sendNotification(
      { endpoint: row.endpoint, keys: JSON.parse(row.keys) },
      JSON.stringify(payload),
      { TTL: 6 * 3600, urgency: 'high', vapidDetails: { subject: v.subject, publicKey: v.pub, privateKey: v.priv } },
    );
    db.prepare('UPDATE push_subscriptions SET last_ok = ? WHERE endpoint = ?').run(Date.now(), row.endpoint);
    return true;
  } catch (e) {
    // 404 / 410 : abonnement supprimé côté téléphone → on l'oublie.
    if (e.statusCode === 404 || e.statusCode === 410) {
      db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(row.endpoint);
    } else {
      console.warn('  Notification non envoyée :', e.statusCode || '', (e.body || e.message || '').toString().slice(0, 200));
    }
    return false;
  }
}

// --- Vérification périodique des alertes ------------------------------------
let alertSources = [];
let running = false;
async function checkAlerts() {
  if (running) return;
  running = true;
  try {
    const alerts = [];
    for (const fn of alertSources) {
      try { alerts.push(...fn()); } catch (e) { console.warn('  Alertes illisibles :', e.message); }
    }
    const isSent = db.prepare('SELECT 1 FROM push_sent WHERE key = ?');
    const mark = db.prepare('INSERT OR IGNORE INTO push_sent (key, sent_at) VALUES (?, ?)');
    const subs = db.prepare('SELECT * FROM push_subscriptions').all();
    for (const a of alerts) {
      if (!a.keys.some((k) => !isSent.get(k))) continue;
      // Marquée avant l'envoi : pas de doublon même si un envoi échoue.
      db.transaction(() => a.keys.forEach((k) => mark.run(k, Date.now())))();
      const targets = subs.filter((s) => parseTypes(s.types).includes(a.type));
      await Promise.all(targets.map((s) => sendTo(s, { title: a.title, body: a.body, url: a.url, tag: a.tag })));
    }
    // Ménage : on garde 90 jours de clés envoyées.
    db.prepare('DELETE FROM push_sent WHERE sent_at < ?').run(Date.now() - 90 * 24 * 3600 * 1000);
  } catch (e) {
    console.warn('  Vérification des alertes impossible :', e.message);
  } finally {
    running = false;
  }
}

function start(sources) {
  alertSources = sources.filter((f) => typeof f === 'function');
  vapid();
  setTimeout(checkAlerts, 60 * 1000).unref();
  setInterval(checkAlerts, CHECK_EVERY_MS).unref();
}

// --- Routes -------------------------------------------------------------------
const router = express.Router();
const validSub = (s) => s && typeof s.endpoint === 'string' && /^https:\/\//.test(s.endpoint) && s.endpoint.length < 1000
  && s.keys && typeof s.keys.p256dh === 'string' && typeof s.keys.auth === 'string';

router.get('/api/push/key', (req, res) => res.json({ publicKey: vapid().pub }));

// État de l'abonnement de CE téléphone + nombre total d'appareils abonnés.
router.post('/api/push/status', (req, res) => {
  const ep = req.body && req.body.endpoint;
  const row = typeof ep === 'string' ? db.prepare('SELECT label, types FROM push_subscriptions WHERE endpoint = ?').get(ep) : null;
  const devices = db.prepare('SELECT label FROM push_subscriptions ORDER BY created_at').all().map((r) => r.label || 'Appareil');
  res.json({ subscribed: !!row, label: row ? row.label : null, types: row ? parseTypes(row.types) : DEFAULT_TYPES, devices });
});

router.post('/api/push/subscribe', (req, res) => {
  const b = req.body || {};
  if (!validSub(b.subscription)) return res.status(400).json({ error: 'Abonnement invalide' });
  const label = String(b.label || '').trim().slice(0, 40) || 'Téléphone';
  const types = JSON.stringify(cleanTypes(b.types));
  db.prepare(`INSERT INTO push_subscriptions (endpoint, keys, label, types, created_at) VALUES (?,?,?,?,?)
    ON CONFLICT(endpoint) DO UPDATE SET keys = excluded.keys, label = excluded.label, types = excluded.types`)
    .run(b.subscription.endpoint, JSON.stringify({ p256dh: b.subscription.keys.p256dh, auth: b.subscription.keys.auth }), label, types, Date.now());
  // L'adresse du site sert de « subject » aux envois.
  if (!process.env.VAPID_SUBJECT && req.get('host') && !/localhost|127\.0\.0\.1/.test(req.get('host'))) {
    setSetting('push_subject', 'https://' + req.get('host'));
  }
  res.json({ ok: true });
});

router.post('/api/push/unsubscribe', (req, res) => {
  const ep = req.body && req.body.endpoint;
  if (typeof ep === 'string') db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(ep);
  res.json({ ok: true });
});

router.post('/api/push/test', async (req, res) => {
  const ep = req.body && req.body.endpoint;
  const row = typeof ep === 'string' ? db.prepare('SELECT * FROM push_subscriptions WHERE endpoint = ?').get(ep) : null;
  if (!row) return res.status(404).json({ error: 'Ce téléphone n\'est pas abonné' });
  const ok = await sendTo(row, { title: '🔔 Bœuf & Cow', body: 'Les notifications fonctionnent sur ce téléphone.', url: '/notifications.html', tag: 'test' });
  if (!ok) return res.status(502).json({ error: 'Envoi refusé par le téléphone. Désactivez puis réactivez les notifications.' });
  res.json({ ok: true });
});

module.exports = { router, start, checkAlerts };
