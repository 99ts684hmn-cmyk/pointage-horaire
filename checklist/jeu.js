'use strict';

// Côté « jeu » de l'appli (design Missions, repris de Resto Gestion) : points,
// niveau, série de jours et relevés du jour. Tout est CALCULÉ à partir de ce que
// l'équipe saisit déjà (check-lists, relevés de températures) : aucune table et
// aucune donnée en plus.
//
// Barème : tâche cochée = 5 pts, check-list terminée = 10 pts,
// prise de températures faite = 10 pts.
// Chaque équipe (salle, cuisine, managers) a ses propres points, son niveau et
// sa série : jours d'affilée où toutes SES check-lists du jour (hors hebdo)
// sont terminées.

const express = require('express');
const { db } = require('./db');

const router = express.Router();

const PTS = { tache: 5, checklist: 10, releve: 10 };
const PALIER = 250; // niveau n → n+1 : PALIER × n points de plus
// Une progression (points, niveau, série) par équipe. Les relevés de
// températures comptent pour la cuisine ; les check-lists des responsables
// cuisine comptent avec les managers.
const EQUIPES = [
  { cle: 'salle', nom: 'Salle', cats: ['general'], releves: false },
  { cle: 'cuisine', nom: 'Cuisine', cats: ['cuisine'], releves: true },
  { cle: 'managers', nom: 'Managers', cats: ['manager', 'resp_cuisine'], releves: false },
];
const RESET_HOUR = 2; // comme les check-lists : la journée bascule à 2 h
const todayParis = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(new Date());
const hourParis = () => parseInt(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', hour12: false }).format(new Date()), 10);
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function addDays(date, n) { const d = new Date(date + 'T12:00:00'); d.setDate(d.getDate() + n); return iso(d); }
function dow(date) { const d = new Date(date + 'T12:00:00').getDay(); return d === 0 ? 7 : d; }
function businessToday() { const t = todayParis(); return hourParis() < RESET_HOUR ? addDays(t, -1) : t; }

const inCats = (cats) => `(${cats.map((c) => `'${c.replace(/'/g, '')}'`).join(',')})`;
const Q = {};
for (const e of EQUIPES) {
  const c = inCats(e.cats);
  Q[e.cle] = {
    taches: db.prepare(`SELECT COUNT(*) n FROM completions c JOIN sessions s ON s.id = c.session_id
      JOIN templates t ON t.id = s.template_id WHERE t.category IN ${c} AND c.is_done = 1 AND s.date >= ?`),
    checklists: db.prepare(`SELECT COUNT(*) n FROM sessions s JOIN templates t ON t.id = s.template_id
      WHERE t.category IN ${c} AND s.status = 'TERMINE' AND s.date >= ?`),
    // Par jour : check-lists quotidiennes de l'équipe (avec au moins une tâche) et terminées.
    jours: db.prepare(`SELECT s.date d, COUNT(*) n, SUM(s.status = 'TERMINE') ok FROM sessions s
      JOIN templates t ON t.id = s.template_id
      WHERE t.category IN ${c} AND t.reset_mode NOT LIKE 'WEEKLY%' AND s.date >= ?
        AND EXISTS (SELECT 1 FROM completions x WHERE x.session_id = s.id)
      GROUP BY s.date`),
  };
}
const hasReleves = () => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'temp_releves'").get();

function setting(key, def) {
  try {
    const r = db.prepare('SELECT value FROM releves_settings WHERE key = ?').get(key);
    if (!r || r.value == null) return def;
    return JSON.parse(r.value);
  } catch (e) { return def; }
}

function points(e, depuis) {
  let n = Q[e.cle].taches.get(depuis).n * PTS.tache + Q[e.cle].checklists.get(depuis).n * PTS.checklist;
  if (e.releves && hasReleves()) n += db.prepare('SELECT COUNT(*) n FROM (SELECT DISTINCT date, prise FROM temp_releves WHERE date >= ?)').get(depuis).n * PTS.releve;
  return n;
}

function niveau(pts) {
  let n = 1; let bas = 0;
  while (pts >= bas + PALIER * n) { bas += PALIER * n; n += 1; }
  return { niveau: n, de: bas, a: bas + PALIER * n };
}

// En remontant depuis hier (plus aujourd'hui s'il est déjà bouclé). Les jours
// de fermeture (réglage des relevés) sans check-list ne cassent pas la série.
function serie(e, today, ferme) {
  const jours = new Map(Q[e.cle].jours.all(addDays(today, -400)).map((r) => [r.d, r]));
  const boucle = (d) => { const j = jours.get(d); return !!(j && j.n > 0 && j.ok === j.n); };
  let n = boucle(today) ? 1 : 0;
  let d = addDays(today, -1);
  for (let i = 0; i < 400; i++, d = addDays(d, -1)) {
    if (boucle(d)) { n += 1; continue; }
    if (ferme.includes(dow(d)) && !jours.has(d)) continue;
    break;
  }
  return n;
}

router.get('/api/jeu', (req, res) => {
  const today = businessToday();
  let ferme = setting('releves_temp_jours_fermeture', []);
  ferme = Array.isArray(ferme) ? ferme : [];
  let nb = Number(setting('releves_temp_nb_prises', 2));
  if (!Number.isInteger(nb) || nb < 1) nb = 2;
  let releves = null;
  if (hasReleves()) {
    const enceintes = db.prepare('SELECT COUNT(*) n FROM temp_enceintes WHERE is_active = 1').get().n;
    if (enceintes) {
      releves = {
        faites: Math.min(db.prepare('SELECT COUNT(DISTINCT prise) n FROM temp_releves WHERE date = ?').get(today).n, nb),
        attendues: nb,
        ferme: ferme.includes(dow(today)),
      };
    }
  }
  const lundi = addDays(today, -(dow(today) - 1));
  res.json({
    equipes: EQUIPES.map((e) => {
      const total = points(e, '0000-00-00');
      return { cle: e.cle, nom: e.nom, points: total, ...niveau(total), semaine: points(e, lundi), serie: serie(e, today, ferme) };
    }),
    bareme: PTS,
    releves,
  });
});

module.exports = router;
