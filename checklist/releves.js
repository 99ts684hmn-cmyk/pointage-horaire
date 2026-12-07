'use strict';

// Relevés HACCP (Cuisine → Relevés) :
//  - Relevé de températures : enceintes froides du restaurant, N prises par jour,
//    jours de fermeture sans relevé (paramétrables par le restaurant).
//  - Relevé cellule de refroidissement : +63 °C → moins de 10 °C en moins de 2 h.
//  - Relevé congélation : produits congelés, dates et sortie du congélateur.
// Repris de l'appli Resto Gestion (même fonctionnement), pour un seul restaurant.
// Tables dans la base check-lists (checklist.db), créées si absentes : aucune
// donnée existante n'est modifiée.

const express = require('express');
const { db, uid, nowISO } = require('./db');

// Date du jour au fuseau Europe/Paris (le serveur peut tourner en UTC).
const todayParis = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(new Date());
// Heure actuelle à Paris, « HH:MM ».
const hhmmParis = () => new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
// 1 = lundi … 7 = dimanche
function getDayOfWeek(dateStr) {
  const d = new Date(dateStr + 'T12:00:00').getDay();
  return d === 0 ? 7 : d;
}

db.exec(`
  -- Réglages des relevés (clé → valeur JSON).
  CREATE TABLE IF NOT EXISTS releves_settings (
    key        TEXT PRIMARY KEY,
    value      TEXT,
    updated_at TEXT NOT NULL
  );

  -- Enceintes froides suivies (frigos, chambres froides, congélateurs…).
  -- type : 'positif' ou 'negatif'. tmin / tmax : plage acceptée (NULL = pas de limite).
  CREATE TABLE IF NOT EXISTS temp_enceintes (
    id            TEXT PRIMARY KEY,
    nom           TEXT NOT NULL,
    type          TEXT NOT NULL DEFAULT 'positif',
    tmin          REAL,
    tmax          REAL,
    ord           INTEGER NOT NULL DEFAULT 0,
    is_active     INTEGER NOT NULL DEFAULT 1,
    created_at    TEXT NOT NULL
  );
  
  -- Une température par enceinte, par jour et par prise (1 = première prise du jour).
  -- tmin / tmax : plage en vigueur au moment du relevé (gardée pour l'historique).
  CREATE TABLE IF NOT EXISTS temp_releves (
    id            TEXT PRIMARY KEY,
    enceinte_id   TEXT NOT NULL REFERENCES temp_enceintes(id) ON DELETE CASCADE,
    date          TEXT NOT NULL,
    prise         INTEGER NOT NULL,
    temperature   REAL NOT NULL,
    tmin          REAL,
    tmax          REAL,
    action        TEXT,
    par           TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT,
    UNIQUE (enceinte_id, date, prise)
  );
  CREATE INDEX IF NOT EXISTS idx_temp_releves_date ON temp_releves(date);

  CREATE TABLE IF NOT EXISTS refroid_releves (
    id            TEXT PRIMARY KEY,
    date          TEXT NOT NULL,
    produit       TEXT NOT NULL,
    quantite      TEXT,
    heure_debut   TEXT NOT NULL,
    temp_debut    REAL NOT NULL,
    heure_fin     TEXT,
    temp_fin      REAL,
    visa          TEXT,
    action        TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_refroid_date ON refroid_releves(date);

  CREATE TABLE IF NOT EXISTS congel_releves (
    id               TEXT PRIMARY KEY,
    produit          TEXT NOT NULL,
    lot              TEXT,
    quantite         TEXT,
    date_fabrication TEXT,
    date_congelation TEXT NOT NULL,
    dlc_initiale     TEXT,
    date_limite      TEXT,
    temp_enceinte    REAL,
    visa             TEXT,
    date_sortie      TEXT,
    sortie_par       TEXT,
    created_at       TEXT NOT NULL,
    updated_at       TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_congel_date ON congel_releves(date_congelation);
`);
// Migration : catégorie du produit congelé (sert à calculer la date de fin de vie).
if (!db.prepare('PRAGMA table_info(congel_releves)').all().some((c) => c.name === 'categorie')) {
  db.exec('ALTER TABLE congel_releves ADD COLUMN categorie TEXT');
}

