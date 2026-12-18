'use strict';

const path = require('path');
const fs = require('fs');
const express = require('express');
const { db, uid, nowISO, DB_PATH } = require('./db');

const app = express();
const PORT = process.env.CHECKLIST_PORT || 3400;
const ETABLISSEMENT = (process.env.ETABLISSEMENT || '').trim();

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Relevés HACCP (températures, cellule de refroidissement, congélation).
app.use(require('./releves'));
// Design Missions : points, niveau et série (calculés, aucune table en plus).
app.use(require('./jeu'));

// --- Helpers dates --------------------------------------------------------
const DAY_NAMES = { 1: 'Lundi', 2: 'Mardi', 3: 'Mercredi', 4: 'Jeudi', 5: 'Vendredi', 6: 'Samedi', 7: 'Dimanche' };

// Date du jour au fuseau Europe/Paris (le serveur peut tourner en UTC).
function todayParis() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(new Date());
}
// Heure courante (0-23) au fuseau Europe/Paris.
function hourParis() {
  return parseInt(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', hour12: false }).format(new Date()), 10);
}
// « Jour de service » des check-lists journalières : elles basculent à 2h du
// matin, pas à minuit. Entre 00h et 01h59, on est donc encore la veille.
const RESET_HOUR = 2;
function businessToday() {
  const todayStr = todayParis();
  return hourParis() < RESET_HOUR ? getPreviousDate(todayStr) : todayStr;
}
function getDayOfWeek(dateStr) {
  const d = new Date(dateStr + 'T12:00:00');
  const day = d.getDay(); // 0=Dim..6=Sam
  return day === 0 ? 7 : day; // 1=Lun..7=Dim
}
function getPreviousDate(dateStr) {
  const d = new Date(dateStr + 'T12:00:00');
  d.setDate(d.getDate() - 1);
  return new Intl.DateTimeFormat('en-CA').format(d);
}
function localISODate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
// Ancre hebdomadaire (mode WEEKLY_MONDAY) : date du lundi de la « semaine de
// service », qui démarre le lundi à 8h (Europe/Paris). Avant lundi 8h, on est
// encore dans la semaine précédente. Toutes les coches d'une même semaine
// partagent cette session ; reset automatique au lundi 8h suivant.
function mondayAnchor() {
  const todayStr = todayParis();
  const hour = parseInt(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', hour12: false }).format(new Date()), 10);
  const dow = getDayOfWeek(todayStr); // 1=lundi..7=dimanche
  let daysBack = dow - 1;
  if (dow === 1 && hour < 8) daysBack = 7; // lundi avant 8h -> lundi précédent
  const d = new Date(todayStr + 'T12:00:00');
  d.setDate(d.getDate() - daysBack);
  return localISODate(d);
}

// --- Accès données --------------------------------------------------------
const qActiveTemplates = db.prepare('SELECT * FROM templates WHERE is_active = 1 ORDER BY ord ASC');
const qTemplateTasks = db.prepare('SELECT * FROM tasks WHERE template_id = ? AND is_active = 1 ORDER BY ord ASC');
const qSessionByTmplDate = db.prepare('SELECT * FROM sessions WHERE template_id = ? AND date = ?');
const qSessionById = db.prepare('SELECT * FROM sessions WHERE id = ?');
const qCompletions = db.prepare('SELECT * FROM completions WHERE session_id = ?');
// Completions dont la tâche est encore active (ignore les tâches supprimées).
const qActiveCompletions = db.prepare('SELECT c.* FROM completions c JOIN tasks t ON t.id = c.task_id WHERE c.session_id = ? AND t.is_active = 1');
const qActiveTaskIds = db.prepare('SELECT id FROM tasks WHERE template_id = ? AND is_active = 1');
const insCompletionIgnore = db.prepare('INSERT OR IGNORE INTO completions(id, session_id, task_id, is_done, original_date) VALUES(?, ?, ?, 0, NULL)');

// Crée les completions manquantes pour les tâches actives du template : permet à
// une session déjà créée de refléter des tâches ajoutées ensuite (remplissage,
// ajout via l'admin…). À ne PAS appeler pour WEEKLY_CARRY_OVER (completions =
// tâches du jour + reportées, pas toutes les tâches).
function ensureCompletions(sessionId, templateId) {
  const ids = qActiveTaskIds.all(templateId);
  const tx = db.transaction(() => { for (const t of ids) insCompletionIgnore.run(uid(), sessionId, t.id); });
  tx();
}

// Équivalent pour WEEKLY_CARRY_OVER : complète une session déjà créée avec les
// tâches PROGRAMMÉES ce jour-là qui n'y figurent pas encore (tâche ajoutée ou
// remplacée dans l'admin après la création de la session du jour). Les reportées
// ne sont pas touchées.
function ensureWeeklyCompletions(sessionId, templateId, date) {
  const dow = getDayOfWeek(date);
  const due = qTemplateTasks.all(templateId).filter((t) => taskRunsOn(t, dow, date));
  const tx = db.transaction(() => { for (const t of due) insCompletionIgnore.run(uid(), sessionId, t.id); });
  tx();
}

// Une tâche est programmée ce jour (dow 1-7) si son champ `days` (ex. "1,3,5")
// le contient ; sinon on retombe sur day_of_week (compat. hebdo salle).
// Si `weeks` est renseigné (ex. "1,3"), il faut EN PLUS que ce soit la 1re ou
// 3e occurrence de ce jour de semaine dans le mois (ex. « 3e jeudi » = le jeudi
// tombant entre le 15 et le 21). NULL = chaque semaine.
function taskRunsOn(t, dow, date) {
  const onDay = t.days ? t.days.split(',').map((n) => parseInt(n, 10)).includes(dow) : t.day_of_week === dow;
  if (!onDay) return false;
  if (!t.weeks || !date) return true;
  const occurrence = Math.ceil(parseInt(date.slice(8, 10), 10) / 7); // 1..5
  return t.weeks.split(',').map((n) => parseInt(n, 10)).includes(occurrence);
}

// Une session passée (jour de service terminé, ou semaine terminée pour
// WEEKLY_MONDAY) est figée : on ne lui ajoute plus les tâches créées depuis.
// Sinon, ouvrir un ancien rapport y ajoutait, non cochées, des tâches qui
// n'existaient pas encore ce jour-là (la liste paraissait « décochée »).
function sessionIsPast(template, session) {
  if (template.reset_mode === 'WEEKLY_MONDAY') return session.date < mondayAnchor();
  return session.date < businessToday();
}
function syncCompletions(template, session) {
  if (sessionIsPast(template, session)) return;
  if (template.reset_mode !== 'WEEKLY_CARRY_OVER') ensureCompletions(session.id, template.id);
  else ensureWeeklyCompletions(session.id, template.id, session.date);
}

function createSession(template, date, todayDow) {
  const tasks = qTemplateTasks.all(template.id);
  let taskData = [];

  if (template.reset_mode === 'WEEKLY_CARRY_OVER') {
    const todayTasks = tasks.filter((t) => taskRunsOn(t, todayDow, date));
    const included = new Set(todayTasks.map((t) => t.id));
    const carried = [];
    const prevDate = getPreviousDate(date);
    const prevSession = qSessionByTmplDate.get(template.id, prevDate);
    if (prevSession) {
      // Seules les tâches encore actives sont reportées : une tâche supprimée
      // dans l'admin ne doit pas se reporter (invisible) de jour en jour.
      const active = new Set(tasks.map((t) => t.id));
      for (const tc of qCompletions.all(prevSession.id)) {
        if (!tc.is_done && active.has(tc.task_id) && !included.has(tc.task_id)) {
          carried.push({ taskId: tc.task_id, originalDate: tc.original_date || prevDate });
          included.add(tc.task_id);
        }
      }
    }
    taskData = [
      ...todayTasks.map((t) => ({ taskId: t.id, originalDate: null })),
      ...carried.map((c) => ({ taskId: c.taskId, originalDate: c.originalDate })),
    ];
  } else {
    // AUTO_DAILY, MANUAL, CARRY_OVER : toutes les tâches remises à zéro
    taskData = tasks.map((t) => ({ taskId: t.id, originalDate: null }));
  }

  const sessionId = uid();
  const tx = db.transaction(() => {
    db.prepare('INSERT INTO sessions(id,template_id,date,status,created_at) VALUES(?,?,?,?,?)')
      .run(sessionId, template.id, date, 'EN_COURS', nowISO());
    const ins = db.prepare('INSERT INTO completions(id,session_id,task_id,is_done,original_date) VALUES(?,?,?,0,?)');
    for (const td of taskData) ins.run(uid(), sessionId, td.taskId, td.originalDate);
  });
  tx();
  return qSessionById.get(sessionId);
}

// GET /api/sessions?date=YYYY-MM-DD — liste des check-lists du jour (création paresseuse)
app.get('/api/sessions', (req, res) => {
  const date = req.query.date || businessToday();
  const todayDow = getDayOfWeek(date);
  const templates = qActiveTemplates.all();

  const weekDate = mondayAnchor();
  // Une check-list en erreur ne doit pas bloquer toutes les autres : on l'écarte,
  // on journalise, et l'erreur remonte dans l'en-tête X-Session-Errors (diagnostic).
  const errors = [];
  const out = templates.map((template) => {
    try {
      return sessionSummary(template, date, todayDow, weekDate);
    } catch (e) {
      console.error(`[checklist] /api/sessions ${date} « ${template.name} » :`, e);
      errors.push(`${template.name}: ${e && e.message ? e.message : e}`);
      return null;
    }
  }).filter(Boolean);
  if (errors.length) res.set('X-Session-Errors', encodeURIComponent(errors.join(' | ').slice(0, 900)));
  res.json(out);
});

function sessionSummary(template, date, todayDow, weekDate) {
  {
    // Les check-lists hebdo-lundi partagent une session par semaine (datée du
    // lundi) ; les autres ont une session par jour.
    const sessDate = template.reset_mode === 'WEEKLY_MONDAY' ? weekDate : date;
    let session = qSessionByTmplDate.get(template.id, sessDate);
    if (!session) session = createSession(template, sessDate, getDayOfWeek(sessDate));
    syncCompletions(template, session);
    const comps = qActiveCompletions.all(session.id);
    const totalTasks = comps.length;
    const doneTasks = comps.filter((c) => c.is_done).length;
    const carriedCount = comps.filter((c) => c.original_date !== null).length;
    return {
      id: session.id,
      templateId: template.id,
      templateName: template.name,
      templateType: template.type,
      templateColor: template.color,
      templateIcon: template.icon,
      resetMode: template.reset_mode,
      category: template.category || 'general',
      templateGroup: template.grp || null, // bloc d'affichage (page cuisine)
      date: session.date,
      status: session.status,
      completedBy: session.completed_by,
      completedAt: session.completed_at,
      totalTasks,
      doneTasks,
      carriedCount,
      progress: totalTasks > 0 ? Math.round((doneTasks / totalTasks) * 100) : 0,
      todayLabel: template.reset_mode === 'WEEKLY_CARRY_OVER' ? DAY_NAMES[todayDow]
        : (template.reset_mode === 'WEEKLY_MONDAY' ? `Semaine du ${session.date.split('-').reverse().slice(0, 2).join('/')}` : null),
    };
  }
}

// GET /api/sessions/:id — détail d'une session
app.get('/api/sessions/:id', (req, res) => {
  const session = qSessionById.get(req.params.id);
  if (!session) return res.status(404).json({ error: 'Session introuvable' });
  const template = db.prepare('SELECT * FROM templates WHERE id = ?').get(session.template_id);
  syncCompletions(template, session);
  const tmplTasks = qTemplateTasks.all(session.template_id);
  const byId = new Map(tmplTasks.map((t) => [t.id, t]));
  const comps = qCompletions.all(session.id);
  const isWeekly = template.reset_mode === 'WEEKLY_CARRY_OVER';

  let tasks;
  if (isWeekly) {
    tasks = comps.map((c) => {
      const task = byId.get(c.task_id);
      if (!task) return null;
      // Jour affiché sur une tâche reportée = jour d'origine du report (sinon,
      // avec des tâches multi-jours, l'étiquette « Reporté » restait vide).
      const dayLabel = c.original_date ? DAY_NAMES[getDayOfWeek(c.original_date)]
        : (task.day_of_week ? DAY_NAMES[task.day_of_week] : null);
      return {
        id: task.id, title: task.title, order: task.ord, dayOfWeek: task.day_of_week,
        dayLabel,
        isDone: !!c.is_done, doneAt: c.done_at || null, completionId: c.id,
        originalDate: c.original_date || null, isCarriedOver: !!c.original_date,
      };
    }).filter(Boolean).sort((a, b) => {
      if (a.isCarriedOver !== b.isCarriedOver) return a.isCarriedOver ? 1 : -1;
      return a.order - b.order;
    });
  } else {
    // Uniquement les tâches de CETTE session (une session passée ne reçoit pas
    // les tâches créées après coup ; une session du jour les a toutes).
    tasks = tmplTasks.filter((task) => comps.some((x) => x.task_id === task.id)).map((task) => {
      const c = comps.find((x) => x.task_id === task.id);
      return {
        id: task.id, title: task.title, order: task.ord, dayOfWeek: task.day_of_week ?? null, dayLabel: null,
        isDone: !!(c && c.is_done), doneAt: (c && c.done_at) || null, completionId: c ? c.id : null,
        originalDate: null, isCarriedOver: false,
      };
    });
  }

  res.json({
    id: session.id, templateId: session.template_id, templateName: template.name,
    templateType: template.type, templateColor: template.color, templateIcon: template.icon,
    resetMode: template.reset_mode, category: template.category || 'general',
    date: session.date, status: session.status,
    completedBy: session.completed_by, completedAt: session.completed_at, tasks,
  });
});

// PATCH /api/sessions/:id — cocher une tâche / finaliser / réouvrir
app.patch('/api/sessions/:id', (req, res) => {
  const sessionId = req.params.id;
  const body = req.body || {};
  const session = qSessionById.get(sessionId);
  if (!session) return res.status(404).json({ error: 'Session introuvable' });

  if (body.action === 'toggle_task') {
    const { taskId, isDone } = body;
    const task = db.prepare('SELECT id FROM tasks WHERE id = ? AND template_id = ?').get(String(taskId || ''), session.template_id);
    if (!task) return res.status(400).json({ error: 'Tâche inconnue' });
    const c = db.prepare('SELECT id FROM completions WHERE session_id = ? AND task_id = ?').get(sessionId, taskId);
    if (c) {
      db.prepare('UPDATE completions SET is_done = ?, done_at = ? WHERE id = ?')
        .run(isDone ? 1 : 0, isDone ? nowISO() : null, c.id);
    } else {
      // Completion absente (tâche ajoutée après la création de la session) : on la crée.
      db.prepare('INSERT INTO completions(id, session_id, task_id, is_done, done_at, original_date) VALUES(?, ?, ?, ?, ?, NULL)')
        .run(uid(), sessionId, taskId, isDone ? 1 : 0, isDone ? nowISO() : null);
    }
    return res.json({ ok: true });
  }
  if (body.action === 'complete') {
    db.prepare('UPDATE sessions SET status = ?, completed_by = ?, completed_at = ? WHERE id = ?')
      .run('TERMINE', body.completedBy || null, nowISO(), sessionId);
    return res.json({ ok: true });
  }
  if (body.action === 'reopen') {
    db.prepare('UPDATE sessions SET status = ?, completed_by = NULL, completed_at = NULL WHERE id = ?')
      .run('EN_COURS', sessionId);
    return res.json({ ok: true });
  }
  return res.status(400).json({ error: 'Action inconnue' });
});

// GET /api/templates — templates actifs + tâches
app.get('/api/templates', (req, res) => {
  const templates = qActiveTemplates.all().map((t) => ({
    id: t.id, name: t.name, icon: t.icon, type: t.type, resetMode: t.reset_mode,
    category: t.category || 'general',
    group: t.grp || null, // bloc d'affichage (page cuisine)
    tasks: qTemplateTasks.all(t.id).map((task) => ({ id: task.id, title: task.title, order: task.ord, days: task.days || null, weeks: task.weeks || null, dayOfWeek: task.day_of_week ?? null })),
  }));
  res.json(templates);
});

// Verrou « admin check-lists » : délègue au contrôle injecté par le serveur
// principal (même mot de passe que l'admin pointage). En exécution autonome
// (pas d'injection), on laisse passer pour ne pas casser un lancement isolé.
function requireAdmin(req, res, next) {
  const fn = req.app.locals.requireAdmin;
  if (typeof fn !== 'function') return next();
  return fn(req, res, next);
}

// POST /api/templates — créer une nouvelle check-list (depuis l'admin)
const RESET_MODES = ['AUTO_DAILY', 'CARRY_OVER', 'MANUAL', 'WEEKLY_CARRY_OVER', 'WEEKLY_MONDAY'];
const CATEGORIES = ['general', 'manager', 'bar', 'cuisine', 'resp_cuisine'];
app.post('/api/templates', requireAdmin, (req, res) => {
  const b = req.body || {};
  const name = (b.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Nom requis' });
  const icon = (b.icon || '').trim() || '📋';
  const resetMode = RESET_MODES.includes(b.resetMode) ? b.resetMode : 'AUTO_DAILY';
  const category = CATEGORIES.includes(b.category) ? b.category : 'general';
  const group = cleanGroup(b.group);
  // Type unique (les types « seed » sont en MAJUSCULES connues ; on préfixe).
  const type = 'CUSTOM_' + uid().replace(/-/g, '').slice(0, 12).toUpperCase();
  const last = db.prepare('SELECT MAX(ord) m FROM templates WHERE category = ?').get(category);
  const id = uid();
  db.prepare('INSERT INTO templates(id,name,type,color,icon,reset_mode,ord,is_active,category,grp,created_at) VALUES(?,?,?,?,?,?,?,1,?,?,?)')
    .run(id, name, type, null, icon, resetMode, (last.m || 0) + 1, category, group, nowISO());
  res.status(201).json({ id, name, icon, resetMode, category, group, type, tasks: [] });
});

// DELETE /api/templates/:id — désactiver une check-list (soft delete : l'historique
// des sessions/coches reste en base, la check-list disparaît simplement de l'app).
app.delete('/api/templates/:id', requireAdmin, (req, res) => {
  db.prepare('UPDATE templates SET is_active = 0 WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// Nom de bloc nettoyé : texte court, ou NULL (hors bloc).
function cleanGroup(v) {
  if (typeof v !== 'string') return null;
  const g = v.trim().slice(0, 40);
  return g || null;
}

// PATCH /api/templates/:id — renommer, changer l'icône, le bloc et/ou l'équipe d'une check-list.
app.patch('/api/templates/:id', requireAdmin, (req, res) => {
  const b = req.body || {};
  const sets = [];
  const args = [];
  if (typeof b.name === 'string' && b.name.trim()) { sets.push('name = ?'); args.push(b.name.trim()); }
  if (typeof b.icon === 'string' && b.icon.trim()) { sets.push('icon = ?'); args.push(b.icon.trim()); }
  if (b.group !== undefined) { sets.push('grp = ?'); args.push(cleanGroup(b.group)); } // '' → hors bloc
  // Changer d'équipe (ex. une check-list faite par la cuisine mais rangée en salle) :
  // elle passe alors dans la liste, le rapport et le choix du personnel de l'autre équipe.
  if (b.category !== undefined) {
    if (!CATEGORIES.includes(b.category)) return res.status(400).json({ error: 'Équipe inconnue' });
    sets.push('category = ?'); args.push(b.category);
  }
  if (!sets.length) return res.status(400).json({ error: 'Rien à modifier' });
  args.push(req.params.id);
  const r = db.prepare(`UPDATE templates SET ${sets.join(', ')} WHERE id = ?`).run(...args);
  if (!r.changes) return res.status(404).json({ error: 'Check-list introuvable' });
  res.json({ ok: true });
});

// POST /api/templates/:id/tasks — ajouter une tâche
app.post('/api/templates/:id/tasks', requireAdmin, (req, res) => {
  const title = (req.body && req.body.title || '').trim();
  if (!title) return res.status(400).json({ error: 'Titre requis' });
  const last = db.prepare('SELECT MAX(ord) m FROM tasks WHERE template_id = ?').get(req.params.id);
  // Sur une check-list hebdo (report par jour), une nouvelle tâche est par défaut
  // programmée tous les jours (l'utilisateur restreint ensuite via l'éditeur).
  const tmpl = db.prepare('SELECT reset_mode FROM templates WHERE id = ?').get(req.params.id);
  const days = tmpl && tmpl.reset_mode === 'WEEKLY_CARRY_OVER' ? '1,2,3,4,5,6,7' : null;
  const id = uid();
  db.prepare('INSERT INTO tasks(id,template_id,title,ord,is_active,day_of_week,days,created_at) VALUES(?,?,?,?,1,NULL,?,?)')
    .run(id, req.params.id, title, (last.m || 0) + 1, days, nowISO());
  res.status(201).json({ id, title, days });
});

// PUT /api/templates/:id/tasks/order — réordonner les tâches (glisser-déposer)
app.put('/api/templates/:id/tasks/order', requireAdmin, (req, res) => {
  const order = req.body && req.body.order;
  if (!Array.isArray(order)) return res.status(400).json({ error: 'Format invalide' });
  const upd = db.prepare('UPDATE tasks SET ord = ? WHERE id = ? AND template_id = ?');
  db.transaction(() => { order.forEach((taskId, i) => upd.run(i + 1, String(taskId), req.params.id)); })();
  res.json({ ok: true });
});

// PUT /api/templates/order — réordonner les check-lists (glisser-déposer admin).
app.put('/api/templates/order', requireAdmin, (req, res) => {
  const order = req.body && req.body.order;
  if (!Array.isArray(order)) return res.status(400).json({ error: 'Format invalide' });
  const upd = db.prepare('UPDATE templates SET ord = ? WHERE id = ?');
  db.transaction(() => { order.forEach((id, i) => upd.run(i + 1, String(id))); })();
  res.json({ ok: true });
});

// PATCH /api/tasks/:id — renommer et/ou changer les jours programmés (days)
app.patch('/api/tasks/:id', requireAdmin, (req, res) => {
  const b = req.body || {};
  if (typeof b.days === 'string') {
    // Normalise "1,3,5" (jours 1-7 uniques, triés). Chaîne vide = aucun jour.
    const days = b.days.split(',').map((n) => parseInt(n, 10)).filter((n) => n >= 1 && n <= 7);
    const uniq = [...new Set(days)].sort((a, c) => a - c).join(',');
    // On efface aussi l'ancien champ day_of_week (jour unique hérité) : sinon il
    // referait surface quand `days` est vidé (tous les jours décochés).
    db.prepare('UPDATE tasks SET days = ?, day_of_week = NULL WHERE id = ?').run(uniq || null, req.params.id);
  }
  if (typeof b.weeks === 'string') {
    // Occurrences dans le mois "1,3" (1-5 uniques, triées). Vide = chaque semaine.
    const weeks = b.weeks.split(',').map((n) => parseInt(n, 10)).filter((n) => n >= 1 && n <= 5);
    const uniq = [...new Set(weeks)].sort((a, c) => a - c).join(',');
    db.prepare('UPDATE tasks SET weeks = ? WHERE id = ?').run(uniq || null, req.params.id);
  }
  if (typeof b.title === 'string') {
    const title = b.title.trim();
    if (title) db.prepare('UPDATE tasks SET title = ? WHERE id = ?').run(title, req.params.id);
  }
  res.json({ ok: true });
});

// DELETE /api/tasks/:id — désactiver (soft delete)
app.delete('/api/tasks/:id', requireAdmin, (req, res) => {
  db.prepare('UPDATE tasks SET is_active = 0 WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// --- Employés -------------------------------------------------------------
app.get('/api/employees', (req, res) => {
  res.json(db.prepare('SELECT id, name FROM employees WHERE is_active = 1 ORDER BY name ASC').all());
});
app.post('/api/employees', requireAdmin, (req, res) => {
  const name = (req.body && req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Nom requis' });
  const id = uid();
  db.prepare('INSERT INTO employees(id,name,is_active) VALUES(?,?,1)').run(id, name);
  res.status(201).json({ id, name });
});
app.delete('/api/employees/:id', requireAdmin, (req, res) => {
  db.prepare('UPDATE employees SET is_active = 0 WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// GET /api/reports?from=&to=&type= — historique
app.get('/api/reports', (req, res) => {
  const { from, to, type, scope } = req.query;
  const where = [];
  const args = [];
  if (from) { where.push('s.date >= ?'); args.push(from); }
  if (to) { where.push('s.date <= ?'); args.push(to); }
  if (type) { where.push('t.type = ?'); args.push(type); }
  // scope=salle → tout sauf la cuisine et les managers ; scope=manager → managers
  // salle uniquement ; scope=cuisine → cuisine uniquement.
  if (scope === 'salle') where.push("COALESCE(t.category,'general') NOT IN ('cuisine','manager')");
  else if (scope === 'manager') where.push("t.category = 'manager'");
  else if (scope === 'cuisine') where.push("t.category = 'cuisine'");
  const sql = `
    SELECT s.*, t.name tname, t.type ttype, t.color tcolor, t.icon ticon, t.category tcategory, t.grp tgrp
    FROM sessions s JOIN templates t ON t.id = s.template_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY s.date DESC, s.created_at DESC`;
  const rows = db.prepare(sql).all(...args);
  const out = rows.map((s) => {
    // Mêmes règles que la liste du jour : les tâches supprimées ne comptent pas
    // (sinon un rapport « 20/33 » pour une liste entièrement cochée).
    const comps = qActiveCompletions.all(s.id);
    const total = comps.length;
    const done = comps.filter((c) => c.is_done).length;
    return {
      id: s.id, date: s.date, templateName: s.tname, templateType: s.ttype,
      templateColor: s.tcolor, templateIcon: s.ticon, category: s.tcategory || 'general', status: s.status,
      templateGroup: s.tgrp || null,
      completedBy: s.completed_by || '-', completedAt: s.completed_at,
      totalTasks: total, doneTasks: done, progress: total > 0 ? Math.round((done / total) * 100) : 0,
    };
  });
  res.json(out);
});

app.get('/api/config', (req, res) => {
  res.json({ establishment: ETABLISSEMENT || '' });
});

// --- Grille COMMANDES (cuisine) -------------------------------------------
// Une case cochée « faite » le reste 3 jours puis repasse automatiquement en
// « à faire » (échéance par case, calculée à la lecture via checked_at).
const CMD_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
function cellDone(checkedAt) {
  return !!(checkedAt && (Date.now() - Date.parse(checkedAt)) < CMD_WINDOW_MS);
}

// GET /api/commandes — grille complète (fournisseurs + cases par jour 1..7)
app.get('/api/commandes', (req, res) => {
  const rows = db.prepare('SELECT * FROM commandes_rows WHERE is_active = 1 ORDER BY ord ASC').all();
  const cells = db.prepare('SELECT * FROM commandes_cells').all();
  const byRow = {};
  for (const c of cells) {
    const r = (byRow[c.row_id] = byRow[c.row_id] || {});
    const d = (r[c.day] = r[c.day] || { cmd: null, liv: null });
    const item = { id: c.id, label: c.label, done: cellDone(c.checked_at), checkedAt: c.checked_at || null };
    if (c.kind === 'LIV') d.liv = item; else d.cmd = item;
  }
  res.json({ rows: rows.map((r) => ({ id: r.id, label: r.label, sublabel: r.sublabel || '', cells: byRow[r.id] || {} })) });
});

// POST /api/commandes/cells/:id/toggle — cocher / décocher une case
app.post('/api/commandes/cells/:id/toggle', (req, res) => {
  const cell = db.prepare('SELECT * FROM commandes_cells WHERE id = ?').get(req.params.id);
  if (!cell) return res.status(404).json({ error: 'Case introuvable' });
  const done = cellDone(cell.checked_at);
  db.prepare('UPDATE commandes_cells SET checked_at = ? WHERE id = ?').run(done ? null : nowISO(), cell.id);
  res.json({ ok: true, done: !done });
});

// POST /api/commandes/rows — ajouter un fournisseur
app.post('/api/commandes/rows', (req, res) => {
  const label = (req.body && req.body.label || '').trim();
  if (!label) return res.status(400).json({ error: 'Nom requis' });
  const sublabel = (req.body && req.body.sublabel || '').trim();
  const last = db.prepare('SELECT MAX(ord) m FROM commandes_rows').get();
  const id = uid();
  db.prepare('INSERT INTO commandes_rows(id,label,sublabel,ord,is_active,created_at) VALUES(?,?,?,?,1,?)')
    .run(id, label, sublabel, (last.m || 0) + 1, nowISO());
  res.status(201).json({ id, label, sublabel });
});

// PATCH /api/commandes/rows/:id — renommer un fournisseur
app.patch('/api/commandes/rows/:id', (req, res) => {
  const label = (req.body && req.body.label || '').trim();
  if (!label) return res.status(400).json({ error: 'Nom requis' });
  const sublabel = (req.body && req.body.sublabel || '').trim();
  db.prepare('UPDATE commandes_rows SET label = ?, sublabel = ? WHERE id = ?').run(label, sublabel, req.params.id);
  res.json({ ok: true });
});

// DELETE /api/commandes/rows/:id — désactiver un fournisseur (soft delete)
app.delete('/api/commandes/rows/:id', (req, res) => {
  db.prepare('UPDATE commandes_rows SET is_active = 0 WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// PUT /api/commandes/cell — définir le libellé d'une case (upsert). Libellé vide
// = on efface la case. Conserve l'état coché si la case existait déjà.
app.put('/api/commandes/cell', (req, res) => {
  const b = req.body || {};
  const rowId = (b.rowId || '').trim();
  const day = parseInt(b.day, 10);
  const kind = b.kind === 'LIV' ? 'LIV' : 'CMD';
  const label = (b.label || '').trim();
  if (!rowId || !(day >= 1 && day <= 7)) return res.status(400).json({ error: 'Paramètres invalides' });
  const existing = db.prepare('SELECT * FROM commandes_cells WHERE row_id = ? AND day = ? AND kind = ?').get(rowId, day, kind);
  if (!label) {
    if (existing) db.prepare('DELETE FROM commandes_cells WHERE id = ?').run(existing.id);
    return res.json({ ok: true, cleared: true });
  }
  if (existing) {
    db.prepare('UPDATE commandes_cells SET label = ? WHERE id = ?').run(label, existing.id);
    return res.json({ ok: true, id: existing.id });
  }
  const id = uid();
  db.prepare('INSERT INTO commandes_cells(id,row_id,day,kind,label,checked_at) VALUES(?,?,?,?,?,NULL)').run(id, rowId, day, kind, label);
  res.status(201).json({ ok: true, id });
});

// --- Tableaux MENUS (cuisine, style tableau blanc) ------------------------
// 3 tableaux : « cette semaine », « semaine prochaine », « groupes (J+7) ».
// Les cases sont indexées par DATE réelle → la semaine prochaine glisse
// automatiquement en « cette semaine » la semaine suivante ; l'historique reste.
function mondayOf(dateStr) {
  const dow = getDayOfWeek(dateStr); // 1=lundi..7=dimanche
  const d = new Date(dateStr + 'T12:00:00');
  d.setDate(d.getDate() - (dow - 1));
  return localISODate(d);
}
function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T12:00:00');
  d.setDate(d.getDate() + n);
  return localISODate(d);
}
function weekDates(monday) { return Array.from({ length: 7 }, (_, i) => addDays(monday, i)); }

// GET /api/menus — repères des 3 tableaux + contenu des cases.
// Menus : une seule date repère = le LUNDI de la semaine (colonnes début/fin de
// semaine, donc slots du type debut_entree / fin_pj…). Groupes : 7 jours (J+7).
app.get('/api/menus', (req, res) => {
  const today = todayParis();
  const m1 = mondayOf(today);
  const m2 = addDays(m1, 7);
  const m3 = addDays(m1, 14); // semaine suivante (J+14)
  // Groupes : fenêtre de 7 jours à partir de `groupStart` (défaut = aujourd'hui),
  // navigable côté client (semaine précédente / suivante).
  let gStart = String(req.query.groupStart || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(gStart)) gStart = today;
  // Largeur de la fenêtre : 7 jours par défaut, jusqu'à 31 (page Groupes = 21,
  // PDF des groupes = 30).
  let gDays = parseInt(req.query.groupDays, 10);
  if (!(gDays >= 7 && gDays <= 31)) gDays = 7;
  const groupes = Array.from({ length: gDays }, (_, i) => addDays(gStart, i));
  const dates = [...new Set([m1, m2, m3, ...groupes])];
  const rows = dates.length
    ? db.prepare(`SELECT date, slot, value, pinned FROM menu_cells WHERE date IN (${dates.map(() => '?').join(',')})`).all(...dates)
    : [];
  const cells = {};
  const pins = {}; // { date: { slot: 1 } } — cases épinglées (affichées au bandeau)
  for (const r of rows) {
    (cells[r.date] = cells[r.date] || {})[r.slot] = r.value;
    if (r.pinned) (pins[r.date] = pins[r.date] || {})[r.slot] = 1;
  }
  res.json({ semaineMonday: m1, semaineProMonday: m2, semaineSuivMonday: m3, today, groupStart: gStart, groupes, cells, pins });
});

// Heure d'un groupe : champ « Heure d'arrivée », sinon l'heure écrite au DÉBUT
// des infos (ex. « 21:00 – Dîner samedi · Tables… », « 12h30 … », « 19h … »).
function withHeure(g) {
  if (g && !g.heure) {
    const m = /^\s*(\d{1,2})\s*[:hH]\s*(\d{2})?(?!\d)/.exec(g.infos || '');
    if (m && Number(m[1]) < 24 && Number(m[2] || 0) < 60) g.heure = `${m[1].padStart(2, '0')}:${m[2] || '00'}`;
  }
  return g;
}

// GET /api/menus/recap — tout l'historique, par date décroissante.
// menus : une entrée par semaine (date = lundi) ; groupes : une entrée par jour.
app.get('/api/menus/recap', (req, res) => {
  const rows = db.prepare('SELECT date, slot, value FROM menu_cells ORDER BY date DESC').all();
  const menusByDate = {};
  const groupes = [];
  for (const r of rows) {
    if (r.slot === 'groupe') groupes.push({ date: r.date, value: r.value });
    else (menusByDate[r.date] = menusByDate[r.date] || {})[r.slot] = r.value;
  }
  const menus = Object.keys(menusByDate).sort().reverse().map((d) => ({ monday: d, cells: menusByDate[d] }));
  res.json({ menus, groupes });
});

// GET /api/menus/apercu — bandeau cuisine : menu de la semaine en cours + les 3
// prochains groupes (date >= aujourd'hui, non annulés).
app.get('/api/menus/apercu', (req, res) => {
  const today = todayParis();
  const m1 = mondayOf(today);
  const m2 = addDays(m1, 7);
  // Le week-end (samedi dès 8h, ou dimanche), on affiche déjà le menu de la
  // semaine prochaine (la semaine en cours est finie).
  const dow = getDayOfWeek(today); // 1=lundi..7=dimanche
  const menuNextWeek = (dow === 6 && hourParis() >= 8) || dow === 7;
  const menuMonday = menuNextWeek ? m2 : m1;
  // Bandeau : on n'affiche QUE les cases épinglées (pinned = 1) et non vides.
  const menuRows = db.prepare("SELECT slot, value FROM menu_cells WHERE date = ? AND pinned = 1 AND TRIM(value) <> ''").all(menuMonday);
  const menu = {};
  menuRows.forEach((r) => { if (r.slot !== 'groupe') menu[r.slot] = r.value; });

  const grpRows = db.prepare("SELECT date, value FROM menu_cells WHERE slot = 'groupe' AND date >= ? ORDER BY date ASC").all(today);
  const groupes = [];
  for (const r of grpRows) {
    let arr = [];
    try { const o = JSON.parse(r.value); arr = Array.isArray(o) ? o : (o && typeof o === 'object' ? [o] : []); }
    catch (e) { arr = [{ nom: r.value }]; }
    for (const g of arr) {
      if (g && !g.annule && (g.nom || '').trim()) groupes.push({ date: r.date, nom: g.nom, pers: g.pers || '', heure: withHeure(g).heure || '' });
      if (groupes.length >= 3) break;
    }
    if (groupes.length >= 3) break;
  }
  res.json({ semaineMonday: menuMonday, menuNextWeek, menu, groupes });
});

// --- PPP (modèles de commandes à trous) -----------------------------------
app.get('/api/ppp', (req, res) => {
  res.json(db.prepare('SELECT key, label, icon, body FROM ppp_templates ORDER BY ord ASC').all());
});
app.put('/api/ppp/:key', (req, res) => {
  const body = req.body && typeof req.body.body === 'string' ? req.body.body : null;
  if (body == null) return res.status(400).json({ error: 'Corps requis' });
  const r = db.prepare('UPDATE ppp_templates SET body = ?, updated_at = ? WHERE key = ?').run(body, nowISO(), req.params.key);
  if (!r.changes) return res.status(404).json({ error: 'Modèle inconnu' });
  res.json({ ok: true });
});

// --- Rapport managers cuisine (un rapport par jour de service) -------------
function rowRapport(r) {
  let items = [];
  try { items = JSON.parse(r.items); } catch (e) { items = []; }
  return { date: r.date, items: Array.isArray(items) ? items : [], auteur: r.auteur || '', updated_at: r.updated_at };
}
// GET /api/rapport-managers : rapport du jour + historique (60 derniers jours remplis).
app.get('/api/rapport-managers', (req, res) => {
  const today = businessToday();
  const cur = db.prepare('SELECT * FROM cuisine_rapports WHERE date = ?').get(today);
  const hist = db.prepare('SELECT * FROM cuisine_rapports WHERE date < ? ORDER BY date DESC LIMIT 60').all(today);
  res.json({ date: today, rapport: cur ? rowRapport(cur) : null, historique: hist.map(rowRapport) });
});
// PUT /api/rapport-managers : enregistre le rapport du jour de service en cours
// (les jours passés restent en lecture seule).
app.put('/api/rapport-managers', (req, res) => {
  const b = req.body || {};
  if (!Array.isArray(b.items)) return res.status(400).json({ error: 'Rubriques requises' });
  const items = b.items.slice(0, 50).map((it) => ({
    label: String((it && it.label) || '').slice(0, 200),
    value: String((it && it.value) || '').slice(0, 4000),
  })).filter((it) => it.label);
  const auteur = String(b.auteur || '').trim().slice(0, 80) || null;
  const today = businessToday();
  db.prepare(`INSERT INTO cuisine_rapports(date, items, auteur, updated_at) VALUES(?,?,?,?)
    ON CONFLICT(date) DO UPDATE SET items = excluded.items, auteur = excluded.auteur, updated_at = excluded.updated_at`)
    .run(today, JSON.stringify(items), auteur, nowISO());
  res.json({ ok: true, date: today });
});

// PUT /api/menus/cell — écrire / effacer une case (upsert par date + slot)
app.put('/api/menus/cell', (req, res) => {
  const b = req.body || {};
  const date = String(b.date || '').trim();
  const slot = String(b.slot || '').trim();
  const value = String(b.value == null ? '' : b.value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !slot) return res.status(400).json({ error: 'Paramètres invalides' });
  const existing = db.prepare('SELECT id FROM menu_cells WHERE date = ? AND slot = ?').get(date, slot);
  if (!value) {
    if (existing) db.prepare('DELETE FROM menu_cells WHERE id = ?').run(existing.id);
    return res.json({ ok: true, cleared: true });
  }
  if (existing) {
    db.prepare('UPDATE menu_cells SET value = ?, updated_at = ? WHERE id = ?').run(value, nowISO(), existing.id);
    return res.json({ ok: true, id: existing.id });
  }
  const id = uid();
  db.prepare('INSERT INTO menu_cells(id,date,slot,value,updated_at) VALUES(?,?,?,?,?)').run(id, date, slot, value, nowISO());
  res.status(201).json({ ok: true, id });
});

// --- Groupes : photos de l'addition ------------------------------------------
// Les images sont des fichiers rangés à côté de la base (disque persistant en
// production) ; la table group_photos en garde la fiche. Un groupe est repéré
// par sa clé « photoKey », écrite dans sa fiche à la première photo.
const GROUP_PHOTOS_DIR = process.env.GROUP_PHOTOS_DIR || path.join(path.dirname(DB_PATH), 'group-photos');
const PHOTO_KEY_RE = /^[A-Za-z0-9_-]{6,64}$/;
const PHOTO_MAX = 12; // photos par groupe
// Type réel de l'image, lu dans ses premiers octets (on ne se fie pas à l'en-tête).
function imageKind(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
  if (buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') return { ext: 'png', mime: 'image/png' };
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return { ext: 'webp', mime: 'image/webp' };
  return null;
}
const photoRows = (key) => db.prepare('SELECT id, created_at AS createdAt, downloaded_at AS downloadedAt FROM group_photos WHERE group_key = ? ORDER BY created_at ASC').all(key);
function removePhotoFile(file) {
  try { fs.unlinkSync(path.join(GROUP_PHOTOS_DIR, path.basename(file))); } catch (e) { /* déjà absent */ }
}

// Photos d'un groupe (de la plus ancienne à la plus récente).
app.get('/api/groupes/photos', (req, res) => {
  const key = String(req.query.key || '');
  if (!PHOTO_KEY_RE.test(key)) return res.status(400).json({ error: 'Groupe inconnu' });
  res.json(photoRows(key));
});

// Ajoute une photo : le corps de la requête est l'image elle-même (10 Mo max).
app.post('/api/groupes/photos', express.raw({ type: () => true, limit: '10mb' }), (req, res) => {
  const key = String(req.query.key || '');
  const date = String(req.query.date || '');
  if (!PHOTO_KEY_RE.test(key)) return res.status(400).json({ error: 'Groupe inconnu' });
  const kind = imageKind(req.body);
  if (!kind) return res.status(400).json({ error: "Ce fichier n'est pas une photo (JPEG, PNG ou WebP)" });
  if (photoRows(key).length >= PHOTO_MAX) return res.status(400).json({ error: `Maximum ${PHOTO_MAX} photos par groupe` });
  const id = uid();
  const file = `${id}.${kind.ext}`;
  try {
    fs.mkdirSync(GROUP_PHOTOS_DIR, { recursive: true });
    fs.writeFileSync(path.join(GROUP_PHOTOS_DIR, file), req.body);
  } catch (e) {
    return res.status(500).json({ error: "La photo n'a pas pu être enregistrée" });
  }
  db.prepare('INSERT INTO group_photos (id, group_key, date, file, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, key, /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null, file, kind.mime, req.body.length, nowISO());
  res.status(201).json({ ok: true, id, photos: photoRows(key) });
});

// L'image elle-même.
app.get('/api/groupes/photos/:id/file', (req, res) => {
  const row = db.prepare('SELECT file, mime FROM group_photos WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).end();
  const fp = path.join(GROUP_PHOTOS_DIR, path.basename(row.file));
  if (!fs.existsSync(fp)) return res.status(404).end();
  res.setHeader('Content-Type', row.mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, max-age=86400');
  // ?dl=1 : le navigateur enregistre l'image au lieu de l'afficher.
  if (req.query.dl) res.setHeader('Content-Disposition', `attachment; filename="addition.${path.extname(row.file).slice(1) || 'jpg'}"`);
  fs.createReadStream(fp).pipe(res);
});

// Marque une photo comme téléchargée (la première date est conservée).
app.post('/api/groupes/photos/:id/downloaded', (req, res) => {
  const row = db.prepare('SELECT group_key AS k, downloaded_at AS d FROM group_photos WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Photo introuvable' });
  if (!row.d) db.prepare('UPDATE group_photos SET downloaded_at = ? WHERE id = ?').run(nowISO(), req.params.id);
  res.json({ ok: true, photos: photoRows(row.k) });
});

// Supprime une photo.
app.delete('/api/groupes/photos/:id', (req, res) => {
  const row = db.prepare('SELECT file, group_key AS k FROM group_photos WHERE id = ?').get(req.params.id);
  if (!row) return res.json({ ok: true, deleted: 0 });
  db.prepare('DELETE FROM group_photos WHERE id = ?').run(req.params.id);
  removePhotoFile(row.file);
  res.json({ ok: true, deleted: 1, photos: photoRows(row.k) });
});

// Supprime toutes les photos d'un groupe (quand le groupe lui-même est supprimé).
app.delete('/api/groupes/photos', (req, res) => {
  const key = String(req.query.key || '');
  if (!PHOTO_KEY_RE.test(key)) return res.status(400).json({ error: 'Groupe inconnu' });
  const rows = db.prepare('SELECT file FROM group_photos WHERE group_key = ?').all(key);
  db.prepare('DELETE FROM group_photos WHERE group_key = ?').run(key);
  rows.forEach((r) => removePhotoFile(r.file));
  res.json({ ok: true, deleted: rows.length });
});

// PUT /api/menus/pin — épingler / désépingler une case (affichée au bandeau aperçu).
app.put('/api/menus/pin', (req, res) => {
  const b = req.body || {};
  const date = String(b.date || '').trim();
  const slot = String(b.slot || '').trim();
  const pinned = b.pinned ? 1 : 0;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !slot) return res.status(400).json({ error: 'Paramètres invalides' });
  const existing = db.prepare('SELECT id FROM menu_cells WHERE date = ? AND slot = ?').get(date, slot);
  if (existing) {
    db.prepare('UPDATE menu_cells SET pinned = ?, updated_at = ? WHERE id = ?').run(pinned, nowISO(), existing.id);
  } else {
    db.prepare('INSERT INTO menu_cells(id,date,slot,value,pinned,updated_at) VALUES(?,?,?,?,?,?)').run(uid(), date, slot, '', pinned, nowISO());
  }
  res.json({ ok: true, pinned: !!pinned });
});

// =========================================================================
//  Coûts matière (calculette viandes maturées) : enregistrements datés
// =========================================================================
const posNum = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };

// Liste des calculs enregistrés, du plus récent au plus ancien (400 derniers).
app.get('/api/couts', (req, res) => {
  res.json(db.prepare(`SELECT id, date, created_at AS createdAt, updated_at AS updatedAt, produit, etiquette_kg AS etiquetteKg,
    reel_kg AS reelKg, prix_kg AS prixKg, portion_g AS portionG, decoupeur, prix_vente AS prixVente,
    garniture, flambage, cout_garniture AS coutGarniture, cout_flambage AS coutFlambage
    FROM cost_records ORDER BY created_at DESC LIMIT 400`).all());
});

// Ratio viande : produits au choix. Pour chacun, trois constantes modifiables :
// prix d'achat au kg (€, à renseigner), prix de vente de la portion (€) et poids
// de la portion (g). Valeurs par défaut tant qu'elles n'ont jamais été modifiées.
// « Autres » = nom saisi librement.
const VIANDE_PRODUITS = [
  { key: 'lesage', nom: 'Entrecôte Lesage', vente: 30, portionG: 350 },
  { key: 'chaiseronne', nom: 'Entrecôte Chaiseronne', vente: 32, portionG: 350 },
  { key: 'matu45', nom: 'Matu 45 J', vente: 42, portionG: 350 },
  { key: 'uruguay', nom: 'Entrecôte Uruguay', vente: null, portionG: null },   // constantes à renseigner
  { key: 'fauxfiletusa', nom: 'Faux-filet USA', vente: null, portionG: null }, // constantes à renseigner
  { key: 'wagyuaus', nom: 'Wagyu australien', vente: null, portionG: null },   // constantes à renseigner
  { key: 'kagoshima', nom: 'Kagoshima', vente: null, portionG: null },         // constantes à renseigner
];
function readViandeProduits() {
  const get = db.prepare('SELECT value FROM cost_settings WHERE key = ?');
  return VIANDE_PRODUITS.map((p) => {
    const v = get.get(`viande_${p.key}_vente`);
    const g = get.get(`viande_${p.key}_portion_g`);
    const a = get.get(`viande_${p.key}_achat_kg`);
    return { key: p.key, nom: p.nom, achat: a ? a.value : null, vente: v ? v.value : p.vente, portionG: g ? g.value : p.portionG };
  });
}
// Options à cocher, communes à toutes les viandes : coût par portion (€, à renseigner).
const VIANDE_OPTIONS = { garniture: 'viande_opt_garniture', flambage: 'viande_opt_flambage' };
function readViandeOptions() {
  const get = db.prepare('SELECT value FROM cost_settings WHERE key = ?');
  const out = {};
  for (const [k, key] of Object.entries(VIANDE_OPTIONS)) { const row = get.get(key); out[k] = row ? row.value : null; }
  return out;
}
// Options d'un calcul : case cochée (0/1) + coût retenu (null si non cochée).
const optFields = (b) => [b.garniture ? 1 : 0, b.flambage ? 1 : 0, b.garniture ? posNum(b.coutGarniture) : null, b.flambage ? posNum(b.coutFlambage) : null];
// À déclarer AVANT les routes « /api/couts/:id ».
app.get('/api/couts/produits', (req, res) => { res.json({ produits: readViandeProduits(), options: readViandeOptions() }); });
app.put('/api/couts/produits', (req, res) => {
  const b = (req.body && req.body.produits) || {};
  const opts = (req.body && req.body.options) || {};
  const up = db.prepare(`INSERT INTO cost_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
  const now = nowISO();
  db.transaction(() => {
    for (const p of VIANDE_PRODUITS) {
      const v = b[p.key];
      if (!v || typeof v !== 'object') continue;
      if (v.achat !== undefined) up.run(`viande_${p.key}_achat_kg`, posNum(v.achat), now);
      if (v.vente !== undefined) up.run(`viande_${p.key}_vente`, posNum(v.vente), now); // vide = non renseigné
      if (v.portionG !== undefined) up.run(`viande_${p.key}_portion_g`, posNum(v.portionG), now);
    }
    for (const [k, key] of Object.entries(VIANDE_OPTIONS)) {
      if (opts[k] !== undefined) up.run(key, posNum(opts[k]), now);
    }
  })();
  res.json({ ok: true, produits: readViandeProduits(), options: readViandeOptions() });
});

// Modifier / compléter un calcul : la date de création (classement) est conservée,
// la date de modification est posée.
app.put('/api/couts/:id', (req, res) => {
  const b = req.body || {};
  const etiq = posNum(b.etiquetteKg);
  const reel = Number(b.reelKg);
  if (!etiq || !(Number.isFinite(reel) && reel >= 0)) return res.status(400).json({ error: 'Poids étiquette et poids réel requis' });
  if (!String(b.produit || '').trim()) return res.status(400).json({ error: 'Le produit est obligatoire' });
  const info = db.prepare(`UPDATE cost_records SET produit = ?, etiquette_kg = ?, reel_kg = ?, prix_kg = ?, portion_g = ?, decoupeur = ?, prix_vente = ?,
    garniture = ?, flambage = ?, cout_garniture = ?, cout_flambage = ?, updated_at = ?
    WHERE id = ?`).run(String(b.produit || '').trim().slice(0, 120) || null, etiq, reel, posNum(b.prixKg), posNum(b.portionG),
    String(b.decoupeur || '').trim().slice(0, 60) || null, posNum(b.prixVente), ...optFields(b), nowISO(), req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Enregistrement introuvable' });
  res.json({ ok: true });
});

// Enregistre un calcul à la date du jour (heure de Paris).
app.post('/api/couts', (req, res) => {
  const b = req.body || {};
  const etiq = posNum(b.etiquetteKg);
  const reel = Number(b.reelKg);
  if (!etiq || !(Number.isFinite(reel) && reel >= 0)) return res.status(400).json({ error: 'Poids étiquette et poids réel requis' });
  if (!String(b.produit || '').trim()) return res.status(400).json({ error: 'Le produit est obligatoire' });
  const id = uid();
  db.prepare(`INSERT INTO cost_records (id, date, created_at, produit, etiquette_kg, reel_kg, prix_kg, portion_g, decoupeur, prix_vente,
    garniture, flambage, cout_garniture, cout_flambage)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, todayParis(), nowISO(),
    String(b.produit || '').trim().slice(0, 120) || null, etiq, reel, posNum(b.prixKg), posNum(b.portionG),
    String(b.decoupeur || '').trim().slice(0, 60) || null, posNum(b.prixVente), ...optFields(b));
  res.status(201).json({ ok: true, id });
});

app.delete('/api/couts/:id', (req, res) => {
  const info = db.prepare('DELETE FROM cost_records WHERE id = ?').run(req.params.id);
  res.json({ ok: true, deleted: info.changes });
});

// --- Ratio ribs : calculs enregistrés + prix de référence --------------------
// Constantes du ratio ribs : prix au kg (rub, sauce, valorisation des parures) et
// quantités fixes par calcul (rub, sauce). Quantités par défaut tant qu'elles
// n'ont jamais été modifiées : 0,35 kg de rub et 0,9 kg de sauce.
const RIBS_PRICE_KEYS = {
  rub: 'ribs_prix_rub_kg', sauce: 'ribs_prix_sauce_kg', parures: 'ribs_prix_parures_kg',
  rubKg: 'ribs_qte_rub_kg', sauceKg: 'ribs_qte_sauce_kg',
  achat: 'ribs_prix_achat_kg', // prix d'achat de la viande au kg (étiquette)
};
const RIBS_DEFAULTS = { rubKg: 0.35, sauceKg: 0.9 };
const nonNeg = (v) => { const n = Number(v); return (v !== null && v !== '' && v !== undefined && Number.isFinite(n) && n >= 0) ? n : null; };
function readRibsPrices() {
  const out = { achat: null, rub: null, sauce: null, parures: null, rubKg: RIBS_DEFAULTS.rubKg, sauceKg: RIBS_DEFAULTS.sauceKg, updatedAt: null };
  const get = db.prepare('SELECT value, updated_at AS u FROM cost_settings WHERE key = ?');
  for (const [k, key] of Object.entries(RIBS_PRICE_KEYS)) {
    const row = get.get(key);
    if (row) { out[k] = row.value; if (!out.updatedAt || row.u > out.updatedAt) out.updatedAt = row.u; }
  }
  return out;
}

// Constantes : prix en €/kg (rub, sauce, parures) et quantités en kg (rub, sauce).
// À déclarer AVANT les routes « /api/ribs/:id ».
app.get('/api/ribs/prix', (req, res) => { res.json(readRibsPrices()); });
app.put('/api/ribs/prix', (req, res) => {
  const b = req.body || {};
  const up = db.prepare(`INSERT INTO cost_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
  const now = nowISO();
  db.transaction(() => {
    for (const [k, key] of Object.entries(RIBS_PRICE_KEYS)) {
      if (b[k] === undefined) continue;
      up.run(key, nonNeg(b[k]), now); // vide = non renseigné (quantité : aucune)
    }
  })();
  res.json({ ok: true, prix: readRibsPrices() });
});

const RIBS_COLS = `id, date, created_at AS createdAt, updated_at AS updatedAt, produit, etiquette_kg AS etiquetteKg,
  pare_kg AS pareKg, parures_kg AS paruresKg, rub_kg AS rubKg, sauce_kg AS sauceKg, portions,
  prix_kg AS prixKg, prix_rub_kg AS prixRubKg, prix_sauce_kg AS prixSauceKg, prix_parures_kg AS prixParuresKg`;
// Champs d'un calcul ribs à partir du corps de la requête (null si invalide).
function ribsFields(b) {
  const etiq = posNum(b.etiquetteKg);
  const pare = Number(b.pareKg);
  if (!etiq || !(Number.isFinite(pare) && pare >= 0) || b.pareKg === null || b.pareKg === '') return null;
  return {
    produit: String(b.produit || '').trim().slice(0, 120) || null,
    etiq, pare,
    parures: posNum(b.paruresKg), rub: posNum(b.rubKg), sauce: posNum(b.sauceKg), portions: posNum(b.portions),
    prix: posNum(b.prixKg), prixRub: posNum(b.prixRubKg), prixSauce: posNum(b.prixSauceKg), prixParures: posNum(b.prixParuresKg),
  };
}

// Liste des calculs ribs, du plus récent au plus ancien (400 derniers).
app.get('/api/ribs', (req, res) => {
  res.json(db.prepare(`SELECT ${RIBS_COLS} FROM ribs_records ORDER BY created_at DESC LIMIT 400`).all());
});

// Enregistre un calcul à la date du jour (heure de Paris), avec les prix utilisés.
app.post('/api/ribs', (req, res) => {
  const f = ribsFields(req.body || {});
  if (!f) return res.status(400).json({ error: 'Poids étiquette et poids après parage requis' });
  const id = uid();
  db.prepare(`INSERT INTO ribs_records (id, date, created_at, produit, etiquette_kg, pare_kg, parures_kg, rub_kg, sauce_kg,
    portions, prix_kg, prix_rub_kg, prix_sauce_kg, prix_parures_kg) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, todayParis(), nowISO(), f.produit, f.etiq, f.pare, f.parures, f.rub, f.sauce, f.portions,
      f.prix, f.prixRub, f.prixSauce, f.prixParures);
  res.status(201).json({ ok: true, id });
});

// Modifier / compléter un calcul : la date de création est conservée.
app.put('/api/ribs/:id', (req, res) => {
  const f = ribsFields(req.body || {});
  if (!f) return res.status(400).json({ error: 'Poids étiquette et poids après parage requis' });
  const info = db.prepare(`UPDATE ribs_records SET produit = ?, etiquette_kg = ?, pare_kg = ?, parures_kg = ?, rub_kg = ?,
    sauce_kg = ?, portions = ?, prix_kg = ?, prix_rub_kg = ?, prix_sauce_kg = ?, prix_parures_kg = ?, updated_at = ? WHERE id = ?`)
    .run(f.produit, f.etiq, f.pare, f.parures, f.rub, f.sauce, f.portions, f.prix, f.prixRub, f.prixSauce, f.prixParures,
      nowISO(), req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Enregistrement introuvable' });
  res.json({ ok: true });
});

app.delete('/api/ribs/:id', (req, res) => {
  const info = db.prepare('DELETE FROM ribs_records WHERE id = ?').run(req.params.id);
  res.json({ ok: true, deleted: info.changes });
});

// --- Pertes : produits jetés ------------------------------------------------
const WASTE_UNITS = ['kg', 'g', 'L', 'pièce(s)', 'portion(s)'];

app.get('/api/pertes', (req, res) => {
  res.json(db.prepare(`SELECT id, date, created_at AS createdAt, produit, quantite, unite, constate_par AS constatePar
    FROM waste_records ORDER BY created_at DESC LIMIT 500`).all());
});

// Enregistre une perte à la date du jour (heure de Paris).
app.post('/api/pertes', (req, res) => {
  const b = req.body || {};
  const produit = String(b.produit || '').trim().slice(0, 120);
  const quantite = posNum(b.quantite);
  const unite = WASTE_UNITS.includes(b.unite) ? b.unite : null;
  const par = String(b.constatePar || '').trim().slice(0, 60);
  if (!produit || !quantite || !unite || !par) return res.status(400).json({ error: 'Produit, quantité et personne requis' });
  const id = uid();
  db.prepare(`INSERT INTO waste_records (id, date, created_at, produit, quantite, unite, constate_par)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, todayParis(), nowISO(), produit, quantite, unite, par);
  res.status(201).json({ ok: true, id });
});

app.delete('/api/pertes/:id', (req, res) => {
  const info = db.prepare('DELETE FROM waste_records WHERE id = ?').run(req.params.id);
  res.json({ ok: true, deleted: info.changes });
});

// =========================================================================
//  Sauvegarde automatique
// =========================================================================

// Copie horodatée de la base check-lists, au chargement du module PUIS toutes les
// heures (les saisies entre deux redémarrages ont toujours un point de
// restauration). Dossier SÉPARÉ de celui du pointage et de la cuisine (sinon les
// applis élagueraient mutuellement leurs sauvegardes). En production : sous-dossier
// « checklist » du disque persistant du pointage (dérivé de BACKUP_DIR).
const BACKUP_DIR = process.env.CHECKLIST_BACKUP_DIR
  || (process.env.BACKUP_DIR
    ? path.join(process.env.BACKUP_DIR, 'checklist')
    : path.join(__dirname, 'backups'));
// Conservation : la base check-lists grossit avec l'historique (plusieurs Mo) ;
// garder 60 copies horaires a REMPLI le disque en ligne le 10/11/2026 (« database
// or disk is full » → plus aucune session créée). Désormais : les 12 dernières
// copies (12 dernières heures) + la plus récente de chacun des 7 derniers jours.
const BACKUP_KEEP_RECENT = 12;
const BACKUP_KEEP_DAYS = 7;
const BACKUP_EVERY_MS = 60 * 60 * 1000; // 1 h

function pruneBackups() {
  try {
    const files = fs.readdirSync(BACKUP_DIR).filter((f) => /^data-.*\.db$/.test(f)).sort();
    const keep = new Set(files.slice(-BACKUP_KEEP_RECENT));
    const lastOfDay = new Map(); // « AAAA-MM-JJ » → dernier fichier du jour
    for (const f of files) lastOfDay.set(f.slice(5, 15), f);
    [...lastOfDay.keys()].sort().slice(-BACKUP_KEEP_DAYS).forEach((day) => keep.add(lastOfDay.get(day)));
    let removed = 0;
    for (const f of files) if (!keep.has(f)) { fs.unlinkSync(path.join(BACKUP_DIR, f)); removed++; }
    if (removed) console.log(`  Sauvegardes check-lists élaguées : ${removed} supprimée(s), ${keep.size} conservée(s)`);
  } catch (e) {
    console.warn('  Élagage des sauvegardes check-lists impossible :', e.message);
  }
}

function backupNow() {
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    pruneBackups(); // AVANT la copie : libère la place même si le disque est plein
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    const dest = path.join(BACKUP_DIR, `data-${stamp}.db`);
    if (fs.existsSync(dest)) return;
    db.backup(dest)
      .then(() => {
        console.log(`  Sauvegarde check-lists créée : ${path.basename(BACKUP_DIR)}/data-${stamp}.db`);
        pruneBackups();
      })
      .catch((e) => {
        console.warn('  Sauvegarde check-lists impossible :', e.message);
        // Copie incomplète (disque plein…) : on ne la garde pas.
        try { fs.unlinkSync(dest); } catch (_) { /* déjà absente */ }
      });
  } catch (e) {
    console.warn('  Sauvegarde check-lists impossible :', e.message);
  }
}

// Lancées au chargement du module (appli seule OU montée dans le pointage).
backupNow();
setInterval(backupNow, BACKUP_EVERY_MS);

// L'appli est montée sous /checklist dans le serveur du pointage. Lancée seule
// (`node checklist/server.js`), elle écoute sur son port.
module.exports = app;
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`\n  Check-lists — serveur démarré sur http://localhost:${PORT}/\n`);
  });
}
