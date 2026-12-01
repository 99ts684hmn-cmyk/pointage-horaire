'use strict';

// Outils communs aux pages de relevés.
(function () {
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  window.esc = window.esc || esc;
  const R = {};
  R.$ = (id) => document.getElementById(id);
  R.JOURS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
  R.JOURS_COURTS = ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim']; // index 0 = lundi (jour 1)
  R.MOIS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
  const d12 = (iso) => new Date(iso + 'T12:00:00');
  R.longDate = (iso) => { const d = d12(iso); return `${R.JOURS[d.getDay()]} ${d.getDate()} ${R.MOIS[d.getMonth()]} ${d.getFullYear()}`; };
  R.shortDate = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '');
  R.dayNum = (iso) => { const g = d12(iso).getDay(); return g === 0 ? 7 : g; }; // 1 = lundi … 7 = dimanche
  R.iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  R.addDays = (iso, n) => { const d = d12(iso); d.setDate(d.getDate() + n); return R.iso(d); };
  R.addMonths = (iso, n) => {
    const d = d12(iso); const day = d.getDate();
    d.setDate(1); d.setMonth(d.getMonth() + n);
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(day, last));
    return R.iso(d);
  };
  R.moisLabel = (m) => `${R.MOIS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
  R.nowHM = () => { const d = new Date(); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  // Nombre saisi au clavier français : « 3,5 », « -18 », « − 18 ».
  R.num = (s) => {
    const t = String(s == null ? '' : s).trim().replace(/\s/g, '').replace(',', '.').replace(/[−–]/g, '-');
    if (!t) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : NaN;
  };
  R.deg = (n) => (n == null ? '—' : `${String(n).replace('.', ',')} °C`);
  R.duree = (min) => (min == null ? '' : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}`);
  R.json = async (url, opts) => {
    const o = opts ? { ...opts } : {};
    if (o.body !== undefined && typeof o.body !== 'string') { o.body = JSON.stringify(o.body); o.headers = { 'Content-Type': 'application/json' }; }
    const r = await fetch(url, o);
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'Erreur');
    return d;
  };
  // Prénoms de l'équipe proposés dans les champs « Relevé par » / « Visa ».
  R.loadTeam = (datalistId) => fetch('api/employees').then((r) => r.json()).then((list) => {
    const dl = R.$(datalistId);
    if (dl && Array.isArray(list)) dl.innerHTML = list.map((c) => `<option value="${esc(c.name)}">`).join('');
  }).catch(() => {});
  // Dernier prénom saisi, retenu sur cet appareil.
  R.who = {
    get: () => { try { return localStorage.getItem('bc_releves_par') || ''; } catch (e) { return ''; } },
    set: (v) => { try { localStorage.setItem('bc_releves_par', v); } catch (e) { /* ignore */ } },
  };
  window.R = R;
})();