const router = express.Router();

// --- Petits outils de validation ---------------------------------------------
const text = (v, max) => String(v == null ? '' : v).trim().slice(0, max) || null;
const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(',', '.'));
  return Number.isFinite(n) && Math.abs(n) < 1000 ? Math.round(n * 10) / 10 : null;
};
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T12:00:00Z'));
const isHeure = (s) => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
const dateOrNull = (s) => (isDate(s) ? s : null);
const isMois = (s) => typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);

// --- Réglages (table releves_settings) -------------------------------------------
const qSet = db.prepare('SELECT value FROM releves_settings WHERE key = ?');
const upSet = db.prepare(`INSERT INTO releves_settings (key, value, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
function getJSON(key, def) {
  const r = qSet.get(key);
  if (!r || r.value == null) return def;
  try { return JSON.parse(r.value); } catch (e) { return def; }
}
const setJSON = (key, val) => upSet.run(key, JSON.stringify(val), nowISO());

// =============================================================================
//  Relevé de températures
// =============================================================================
const MAX_PRISES = 6;
const DEFAULT_LABELS = ['Matin', 'Soir'];
const TYPES = { positif: { tmin: 0, tmax: 4 }, negatif: { tmin: null, tmax: -18 } };

// Heures limites par défaut : de 11 h (1re prise) à 22 h (dernière prise).
function heureParDefaut(i, nb) {
  const h = nb === 1 ? 11 : Math.round(11 + (i * 11) / (nb - 1));
  return String(h).padStart(2, '0') + ':00';
}

function tempConfig() {
  let nb = Number(getJSON('releves_temp_nb_prises', 2));
  if (!Number.isInteger(nb) || nb < 1 || nb > MAX_PRISES) nb = 2;
  const labels = getJSON('releves_temp_libelles', DEFAULT_LABELS);
  const prises = [];
  for (let i = 0; i < nb; i++) {
    const l = Array.isArray(labels) && typeof labels[i] === 'string' && labels[i].trim() ? labels[i].trim() : `Prise ${i + 1}`;
    prises.push({ n: i + 1, label: l });
  }
  // Heure limite de chaque prise (notification si la prise n'est pas faite à cette heure).
  const heures = getJSON('releves_temp_heures', []);
  prises.forEach((p, i) => { p.heure = Array.isArray(heures) && isHeure(heures[i]) ? heures[i] : heureParDefaut(i, nb); });
  let ferme = getJSON('releves_temp_jours_fermeture', []);
  ferme = Array.isArray(ferme) ? ferme.filter((d) => Number.isInteger(d) && d >= 1 && d <= 7) : [];
  const enceintes = db.prepare('SELECT id, nom, type, tmin, tmax FROM temp_enceintes WHERE is_active = 1 ORDER BY ord, nom COLLATE NOCASE').all();
  return { nbPrises: nb, prises, joursFermeture: ferme, enceintes };
}

router.get('/api/releves/temp/config', (req, res) => res.json(tempConfig()));

// { nbPrises, libelles: [..], joursFermeture: [1..7], enceintes: [{ id?, nom, type, tmin, tmax }] }
// Une enceinte absente de la liste est retirée (ses relevés passés restent).
router.put('/api/releves/temp/config', (req, res) => {
  const b = req.body || {};
  const nb = Number(b.nbPrises);
  if (b.nbPrises !== undefined && !(Number.isInteger(nb) && nb >= 1 && nb <= MAX_PRISES)) {
    return res.status(400).json({ error: `Nombre de prises par jour : entre 1 et ${MAX_PRISES}` });
  }
  let encs = null;
  if (b.enceintes !== undefined) {
    if (!Array.isArray(b.enceintes) || b.enceintes.length > 60) return res.status(400).json({ error: 'Liste des enceintes invalide' });
    encs = [];
    for (const e of b.enceintes) {
      const nom = text(e && e.nom, 60);
      if (!nom) return res.status(400).json({ error: 'Chaque enceinte doit avoir un nom' });
      const type = e.type === 'negatif' ? 'negatif' : 'positif';
      const tmin = num(e.tmin); const tmax = num(e.tmax);
      if (tmin != null && tmax != null && tmin > tmax) return res.status(400).json({ error: `« ${nom} » : la température mini dépasse la maxi` });
      encs.push({ id: typeof e.id === 'string' ? e.id : null, nom, type, tmin, tmax });
    }
  }
  db.transaction(() => {
    if (b.nbPrises !== undefined) setJSON('releves_temp_nb_prises', nb);
    if (Array.isArray(b.libelles)) setJSON('releves_temp_libelles', b.libelles.slice(0, MAX_PRISES).map((l) => String(l || '').trim().slice(0, 30)));
    if (Array.isArray(b.heures)) {
      setJSON('releves_temp_heures', b.heures.slice(0, MAX_PRISES).map((h) => (isHeure(h) ? h : null)));
    }
    if (Array.isArray(b.joursFermeture)) {
      setJSON('releves_temp_jours_fermeture', [...new Set(b.joursFermeture.map(Number).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7))].sort());
    }
    if (encs) {
      const existing = new Set(db.prepare('SELECT id FROM temp_enceintes WHERE is_active = 1').all().map((r) => r.id));
      const kept = new Set();
      const now = nowISO();
      encs.forEach((e, i) => {
        if (e.id && existing.has(e.id)) {
          db.prepare('UPDATE temp_enceintes SET nom = ?, type = ?, tmin = ?, tmax = ?, ord = ? WHERE id = ?')
            .run(e.nom, e.type, e.tmin, e.tmax, i + 1, e.id);
          kept.add(e.id);
        } else {
          db.prepare('INSERT INTO temp_enceintes(id,nom,type,tmin,tmax,ord,is_active,created_at) VALUES(?,?,?,?,?,?,1,?)')
            .run(uid(), e.nom, e.type, e.tmin, e.tmax, i + 1, now);
        }
      });
      for (const id of existing) if (!kept.has(id)) db.prepare('UPDATE temp_enceintes SET is_active = 0 WHERE id = ?').run(id);
    }
  })();
  res.json({ ok: true, ...tempConfig() });
});

const RELEVE_COLS = `r.id, r.enceinte_id AS enceinteId, e.nom AS enceinte, r.date, r.prise, r.temperature, r.tmin, r.tmax,
  r.action, r.par, r.created_at AS createdAt, r.updated_at AS updatedAt`;
const horsPlage = (t, tmin, tmax) => (tmin != null && t < tmin) || (tmax != null && t > tmax);
const withFlag = (r) => ({ ...r, horsPlage: horsPlage(r.temperature, r.tmin, r.tmax) });

// Relevés d'un jour (aujourd'hui par défaut).
router.get('/api/releves/temp', (req, res) => {
  const date = isDate(req.query.date) ? req.query.date : todayParis();
  const cfg = tempConfig();
  const releves = db.prepare(`SELECT ${RELEVE_COLS} FROM temp_releves r JOIN temp_enceintes e ON e.id = r.enceinte_id
    WHERE r.date = ? ORDER BY r.prise, e.ord`).all(date).map(withFlag);
  res.json({ date, today: todayParis(), ferme: cfg.joursFermeture.includes(getDayOfWeek(date)), ...cfg, releves });
});

// Relevés d'un mois (historique).
router.get('/api/releves/temp/mois', (req, res) => {
  const mois = isMois(req.query.mois) ? req.query.mois : todayParis().slice(0, 7);
  const releves = db.prepare(`SELECT ${RELEVE_COLS} FROM temp_releves r JOIN temp_enceintes e ON e.id = r.enceinte_id
    WHERE r.date LIKE ? ORDER BY r.date, r.prise, e.ord`).all(mois + '-%').map(withFlag);
  res.json({ mois, today: todayParis(), ...tempConfig(), releves });
});

// Enregistre une prise : { date, prise, par, valeurs: [{ enceinteId, temperature, action }] }.
// Une valeur vide efface le relevé de cette enceinte pour cette prise.
router.put('/api/releves/temp', (req, res) => {
  const b = req.body || {};
  const date = isDate(b.date) ? b.date : todayParis();
  if (date > todayParis()) return res.status(400).json({ error: 'Impossible de saisir un relevé pour un jour à venir' });
  const cfg = tempConfig();
  const prise = Number(b.prise);
  if (!Number.isInteger(prise) || prise < 1 || prise > cfg.nbPrises) return res.status(400).json({ error: 'Prise invalide' });
  const par = text(b.par, 60);
  if (!par) return res.status(400).json({ error: 'Indiquez qui fait le relevé' });
  if (!Array.isArray(b.valeurs)) return res.status(400).json({ error: 'Aucune température' });
  const encs = new Map(cfg.enceintes.map((e) => [e.id, e]));
  const rows = [];
  for (const v of b.valeurs) {
    const e = v && encs.get(v.enceinteId);
    if (!e) continue;
    const empty = v.temperature === null || v.temperature === undefined || String(v.temperature).trim() === '';
    const t = num(v.temperature);
    if (!empty && t == null) return res.status(400).json({ error: `« ${e.nom} » : température invalide` });
    const action = text(v.action, 300);
    if (t != null && horsPlage(t, e.tmin, e.tmax) && !action) {
      return res.status(400).json({ error: `« ${e.nom} » : ${String(t).replace('.', ',')} °C est hors plage, indiquez l'action corrective` });
    }
    rows.push({ e, t, action });
  }
  const now = nowISO();
  db.transaction(() => {
    for (const { e, t, action } of rows) {
      if (t == null) {
        db.prepare('DELETE FROM temp_releves WHERE enceinte_id = ? AND date = ? AND prise = ?').run(e.id, date, prise);
        continue;
      }
      db.prepare(`INSERT INTO temp_releves (id, enceinte_id, date, prise, temperature, tmin, tmax, action, par, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(enceinte_id, date, prise) DO UPDATE SET temperature = excluded.temperature, tmin = excluded.tmin, tmax = excluded.tmax,
          action = excluded.action, par = excluded.par,
          updated_at = CASE WHEN temp_releves.temperature IS excluded.temperature AND temp_releves.action IS excluded.action
            THEN temp_releves.updated_at ELSE ? END`)
        .run(uid(), e.id, date, prise, t, e.tmin, e.tmax, action, par, now, now);
    }
  })();
  res.json({ ok: true });
});

