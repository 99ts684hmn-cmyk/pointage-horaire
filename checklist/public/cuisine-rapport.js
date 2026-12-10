'use strict';
// Rapport managers : contrôle et prise de notes, un rapport par jour de service
// (bascule à 2h comme les check-lists). Les rubriques viennent du modèle PPP
// « rapport » (éditable dans l'admin PPP). Enregistrement automatique.

function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function frJour(iso) {
  const d = new Date(iso + 'T12:00:00');
  const s = d.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  return s.charAt(0).toUpperCase() + s.slice(1);
}
const TROU = /\.{2,}|…/;
const content = document.getElementById('content');
const histo = document.getElementById('historique');
let rubriques = [];
let jour = '';
let timer = null;

async function load() {
  let tpl = null; let data = null;
  try {
    const [t, d] = await Promise.all([fetch('api/ppp').then((r) => r.json()), fetch('api/rapport-managers').then((r) => r.json())]);
    tpl = Array.isArray(t) ? t.find((x) => x.key === 'rapport') : null; data = d;
  } catch (e) { /* message ci-dessous */ }
  if (!tpl || !data) { content.innerHTML = '<div class="empty">Impossible de charger le rapport.</div>'; return; }
  jour = data.date;
  // « Épicerie (DLC/FIFO/Nettoyage) : ... » → rubrique « Épicerie (DLC/FIFO/Nettoyage) ».
  rubriques = String(tpl.body || '').split('\n').map((l) => l.split(TROU)[0].replace(/\s*:?\s*$/, '').trim()).filter(Boolean);
  const saisies = {};
  const r = data.rapport;
  if (r) r.items.forEach((it) => { saisies[it.label] = it.value; });
  // Une rubrique enlevée du modèle mais déjà remplie aujourd'hui reste affichée.
  if (r) r.items.forEach((it) => { if (it.value && !rubriques.includes(it.label)) rubriques.push(it.label); });
  render(saisies, r ? r.auteur : '', r ? r.updated_at : null);
  renderHisto(data.historique || []);
}

function render(saisies, auteur, maj) {
  content.innerHTML = `
    <div class="tx-card" style="margin-top:18px">
      <div style="padding:12px 0 4px; font-weight:900; color:var(--gold-dark)">${esc(frJour(jour))}</div>
      ${rubriques.map((lbl, i) => `
        <div class="tx-note">
          <label for="r${i}">${esc(lbl)}</label>
          <textarea id="r${i}" data-label="${esc(lbl)}" rows="2" placeholder="RAS, ou notez ce qui ne va pas…">${esc(saisies[lbl] || '')}</textarea>
        </div>`).join('')}
    </div>
    <div class="tx-auteur">
      <label for="r-auteur">Rempli par</label>
      <input type="text" id="r-auteur" value="${esc(auteur || '')}" placeholder="Prénom" autocomplete="off">
    </div>
    <div class="tx-status" id="r-status">${maj ? 'Enregistré à ' + heure(maj) : ''}</div>
    <div class="tx-actions">
      <button class="btn btn-red" id="r-copy">Copier le rapport</button>
    </div>
    <div class="ppp-result" id="r-res" hidden>
      <textarea id="r-out" readonly></textarea>
      <div class="ppp-ok" id="r-ok" hidden>✓ Copié — il ne reste qu'à coller et envoyer.</div>
    </div>`;
  content.querySelectorAll('textarea[data-label], #r-auteur').forEach((el) => {
    el.addEventListener('input', () => { grow(el); planifier(); });
    grow(el);
  });
  content.querySelector('#r-copy').addEventListener('click', copier);
}

function grow(el) { if (el.tagName === 'TEXTAREA') { el.style.height = 'auto'; el.style.height = Math.max(64, el.scrollHeight + 2) + 'px'; } }
function heure(iso) { return new Date(iso).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }); }

function collecter() {
  return {
    items: [...content.querySelectorAll('textarea[data-label]')].map((t) => ({ label: t.dataset.label, value: t.value.trim() })),
    auteur: content.querySelector('#r-auteur').value.trim(),
  };
}

function planifier() {
  const st = content.querySelector('#r-status');
  st.className = 'tx-status'; st.textContent = 'Enregistrement…';
  clearTimeout(timer);
  timer = setTimeout(enregistrer, 700);
}

async function enregistrer() {
  clearTimeout(timer); timer = null;
  const st = content.querySelector('#r-status');
  try {
    const r = await fetch('api/rapport-managers', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(collecter()) });
    if (!r.ok) throw new Error();
    const d = await r.json();
    if (d.date && d.date !== jour) { load(); return; } // le jour de service a changé
    st.className = 'tx-status ok'; st.textContent = '✓ Enregistré à ' + heure(new Date().toISOString());
  } catch (e) {
    st.className = 'tx-status err'; st.textContent = 'Pas enregistré (connexion ?). Nouvel essai à la prochaine saisie.';
  }
}

function texteRapport() {
  const { items, auteur } = collecter();
  const lignes = [`Rapport managers cuisine — ${frJour(jour)}`];
  if (auteur) lignes.push(`Rempli par : ${auteur}`);
  items.forEach((it) => { lignes.push('', `${it.label} : ${it.value || 'RAS'}`); });
  return lignes.join('\n');
}

async function copier() {
  if (timer) enregistrer();
  const txt = texteRapport();
  const ta = content.querySelector('#r-out');
  const ok = content.querySelector('#r-ok');
  ta.value = txt; content.querySelector('#r-res').hidden = false;
  let done = false;
  try { if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(txt); done = true; } } catch (e) { /* repli */ }
  if (!done) { try { ta.focus(); ta.select(); done = document.execCommand('copy'); } catch (e) { done = false; } }
  ok.hidden = !done;
}

function renderHisto(list) {
  if (!list.length) { histo.innerHTML = ''; return; }
  histo.innerHTML = `<div class="tx-hist"><h2>Rapports précédents</h2>${list.map((r) => `
    <details>
      <summary>${esc(frJour(r.date))}${r.auteur ? `<small>par ${esc(r.auteur)}</small>` : ''}</summary>
      <div class="tx-h-body">${r.items.map((it) => `
        <div class="tx-h-item${it.value ? '' : ' vide'}"><b>${esc(it.label)}</b><span>${esc(it.value || 'RAS')}</span></div>`).join('')}
      </div>
    </details>`).join('')}</div>`;
}

// Enregistre avant de quitter la page si une saisie est en attente.
window.addEventListener('pagehide', () => {
  if (!timer) return;
  clearTimeout(timer);
  try { fetch('api/rapport-managers', { method: 'PUT', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(collecter()) }); } catch (e) { /* tant pis */ }
});

load();
