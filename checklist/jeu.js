'use strict';

// Côté « jeu » de l'appli (design Missions) : points, niveau, série de jours et
// relevés du jour. Tout est CALCULÉ à partir de ce que l'équipe saisit déjà
// (check-lists, relevés de températures) : aucune table et aucune donnée en plus.
//
// Chaque équipe (salle, cuisine, managers) a ses propres points, son niveau et
// sa série. Toutes les équipes peuvent gagner LE MÊME nombre de points par jour
// (PTS_JOUR), quel que soit le nombre de cases à cocher : les points du jour
// sont proportionnels à la part des tâches du jour cochées. Pour la cuisine,
// les relevés de températures valent PART_RELEVES de ces points (quand des
// prises sont attendues ce jour-là).
// Série : jours d'affilée où l'équipe a fait au moins 80 % de ses points du jour.

const express = require('express');
const { db } = require('./db');

const router = express.Router();

const PTS_JOUR = 100;    // points maximum par jour et par équipe
const PART_RELEVES = 20; // dont, pour la cuisine, les relevés de températures
const SEUIL_SERIE = 80; // série : points du jour à atteindre (80 % de PTS_JOUR)
const PALIER = 250;      // niveau n → n+1 : PALIER × n points de plus
// Les check-lists des responsables cuisine comptent avec les managers.
const EQUIPES = [
  { cle: 'salle', nom: 'Salle', cats: ['general'], releves: false },
  { cle: 'cuisine', nom: 'Cuisine', cats: ['cuisine'], releves: false }, // relevés pas comptés pour l'instant (Gregoire, 07/12)
  { cle: 'managers', nom: 'Managers', cats: ['manager', 'resp_cuisine'], releves: false },
];
const RESET_HOUR = 2; // comme les check-lists : la journée bascule à 2 h
const todayParis = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(new Date());
const hourParis = () => parseInt(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', hour12: false }).format(new Date()), 10);
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function addDays(date, n) { const d = new Date(date + 'T12:00:00'); d.setDate(d.getDate() + n); return iso(d); }
function dow(date) { const d = new Date(date + 'T12:00:00').getDay(); return d === 0 ? 7 : d; }
function businessToday() { const t = todayParis(); return hourParis() < RESET_HOUR ? addDays(t, -1) : t; }

// Check-lists FACULTATIVES (Gregoire, 10/12) : les check-lists hebdo et le
// « Ménage à faire pendant le service » ne comptent ni dans les points, ni dans
// la série, ni dans les missions. Repérées par leur type d'origine ou leur nom.
// Gestion du service (managers, midi et soir) : facultative aussi (Gregoire, 10/12).
const FACULTATIVE = `(t.type IN ('HEBDOMADAIRE', 'MANAGER_HEBDO', 'MENAGE_HEBDO', 'GESTION_SERVICE_MIDI', 'GESTION_SERVICE_SOIR')
  OR lower(t.name) LIKE '%hebdo%' OR lower(t.name) LIKE '%gestion du service%' OR lower(t.name) LIKE '%pdt service%'
  OR lower(t.name) LIKE '%pendant service%' OR lower(t.name) LIKE '%pendant le service%')`;
const qFacultatives = db.prepare(`SELECT t.id FROM templates t WHERE ${FACULTATIVE}`);

const inCats = (cats) => `(${cats.map((c) => `'${c.replace(/'/g, '')}'`).join(',')})`;
const Q = {};
for (const e of EQUIPES) {
  const c = inCats(e.cats);
  Q[e.cle] = {
    // Par jour : tâches à faire et tâches cochées (check-lists hebdo du lundi
    // exclues : une seule session pour toute la semaine).
    // Seules les tâches et check-lists encore actives comptent (une tâche
    // supprimée ou une liste masquée ne doit pas faire baisser les points).
    taches: db.prepare(`SELECT s.date d, COUNT(*) n, SUM(c.is_done) ok FROM completions c
      JOIN sessions s ON s.id = c.session_id JOIN templates t ON t.id = s.template_id
      JOIN tasks k ON k.id = c.task_id
      WHERE t.category IN ${c} AND t.reset_mode <> 'WEEKLY_MONDAY' AND t.is_active = 1 AND k.is_active = 1
        AND NOT ${FACULTATIVE}
      GROUP BY s.date`),
    // Par jour : check-lists quotidiennes (avec au moins une tâche) et terminées.
    // Une check-list compte comme faite si elle est finalisée OU si toutes ses
    // tâches sont cochées (cochées depuis un cartouche, ou fenêtre du nom fermée
    // sans valider : elle était faite mais n'était pas comptée).
    jours: db.prepare(`SELECT s.date d, COUNT(*) n,
        SUM(s.status = 'TERMINE' OR NOT EXISTS (SELECT 1 FROM completions y JOIN tasks ky ON ky.id = y.task_id
          WHERE y.session_id = s.id AND ky.is_active = 1 AND y.is_done = 0)) ok
      FROM sessions s JOIN templates t ON t.id = s.template_id
      WHERE t.category IN ${c} AND t.reset_mode <> 'WEEKLY_MONDAY' AND s.date >= ? AND t.is_active = 1
        AND NOT ${FACULTATIVE}
        AND EXISTS (SELECT 1 FROM completions x JOIN tasks kx ON kx.id = x.task_id WHERE x.session_id = s.id AND kx.is_active = 1)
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

function niveau(pts) {
  let n = 1; let bas = 0;
  while (pts >= bas + PALIER * n) { bas += PALIER * n; n += 1; }
  return { niveau: n, de: bas, a: bas + PALIER * n };
}

// Points de chaque jour pour une équipe : { 'AAAA-MM-JJ': pts }.
function pointsParJour(e, cfg) {
  const out = {};
  const avecReleves = e.releves && cfg.releves;
  const taches = new Map(Q[e.cle].taches.all().map((r) => [r.d, r]));
  const releves = new Map();
  if (avecReleves) {
    for (const r of db.prepare('SELECT date d, COUNT(DISTINCT prise) n FROM temp_releves GROUP BY date').all()) releves.set(r.d, r.n);
  }
  for (const d of new Set([...taches.keys(), ...releves.keys()])) {
    const parts = []; // [poids, part faite de 0 à 1]
    const t = taches.get(d);
    if (t && t.n > 0) parts.push([PTS_JOUR - (avecReleves ? PART_RELEVES : 0), t.ok / t.n]);
    if (avecReleves && !cfg.ferme.includes(dow(d))) parts.push([PART_RELEVES, Math.min(releves.get(d) || 0, cfg.nb) / cfg.nb]);
    const poids = parts.reduce((s, p) => s + p[0], 0);
    if (!poids) continue;
    // Toujours ramené à PTS_JOUR, même si une des parts manque ce jour-là.
    out[d] = Math.round(parts.reduce((s, p) => s + p[0] * p[1], 0) / poids * PTS_JOUR);
  }
  return out;
}

// En remontant depuis hier (plus aujourd'hui s'il est déjà bouclé). Les jours
// de fermeture (réglage des relevés) sans check-list ne cassent pas la série.
// Une journée compte dès que l'équipe a fait SEUIL_SERIE % de ses points du jour
// (Gregoire, 10/12 : « pour les jours consécutifs 80 % suffisent »).
function serie(e, today, ferme, pts) {
  const jours = new Map(Q[e.cle].jours.all(addDays(today, -400)).map((r) => [r.d, r]));
  const boucle = (d) => (pts[d] || 0) >= SEUIL_SERIE;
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
  if (hasReleves() && db.prepare('SELECT COUNT(*) n FROM temp_enceintes WHERE is_active = 1').get().n) {
    releves = {
      faites: Math.min(db.prepare('SELECT COUNT(DISTINCT prise) n FROM temp_releves WHERE date = ?').get(today).n, nb),
      attendues: nb,
      ferme: ferme.includes(dow(today)),
    };
  }
  const cfg = { releves: !!releves, nb, ferme };
  const lundi = addDays(today, -(dow(today) - 1));
  res.json({
    equipes: EQUIPES.map((e) => {
      const jours = pointsParJour(e, cfg);
      let total = 0; let semaine = 0;
      for (const [d, p] of Object.entries(jours)) {
        if (d > today) continue;
        total += p;
        if (d >= lundi) semaine += p;
      }
      return { cle: e.cle, nom: e.nom, points: total, ...niveau(total), semaine, aujourdhui: jours[today] || 0, serie: serie(e, today, ferme, jours) };
    }),
    facultatives: qFacultatives.all().map((r) => r.id), // exclues des missions
    ptsJour: PTS_JOUR,
    partReleves: PART_RELEVES,
    releves,
  });
});

module.exports = router;