// =============================================================================
//  Cellule de refroidissement
// =============================================================================
const REFROID_COLS = `id, date, produit, quantite, heure_debut AS heureDebut, temp_debut AS tempDebut, heure_fin AS heureFin,
  temp_fin AS tempFin, visa, action, created_at AS createdAt, updated_at AS updatedAt`;
function dureeMin(r) {
  if (!r.heureFin) return null;
  const m = (h) => Number(h.slice(0, 2)) * 60 + Number(h.slice(3, 5));
  let d = m(r.heureFin) - m(r.heureDebut);
  if (d < 0) d += 24 * 60; // passage de minuit
  return d;
}
function refroidStatut(r) {
  const duree = dureeMin(r);
  const problemes = [];
  if (r.tempDebut < 63) problemes.push('départ sous 63 °C');
  if (r.heureFin) {
    if (r.tempFin >= 10) problemes.push('pas sous 10 °C');
    if (duree > 120) problemes.push('plus de 2 h');
  }
  return { ...r, dureeMin: duree, enCours: !r.heureFin, conforme: r.heureFin ? !problemes.length : null, problemes };
}
function refroidFields(b) {
  const date = isDate(b.date) ? b.date : todayParis();
  if (date > todayParis()) return { error: 'Date dans le futur' };
  const produit = text(b.produit, 120);
  if (!produit) return { error: 'Le produit est obligatoire' };
  if (!isHeure(b.heureDebut)) return { error: 'Heure de début invalide' };
  const tempDebut = num(b.tempDebut);
  if (tempDebut == null) return { error: 'Température au début requise' };
  const finVide = !b.heureFin && (b.tempFin === null || b.tempFin === undefined || b.tempFin === '');
  let heureFin = null; let tempFin = null;
  if (!finVide) {
    if (!isHeure(b.heureFin)) return { error: 'Heure de fin invalide' };
    tempFin = num(b.tempFin);
    if (tempFin == null) return { error: 'Température en fin de refroidissement requise' };
    heureFin = b.heureFin;
  }
  const v = { date, produit, quantite: text(b.quantite, 40), heureDebut: b.heureDebut, tempDebut, heureFin, tempFin, visa: text(b.visa, 60), action: text(b.action, 300) };
  const st = refroidStatut(v);
  if (st.conforme === false && !v.action) return { error: `Refroidissement non conforme (${st.problemes.join(', ')}) : indiquez l'action corrective` };
  return { v };
}
const refroidVals = (v) => [v.date, v.produit, v.quantite, v.heureDebut, v.tempDebut, v.heureFin, v.tempFin, v.visa, v.action];

