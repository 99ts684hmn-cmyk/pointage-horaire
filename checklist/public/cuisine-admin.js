'use strict';

function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
const MODE_LABEL = { AUTO_DAILY: 'Reset quotidien', CARRY_OVER: 'Report des non-faites', MANUAL: 'Manuel', WEEKLY_CARRY_OVER: 'Hebdomadaire', WEEKLY_MONDAY: 'Hebdo (lundi 8h)' };

const content = document.getElementById('content');
const CATEGORY = window.CL_CATEGORY || 'cuisine'; // catégorie gérée (défaut cuisine)
let templates = [];
let expanded = null;
let editingTask = null;

async function fetchData() {
  const t = await fetch('api/templates').then((r) => r.json());
  templates = (Array.isArray(t) ? t : []).filter((tm) => (tm.category || 'general') === CATEGORY);
  render();
}

async function addTask(templateId, input) {
  const title = input.value.trim();
  if (!title) return;
  await fetch(`api/templates/${encodeURIComponent(templateId)}/tasks`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }),
  });
  await fetchData();
}
async function saveOrder(templateId, order) {
  const tm = templates.find((t) => t.id === templateId);
  if (tm) tm.tasks.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  await fetch(`api/templates/${encodeURIComponent(templateId)}/tasks/order`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ order }),
  });
}
async function deleteTask(taskId) {
  if (!confirm('Supprimer cette tâche ?')) return;
  await fetch(`api/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' });
  await fetchData();
}
async function saveTaskEdit(taskId, input) {
  const title = input.value.trim();
  if (!title) return;
  for (const tm of templates) { const t = tm.tasks.find((x) => x.id === taskId); if (t) t.title = title; }
  editingTask = null;
  await fetch(`api/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }),
  });
  render();
}

const RESET_OPTS = [
  ['AUTO_DAILY', 'Reset quotidien'],
  ['CARRY_OVER', 'Report des non-faites'],
  ['MANUAL', 'Manuel'],
  ['WEEKLY_CARRY_OVER', 'Hebdo — tâches du jour + report'],
  ['WEEKLY_MONDAY', 'Hebdo (lundi 8h)'],
];
const DAYS_SHORT = ['L', 'M', 'M', 'J', 'V', 'S', 'D'];

const ALL_DAYS = '1,2,3,4,5,6,7';
const WEEKS_LBL = ['1er', '2e', '3e', '4e'];
const FREQ_OPTS = [['daily', 'Quotidienne'], ['weekly', 'Hebdomadaire'], ['bi', 'Bi-mensuelle'], ['monthly', 'Mensuelle']];
const splitNums = (s) => (s || '').split(',').map((n) => parseInt(n, 10)).filter(Boolean);

// Fréquence déduite de `days` (jours de semaine) et `weeks` (occurrences dans
// le mois) : quotidienne = 7 jours ; bi-mensuelle = 2 occurrences ; mensuelle = 1.
function taskFreq(task) {
  const w = splitNums(task.weeks);
  if (w.length >= 2) return 'bi';
  if (w.length === 1) return 'monthly';
  return splitNums(task.days).length === 7 ? 'daily' : 'weekly';
}

