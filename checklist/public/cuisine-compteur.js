'use strict';
// Compteur : même principe que les messages PPP (Pain…) — le modèle est un
// texte à trous (« ... ») éditable dans l'admin PPP ; on remplit, puis on génère
// et copie le texte à envoyer.

function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
const TROU = /\.{2,}|…/;
const content = document.getElementById('content');
let lignes = [];

async function load() {
  let tpl = null;
  try { tpl = (await fetch('api/ppp').then((r) => r.json())).find((t) => t.key === 'compteur'); } catch (e) { tpl = null; }
  if (!tpl) { content.innerHTML = '<div class="empty">Modèle « Compteur » introuvable.</div>'; return; }
  // Une ligne du modèle = une ligne du compteur. « Thon : ... » → libellé + case.
  lignes = String(tpl.body || '').split('\n').map((l) => {
    if (!TROU.test(l)) return { texte: l };
    const [avant, ...apres] = l.split(TROU);
    return { avant, apres: apres.join(''), label: avant.replace(/\s*:?\s*$/, '').trim(), wide: /autres?\s*:?\s*$/i.test(avant) };
  });
  render();
}

function render() {
  const rows = lignes.map((l, i) => {
    if (l.avant === undefined) return l.texte.trim() ? `<div class="tx-txt">${esc(l.texte)}</div>` : '';
    return `<div class="tx-row${l.wide ? ' wide' : ''}">
      <label class="tx-lbl" for="c${i}">${esc(l.label)}</label>
      <input type="text" id="c${i}" data-i="${i}"${l.wide ? '' : ' inputmode="decimal"'} autocomplete="off">
    </div>`;
  }).join('');
  content.innerHTML = `
    <div class="tx-card">${rows}</div>
    <div class="tx-actions">
      <button class="btn btn-grey" id="tx-raz">Tout effacer</button>
      <button class="btn btn-red" id="tx-gen">Générer &amp; copier</button>
    </div>
    <div class="ppp-result" id="tx-res" hidden>
      <textarea id="tx-out" readonly></textarea>
      <div class="ppp-ok" id="tx-ok" hidden>✓ Copié — il ne reste qu'à coller et envoyer.</div>
    </div>`;
  content.querySelector('#tx-gen').addEventListener('click', generate);
  content.querySelector('#tx-raz').addEventListener('click', () => {
    content.querySelectorAll('.tx-row input').forEach((x) => { x.value = ''; });
    content.querySelector('#tx-res').hidden = true;
  });
}

function generate() {
  // Une ligne laissée vide n'apparaît pas dans le texte (demande de Gregoire).
  const out = lignes.map((l, i) => {
    if (l.avant === undefined) return l.texte;
    const v = content.querySelector(`input[data-i="${i}"]`).value.trim();
    return v ? l.avant + v + l.apres : null;
  }).filter((x) => x !== null).join('\n').trim();
  const ta = content.querySelector('#tx-out');
  const ok = content.querySelector('#tx-ok');
  ta.value = out;
  content.querySelector('#tx-res').hidden = false;
  copyText(out, ta).then((done) => { ok.hidden = !done; if (!done) { ta.focus(); ta.select(); } });
}

async function copyText(text, ta) {
  try { if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); return true; } } catch (e) { /* repli */ }
  try { ta.focus(); ta.select(); return document.execCommand('copy'); } catch (e) { return false; }
}

load();