router.get('/api/releves/refroid', (req, res) => {
  const mois = isMois(req.query.mois) ? req.query.mois : todayParis().slice(0, 7);
  const list = db.prepare(`SELECT ${REFROID_COLS} FROM refroid_releves WHERE date LIKE ? ORDER BY date DESC, heure_debut DESC`)
    .all(mois + '-%').map(refroidStatut);
  const enCours = db.prepare(`SELECT ${REFROID_COLS} FROM refroid_releves WHERE heure_fin IS NULL ORDER BY date, heure_debut`)
    .all().map(refroidStatut);
  res.json({ mois, today: todayParis(), list, enCours });
});
router.post('/api/releves/refroid', (req, res) => {
  const f = refroidFields(req.body || {});
  if (f.error) return res.status(400).json({ error: f.error });
  const id = uid();
  db.prepare(`INSERT INTO refroid_releves (id, date, produit, quantite, heure_debut, temp_debut, heure_fin, temp_fin, visa, action, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id, ...refroidVals(f.v), nowISO());
  res.status(201).json({ ok: true, id });
});
router.put('/api/releves/refroid/:id', (req, res) => {
  const f = refroidFields(req.body || {});
  if (f.error) return res.status(400).json({ error: f.error });
  const info = db.prepare(`UPDATE refroid_releves SET date = ?, produit = ?, quantite = ?, heure_debut = ?, temp_debut = ?, heure_fin = ?, temp_fin = ?,
    visa = ?, action = ?, updated_at = ? WHERE id = ?`).run(...refroidVals(f.v), nowISO(), req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Relevé introuvable' });
  res.json({ ok: true });
});
router.delete('/api/releves/refroid/:id', (req, res) => {
  const info = db.prepare('DELETE FROM refroid_releves WHERE id = ?').run(req.params.id);
  res.json({ ok: true, deleted: info.changes });
});

// =============================================================================
//  Congélation
// =============================================================================
const CONGEL_COLS = `id, produit, categorie, lot, quantite, date_fabrication AS dateFabrication, date_congelation AS dateCongelation,
  dlc_initiale AS dlcInitiale, date_limite AS dateLimite, temp_enceinte AS tempEnceinte, visa, date_sortie AS dateSortie,
  sortie_par AS sortiePar, created_at AS createdAt, updated_at AS updatedAt`;
// Durées maximales au congélateur par catégorie (en mois, à −18 °C). Valeurs par
// défaut = bas des fourchettes indicatives courantes (prudent), modifiables
// dans les paramètres. La date de fin de vie = date de congélation + durée.
const CONGEL_CATEGORIES = [
  { key: 'viande', label: 'Viande (hors hachée)', mois: 6 },
  { key: 'viande_hachee', label: 'Viande hachée', mois: 4 },
  { key: 'volaille', label: 'Volaille', mois: 6 },
  { key: 'poisson', label: 'Poisson', mois: 3 },
  { key: 'legumes', label: 'Légumes', mois: 6 },
  { key: 'plat_cuisine', label: 'Plat cuisiné maison', mois: 2 },
  { key: 'pain_patisserie', label: 'Pain et pâtisserie', mois: 1 },
  { key: 'tres_gras', label: 'Produit très gras', mois: 3 },
  { key: 'autre', label: 'Autre', mois: 3 },
];
const CAT_KEYS = new Set(CONGEL_CATEGORIES.map((c) => c.key));
function congelConfig() {
  const saved = getJSON('releves_congel_durees', {}) || {};
  return {
    categories: CONGEL_CATEGORIES.map((c) => {
      const m = Number(saved[c.key]);
      return { key: c.key, label: c.label, mois: Number.isInteger(m) && m >= 1 && m <= 24 ? m : c.mois, defaut: c.mois };
    }),
  };
}
function addMonths(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(d, last));
  return t.toISOString().slice(0, 10);
}
function congelFields(b) {
  const produit = text(b.produit, 120);
  if (!produit) return { error: 'Le produit est obligatoire' };
  if (!isDate(b.dateCongelation)) return { error: 'Date de congélation requise' };
  if (b.dateCongelation > todayParis()) return { error: 'La date de congélation est dans le futur' };
  const t = num(b.tempEnceinte);
  if (b.tempEnceinte !== undefined && b.tempEnceinte !== null && b.tempEnceinte !== '' && t == null) return { error: 'Température de l\'enceinte invalide' };
  const categorie = CAT_KEYS.has(b.categorie) ? b.categorie : null;
  if (!categorie) return { error: 'Choisissez la catégorie du produit' };
  // Date de fin de vie : saisie, sinon calculée d'après la catégorie.
  let dateLimite = dateOrNull(b.dateLimite);
  if (!dateLimite) dateLimite = addMonths(b.dateCongelation, congelConfig().categories.find((c) => c.key === categorie).mois);
  if (dateLimite < b.dateCongelation) return { error: 'La date de fin de vie est avant la date de congélation' };
  return {
    v: [produit, categorie, text(b.lot, 60), text(b.quantite, 40), dateOrNull(b.dateFabrication), b.dateCongelation,
      dateOrNull(b.dlcInitiale), dateLimite, t, text(b.visa, 60)],
  };
}

router.get('/api/releves/congel/config', (req, res) => res.json(congelConfig()));
// { durees: { viande: 6, poisson: 3, … } } (en mois, de 1 à 24).
router.put('/api/releves/congel/config', (req, res) => {
  const d = (req.body || {}).durees;
  if (!d || typeof d !== 'object') return res.status(400).json({ error: 'Durées manquantes' });
  const out = {};
  for (const [k, v] of Object.entries(d)) {
    if (!CAT_KEYS.has(k)) continue;
    const m = Number(v);
    if (!Number.isInteger(m) || m < 1 || m > 24) return res.status(400).json({ error: 'Durée au congélateur : entre 1 et 24 mois' });
    out[k] = m;
  }
  setJSON('releves_congel_durees', out);
  res.json({ ok: true, ...congelConfig() });
});

// vue=stock (au congélateur) ou vue=sortis (200 dernières sorties).
router.get('/api/releves/congel', (req, res) => {
  const sortis = req.query.vue === 'sortis';
  const list = db.prepare(`SELECT ${CONGEL_COLS} FROM congel_releves WHERE date_sortie IS ${sortis ? 'NOT ' : ''}NULL
    ORDER BY ${sortis ? 'date_sortie DESC, updated_at DESC LIMIT 200' : 'COALESCE(date_limite, \'9999\'), date_congelation'}`).all();
  res.json({ today: todayParis(), ...congelConfig(), list });
});
router.post('/api/releves/congel', (req, res) => {
  const f = congelFields(req.body || {});
  if (f.error) return res.status(400).json({ error: f.error });
  const id = uid();
  db.prepare(`INSERT INTO congel_releves (id, produit, categorie, lot, quantite, date_fabrication, date_congelation, dlc_initiale, date_limite,
    temp_enceinte, visa, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, ...f.v, nowISO());
  res.status(201).json({ ok: true, id, dateLimite: f.v[7] });
});
router.put('/api/releves/congel/:id', (req, res) => {
  const f = congelFields(req.body || {});
  if (f.error) return res.status(400).json({ error: f.error });
  const info = db.prepare(`UPDATE congel_releves SET produit = ?, categorie = ?, lot = ?, quantite = ?, date_fabrication = ?, date_congelation = ?, dlc_initiale = ?,
    date_limite = ?, temp_enceinte = ?, visa = ?, updated_at = ? WHERE id = ?`).run(...f.v, nowISO(), req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Produit introuvable' });
  res.json({ ok: true });
});
// Sortie du congélateur : { date?, par? }. { annuler: true } remet le produit en stock.
router.post('/api/releves/congel/:id/sortie', (req, res) => {
  const b = req.body || {};
  const date = b.annuler ? null : (isDate(b.date) ? b.date : todayParis());
  const info = db.prepare('UPDATE congel_releves SET date_sortie = ?, sortie_par = ?, updated_at = ? WHERE id = ?')
    .run(date, b.annuler ? null : text(b.par, 60), nowISO(), req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Produit introuvable' });
  res.json({ ok: true });
});
router.delete('/api/releves/congel/:id', (req, res) => {
  const info = db.prepare('DELETE FROM congel_releves WHERE id = ?').run(req.params.id);
  res.json({ ok: true, deleted: info.changes });
});

// =============================================================================
//  Résumé du jour (sous-titres des tuiles)
// =============================================================================
router.get('/api/releves/resume', (req, res) => {
  const today = todayParis();
  const cfg = tempConfig();
  const ferme = cfg.joursFermeture.includes(getDayOfWeek(today));
  const ids = new Set(cfg.enceintes.map((e) => e.id));
  const rows = db.prepare('SELECT enceinte_id AS e, prise FROM temp_releves WHERE date = ?').all(today)
    .filter((r) => ids.has(r.e) && r.prise <= cfg.nbPrises);
  const prisesFaites = cfg.prises.filter((p) => cfg.enceintes.length && cfg.enceintes.every((e) => rows.some((r) => r.e === e.id && r.prise === p.n))).length;
  const enCours = db.prepare('SELECT COUNT(*) n FROM refroid_releves WHERE heure_fin IS NULL').get().n;
  const stock = db.prepare('SELECT date_limite AS d FROM congel_releves WHERE date_sortie IS NULL').all();
  res.json({
    temp: { ferme, enceintes: cfg.enceintes.length, prises: cfg.nbPrises, prisesFaites },
    refroid: { enCours },
    congel: { enStock: stock.length, depasses: stock.filter((r) => r.d && r.d < today).length },
  });
});

// =============================================================================
//  Alertes à envoyer en notification (lues toutes les 5 minutes par push.js)
// =============================================================================
// Chaque alerte porte des « clés » : une clé déjà notifiée ne l'est plus jamais.
const frDate = (iso) => iso.slice(8, 10) + '/' + iso.slice(5, 7);
function addDays(iso, n) {
  const d = new Date(iso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const CONGEL_PREAVIS_JOURS = 7;
const MATIN_HEURE = '09:00';
const heureFr = (hm) => hm.replace(/^0/, '').replace(':00', ' h').replace(':', ' h ');
const MATIN_FIN = '11:00';

function alertes() {
  const today = todayParis();
  const hm = hhmmParis();
  const out = [];

  // Relevé de températures : prise non faite à son heure limite.
  const cfg = tempConfig();
  if (cfg.enceintes.length && !cfg.joursFermeture.includes(getDayOfWeek(today))) {
    const rows = db.prepare('SELECT enceinte_id AS e, prise FROM temp_releves WHERE date = ?').all(today);
    for (const p of cfg.prises) {
      if (hm < p.heure) continue;
      const manquantes = cfg.enceintes.filter((e) => !rows.some((r) => r.e === e.id && r.prise === p.n));
      if (!manquantes.length) continue;
      const noms = manquantes.map((e) => e.nom);
      out.push({
        type: 'temp',
        keys: [`temp:${today}:${p.n}`],
        title: `🌡️ Relevé « ${p.label} » pas encore fait`,
        body: manquantes.length === cfg.enceintes.length
          ? `Aucune température relevée (prévu avant ${p.heure.replace(':', ' h ')}).`
          : `Manque : ${noms.slice(0, 4).join(', ')}${noms.length > 4 ? '…' : ''}.`,
        url: '/checklist/releves-temperatures.html',
        tag: `temp-${today}-${p.n}`,
      });
    }
  }

  // Notification du matin (9 h) : relevés du jour à faire + produits congelés
  // en fin de vie (dépassée, ou dans les 7 jours). Une fois par jour, et seulement
  // entre 9 h et 11 h (pas de « bonjour » tardif après un redémarrage du serveur).
  // Les jours de fermeture, rien n'est envoyé s'il n'y a rien à signaler.
  if (hm >= MATIN_HEURE && hm < MATIN_FIN) {
    const lignes = [];
    const ferme = cfg.joursFermeture.includes(getDayOfWeek(today));
    if (cfg.enceintes.length && !ferme) {
      lignes.push(`🌡️ Relevés du jour : ${cfg.prises.map((p) => `${p.label} (avant ${heureFr(p.heure)})`).join(', ')}.`);
    }
    const limite = addDays(today, CONGEL_PREAVIS_JOURS);
    const stock = db.prepare(`SELECT produit, date_limite AS d FROM congel_releves
      WHERE date_sortie IS NULL AND date_limite IS NOT NULL AND date_limite <= ? ORDER BY date_limite`).all(limite);
    const liste = (arr) => arr.slice(0, 3).map((r) => `${r.produit} (${frDate(r.d)})`).join(', ') + (arr.length > 3 ? '…' : '');
    const dep = stock.filter((r) => r.d < today);
    const bientot = stock.filter((r) => r.d >= today);
    if (dep.length) lignes.push(`🧊 Fin de vie dépassée : ${liste(dep)}.`);
    if (bientot.length) lignes.push(`🧊 Bientôt en fin de vie : ${liste(bientot)}.`);
    if (!lignes.length && !ferme) lignes.push('Rien de particulier à signaler ce matin. Bon service !');
    if (lignes.length) {
      out.push({
        type: 'matin',
        keys: [`matin:${today}`],
        title: '☀️ Bonjour ! Le point de 9 h',
        body: lignes.join('\n'),
        url: dep.length || (bientot.length && !(cfg.enceintes.length && !ferme)) ? '/checklist/releves-congelation.html' : '/checklist/releves.html',
        tag: `matin-${today}`,
      });
    }
  }
  return out;
}

router.alertes = alertes;
module.exports = router;