// Ligne de programmation d'une tâche : fréquence, puis jours (sauf quotidienne),
// puis occurrences dans le mois (bi-mensuelle / mensuelle).
function dayPillsHTML(task) {
  const freq = taskFreq(task);
  const sel = `<select class="freqsel" data-ftask="${esc(task.id)}">${FREQ_OPTS.map(([v, l]) => `<option value="${v}"${v === freq ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
  let pills = '';
  if (freq !== 'daily') {
    const set = new Set(splitNums(task.days));
    pills += `<span class="daylbl">Jours :</span>` + DAYS_SHORT.map((lbl, i) => {
      const day = i + 1;
      return `<button class="daypill${set.has(day) ? ' on' : ''}" data-dtask="${esc(task.id)}" data-day="${day}">${lbl}</button>`;
    }).join('');
  }
  if (freq === 'bi' || freq === 'monthly') {
    const set = new Set(splitNums(task.weeks));
    pills += `<span class="daylbl" style="margin-left:6px">du mois :</span>` + WEEKS_LBL.map((lbl, i) => {
      const w = i + 1;
      return `<button class="daypill wkpill${set.has(w) ? ' on' : ''}" data-wtask="${esc(task.id)}" data-week="${w}">${lbl}</button>`;
    }).join('');
  }
  return `<div class="dayrow">${sel}${pills}</div>`;
}

function findTask(taskId) {
  for (const tm of templates) { const t = tm.tasks.find((x) => x.id === taskId); if (t) return t; }
  return null;
}
async function patchTask(taskId, body) {
  await fetch(`api/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

// Changement de fréquence : on pose des valeurs de départ cohérentes, que
// l'utilisateur affine ensuite avec les pastilles.
async function setFreq(taskId, freq) {
  const task = findTask(taskId);
  if (!task) return;
  const w = splitNums(task.weeks);
  const body = {};
  if (freq === 'daily') { body.days = ALL_DAYS; body.weeks = ''; }
  else if (freq === 'weekly') { body.weeks = ''; if (splitNums(task.days).length === 7) body.days = '1'; }
  else if (freq === 'bi') { body.weeks = w.length === 2 ? w.join(',') : '1,3'; if (splitNums(task.days).length !== 1) body.days = '1'; }
  else if (freq === 'monthly') { body.weeks = w.length ? String(w[0]) : '1'; if (splitNums(task.days).length !== 1) body.days = '1'; }
  if (body.days !== undefined) task.days = body.days || null;
  if (body.weeks !== undefined) task.weeks = body.weeks || null;
  render();
  await patchTask(taskId, body);
}

async function toggleWeek(taskId, week) {
  const task = findTask(taskId);
  if (!task) return;
  const set = new Set(splitNums(task.weeks));
  if (set.has(week)) set.delete(week); else set.add(week);
  if (!set.size) return; // au moins une occurrence (sinon la tâche ne tomberait jamais)
  const weeks = [...set].sort((a, b) => a - b).join(',');
  task.weeks = weeks;
  render();
  await patchTask(taskId, { weeks });
}

async function toggleDay(taskId, day) {
  let task = null;
  for (const tm of templates) { const t = tm.tasks.find((x) => x.id === taskId); if (t) { task = t; break; } }
  if (!task) return;
  const set = new Set((task.days || '').split(',').map((n) => parseInt(n, 10)).filter(Boolean));
  if (set.has(day)) set.delete(day); else set.add(day);
  const days = [...set].sort((a, b) => a - b).join(',');
  task.days = days; // maj locale pour rendu immédiat
  render();
  await fetch(`api/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ days }),
  });
}

// Blocs proposés : les trois blocs de base (toujours disponibles, même vides)
// puis ceux déjà utilisés par une check-list.
const BASE_GROUPS = ['Ouverture', 'Ménage', 'Fermeture'];
function groupNames() {
  return [...new Set([...BASE_GROUPS, ...templates.map((t) => t.group).filter(Boolean)])];
}
// Options du sélecteur de bloc : hors bloc, blocs existants, nouveau bloc.
function groupOptionsHTML(current) {
  const opts = [['', '— Hors bloc —'], ...groupNames().map((g) => [g, g]), ['__new__', '➕ Nouveau bloc…']];
  return opts.map(([v, l]) => `<option value="${esc(v)}"${v === (current || '') ? ' selected' : ''}>${esc(l)}</option>`).join('');
}
// Valeur choisie dans un sélecteur de bloc ; « Nouveau bloc… » demande le nom.
function pickGroup(sel) {
  if (sel.value !== '__new__') return sel.value;
  const g = (prompt('Nom du nouveau bloc (ex. Ménage) :') || '').trim();
  if (!g) { sel.value = ''; return null; }
  return g;
}
async function setTemplateGroup(id, sel) {
  const group = pickGroup(sel);
  if (group === null) return;
  const tm = templates.find((t) => t.id === id);
  if (tm) tm.group = group || null; // maj locale (rendu immédiat)
  render();
  await fetch(`api/templates/${encodeURIComponent(id)}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ group }),
  });
}

async function createTemplate() {
  const name = document.getElementById('new-cl-name').value.trim();
  if (!name) return;
  const icon = document.getElementById('new-cl-icon').value.trim() || '📋';
  const resetMode = document.getElementById('new-cl-reset').value;
  const group = pickGroup(document.getElementById('new-cl-grp'));
  if (group === null) return;
  const r = await fetch('api/templates', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, icon, resetMode, category: CATEGORY, group }),
  });
  const created = await r.json();
  await fetchData();
  if (created && created.id) { expanded = created.id; render(); }
}
async function deleteTemplate(id, name) {
  if (!confirm(`Supprimer la check-list « ${name} » ?\nL'historique reste conservé, elle disparaît simplement de l'app.`)) return;
  await fetch(`api/templates/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (expanded === id) expanded = null;
  await fetchData();
}
async function moveTemplate(id, name, category, label) {
  if (!confirm(`Déplacer « ${name} » vers ${label} ?\n\nElle sera alors dans les check-lists, le rapport et le choix du personnel de cette équipe.`)) return;
  const r = await fetch(`api/templates/${encodeURIComponent(id)}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ category, group: '' }),
  });
  if (!r.ok) { alert('Déplacement impossible.'); return; }
  await fetchData();
}
async function renameTemplate(id, current) {
  const name = (prompt('Nouveau nom de la check-list :', current) || '').trim();
  if (!name || name === current) return;
  await fetch(`api/templates/${encodeURIComponent(id)}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
  });
  await fetchData();
}

function createFormHTML() {
  return `<div class="card" style="padding:16px">
    <div class="nm" style="margin-bottom:10px">➕ Nouvelle check-list ${CATEGORY === 'resp_cuisine' ? 'responsables' : 'cuisine'}</div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
      <input type="text" id="new-cl-icon" placeholder="🔥" maxlength="2" style="width:56px;text-align:center;border:1.5px solid var(--border);border-radius:9px;padding:10px;font-size:1rem;font-family:inherit">
      <input type="text" id="new-cl-name" placeholder="Nom de la check-list…" style="flex:1;min-width:160px;border:1.5px solid var(--border);border-radius:9px;padding:10px 14px;font-size:.9rem;color:var(--dark);font-family:inherit">
      <select id="new-cl-reset" style="border:1.5px solid var(--border);border-radius:9px;padding:10px;font-size:.85rem;font-family:inherit;color:var(--dark)">
        ${RESET_OPTS.map((o) => `<option value="${o[0]}">${o[1]}</option>`).join('')}
      </select>
      <select id="new-cl-grp" title="Bloc d'affichage" style="border:1.5px solid var(--border);border-radius:9px;padding:10px;font-size:.85rem;font-family:inherit;color:var(--dark)">
        ${groupOptionsHTML('')}
      </select>
      <button class="btn btn-red" id="new-cl-create">Créer</button>
    </div>
  </div>`;
}

function render() {
  const accsHtml = templates.map((tm) => {
    const open = expanded === tm.id;
    const body = open ? `<div class="acc-body">
      <div class="tlist" data-tmpl="${esc(tm.id)}">
        ${tm.tasks.map((task) => `<div class="titem" data-id="${esc(task.id)}">` + (editingTask === task.id
    ? `<div class="trow editing"><input type="text" class="edit-input" data-edit-id="${esc(task.id)}" value="${esc(task.title)}"><button class="btn btn-red" data-save-task="${esc(task.id)}">OK</button><button class="del" data-cancel-edit="1">Annuler</button></div>`
    : `<div class="trow"><span class="drag" title="Glisser pour réordonner">⠿</span><span class="t" data-edit-task="${esc(task.id)}">${esc(task.title)}</span><button class="edit" data-edit-task="${esc(task.id)}">Modifier</button><button class="del" data-del-task="${esc(task.id)}">Supprimer</button></div>`)
    + (tm.resetMode === 'WEEKLY_CARRY_OVER' ? dayPillsHTML(task) : '') + '</div>').join('')}
      </div>
      <div class="addrow"><input type="text" placeholder="Nouvelle tâche…" data-add-input="${esc(tm.id)}"><button class="btn btn-red" data-add-task="${esc(tm.id)}">+ Ajouter</button></div>
      <div style="margin-top:12px;display:flex;align-items:center;gap:8px;font-size:.85rem;color:var(--muted)">
        <span style="font-weight:700">Bloc :</span>
        <select data-grp-tmpl="${esc(tm.id)}" style="border:1.5px solid var(--border);border-radius:9px;padding:8px 10px;font-size:.85rem;font-family:inherit;color:var(--dark)">${groupOptionsHTML(tm.group)}</select>
      </div>
      <div style="margin-top:12px;display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap">
        <button style="background:none;border:0;color:var(--muted);font-weight:700;font-size:.82rem;cursor:pointer;font-family:inherit" data-rename-tmpl="${esc(tm.id)}" data-name="${esc(tm.name)}">✏️ Renommer</button>${CATEGORY === 'cuisine' ? `<button style="background:none;border:0;color:var(--muted);font-weight:700;font-size:.82rem;cursor:pointer;font-family:inherit" data-move-tmpl="${esc(tm.id)}" data-name="${esc(tm.name)}">🛎️ Déplacer vers la Salle</button>` : ''}
        <button class="del" data-del-tmpl="${esc(tm.id)}" data-del-name="${esc(tm.name)}">🗑 Supprimer cette check-list</button>
      </div>
    </div>` : '';
    return `<div class="card acc" data-id="${esc(tm.id)}">
      <button class="acc-head" data-toggle="${esc(tm.id)}">
        <span class="drag cl-drag" title="Glisser pour réordonner ou changer de bloc">⠿</span>
        <div class="l"><span class="ic">${esc(tm.icon)}</span>
          <div><div class="nm">${esc(tm.name)}</div><div class="mode">${tm.tasks.length} tâches • ${MODE_LABEL[tm.resetMode] || ''}</div></div>
        </div>
        <span class="caret">${open ? '▲' : '▼'}</span>
      </button>${body}
    </div>`;
  });

  // Sections par bloc, dans l'ordre d'apparition des check-lists ; les blocs de
  // base encore vides sont ajoutés à la fin (on peut y glisser une check-list).
  // Glisser une check-list vers un autre bloc change son bloc ; glisser un bloc
  // par sa poignée déplace toutes ses check-lists d'un coup.
  const sections = new Map();
  templates.forEach((tm, i) => {
    const k = tm.group || '';
    if (!sections.has(k)) sections.set(k, []);
    sections.get(k).push(accsHtml[i]);
  });
  for (const g of BASE_GROUPS) if (!sections.has(g)) sections.set(g, []);
  const sectionsHtml = [...sections.entries()].map(([k, cards]) => `<section class="grp-sec" data-grp="${esc(k)}">
      <h3 class="block-title"><span class="drag grp-drag" title="Glisser pour déplacer le bloc entier">⠿</span><span>${k ? esc(k) : 'Hors bloc'}</span><span class="bcount">${cards.length ? cards.length + ' check-list' + (cards.length > 1 ? 's' : '') : 'vide — glissez une check-list ici'}</span></h3>
      <div class="grp-list" data-grp="${esc(k)}" style="min-height:14px">${cards.join('')}</div>
    </section>`).join('');

  content.innerHTML = (templates.length
    ? `<div id="cl-list">${sectionsHtml}</div>`
    : '<div class="empty" style="margin-bottom:16px">Aucune check-list cuisine pour l\'instant.</div>')
    + createFormHTML();

  document.getElementById('new-cl-create').addEventListener('click', createTemplate);
  document.getElementById('new-cl-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') createTemplate(); });
  content.querySelectorAll('[data-del-tmpl]').forEach((b) => b.addEventListener('click', () => deleteTemplate(b.dataset.delTmpl, b.dataset.delName)));
  content.querySelectorAll('[data-rename-tmpl]').forEach((b) => b.addEventListener('click', () => renameTemplate(b.dataset.renameTmpl, b.dataset.name)));
    content.querySelectorAll('[data-move-tmpl]').forEach((b) => b.addEventListener('click', () => moveTemplate(b.dataset.moveTmpl, b.dataset.name, 'general', 'la Salle')));
  content.querySelectorAll('[data-dtask]').forEach((b) => b.addEventListener('click', () => toggleDay(b.dataset.dtask, parseInt(b.dataset.day, 10))));
  content.querySelectorAll('[data-wtask]').forEach((b) => b.addEventListener('click', () => toggleWeek(b.dataset.wtask, parseInt(b.dataset.week, 10))));
  content.querySelectorAll('[data-ftask]').forEach((sel) => sel.addEventListener('change', () => setFreq(sel.dataset.ftask, sel.value)));
  content.querySelectorAll('[data-grp-tmpl]').forEach((sel) => sel.addEventListener('change', () => setTemplateGroup(sel.dataset.grpTmpl, sel)));

  content.querySelectorAll('[data-toggle]').forEach((b) => b.addEventListener('click', () => {
    expanded = expanded === b.dataset.toggle ? null : b.dataset.toggle; render();
  }));
  content.querySelectorAll('[data-del-task]').forEach((b) => b.addEventListener('click', () => deleteTask(b.dataset.delTask)));
  content.querySelectorAll('[data-edit-task]').forEach((b) => b.addEventListener('click', () => { editingTask = b.dataset.editTask; render(); }));
  content.querySelectorAll('[data-save-task]').forEach((b) => b.addEventListener('click', () => {
    const inp = content.querySelector(`[data-edit-id="${CSS.escape(b.dataset.saveTask)}"]`);
    saveTaskEdit(b.dataset.saveTask, inp);
  }));
  content.querySelectorAll('[data-cancel-edit]').forEach((b) => b.addEventListener('click', () => { editingTask = null; render(); }));
  content.querySelectorAll('.edit-input').forEach((inp) => {
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') saveTaskEdit(inp.dataset.editId, inp);
      else if (e.key === 'Escape') { editingTask = null; render(); }
    });
    inp.focus(); inp.select();
  });
  content.querySelectorAll('[data-add-task]').forEach((b) => b.addEventListener('click', () => {
    const inp = content.querySelector(`[data-add-input="${CSS.escape(b.dataset.addTask)}"]`);
    addTask(b.dataset.addTask, inp);
  }));
  content.querySelectorAll('[data-add-input]').forEach((inp) => inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') addTask(inp.dataset.addInput, inp);
  }));
  content.querySelectorAll('.tlist').forEach((list) => {
    if (!window.Sortable) return;
    window.Sortable.create(list, {
      handle: '.drag', draggable: '.titem', animation: 150,
      onEnd: () => saveOrder(list.dataset.tmpl, [...list.querySelectorAll('.titem')].map((r) => r.dataset.id)),
    });
  });
  const clList = document.getElementById('cl-list');
  if (clList && window.Sortable) {
    const domOrder = () => [...clList.querySelectorAll('.acc')].map((a) => a.dataset.id);
    // Check-lists : réordonner dans un bloc, ou glisser vers un autre bloc.
    clList.querySelectorAll('.grp-list').forEach((list) => {
      window.Sortable.create(list, {
        group: 'cl', handle: '.cl-drag', draggable: '.acc', animation: 150,
        onEnd: async (ev) => {
          const id = ev.item.dataset.id;
          const newGrp = ev.to.dataset.grp || '';
          const tm = templates.find((t) => t.id === id);
          if (tm && (tm.group || '') !== newGrp) {
            tm.group = newGrp || null;
            await fetch(`api/templates/${encodeURIComponent(id)}`, {
              method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ group: newGrp }),
            });
          }
          await saveTemplateOrder(domOrder());
        },
      });
    });
    // Blocs entiers : glisser par la poignée du titre.
    window.Sortable.create(clList, {
      handle: '.grp-drag', draggable: '.grp-sec', animation: 150,
      onEnd: () => saveTemplateOrder(domOrder()),
    });
  }
}
async function saveTemplateOrder(order) {
  await fetch('api/templates/order', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ order }),
  });
  await fetchData();
}

fetchData();
