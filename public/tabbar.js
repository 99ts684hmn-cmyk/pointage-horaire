'use strict';

// Barre d'onglets fixe en bas d'écran, sur TÉLÉPHONE uniquement (≤ 680 px),
// présente sur toutes les pages du site. Son contenu dépend de la SECTION :
//   accueil  → Accueil · Planning · Salle · Cuisine · Charlène
//   salle    → Accueil · Salle · Planning · Check-lists · Managers · Admin
//   cuisine  → Cuisine · Check-lists · Coûts · Groupes · Commandes · Responsable
// L'onglet actif est déduit de l'adresse de la page.
(function () {
  const path = location.pathname;
  const q = location.search;
  const is = (...pages) => pages.includes(path);
  const cuisineCtx = /\/cuisine\/|\/checklist\/(cuisine|resp|releves)/.test(path)
    || (path === '/checklist/session.html' && /from=(cuisine|resp)/.test(q))
    || (path === '/checklist/rapports.html' && /scope=cuisine/.test(q))
    || path === '/responsable-cuisine.html';
  const salleCtx = !cuisineCtx && (is('/salle.html', '/pointage.html', '/admin.html', '/manager-salle.html', '/gestion-service.html')
    || path.startsWith('/checklist/'));
  const section = cuisineCtx ? 'cuisine' : salleCtx ? 'salle' : 'accueil';

  const HOME = { icon: '🏠', label: 'Accueil', href: '/', active: (p) => p === '/' || p === '/index.html' };
  const SETS = {
    accueil: [
      HOME,
      { icon: '🕒', label: 'Planning', href: '/pointage.html', active: () => false },
      { icon: '🛎️', label: 'Salle', href: '/salle.html', active: () => false },
      { icon: '🧑‍🍳', label: 'Cuisine', href: '/checklist/cuisine-accueil.html', active: () => false },
      { icon: '👸', label: 'Charlène', href: '/charlene.html', active: (p) => p === '/charlene.html' },
    ],
    salle: [
      HOME,
      { icon: '🛎️', label: 'Salle', href: '/salle.html', active: (p) => p === '/salle.html' },
      { icon: '🕒', label: 'Planning', href: '/pointage.html', active: (p) => p === '/pointage.html' },
      { icon: '✅', label: 'Check-lists', href: '/checklist/', active: (p) => is('/checklist/', '/checklist/index.html', '/checklist/session.html') && !/tab=manager/.test(q) },
      { icon: '👔', label: 'Managers', href: '/manager-salle.html', active: (p) => (p === '/checklist/index.html' && /tab=manager/.test(q)) || p === '/manager-salle.html' || p === '/gestion-service.html' || p === '/checklist/rapports.html' },
      { icon: '⚙️', label: 'Admin', href: '/admin.html', active: (p) => p === '/admin.html' || p === '/checklist/admin.html' },
    ],
    cuisine: [
      { icon: '🧑‍🍳', label: 'Cuisine', href: '/checklist/cuisine-accueil.html', active: (p) => p === '/checklist/cuisine-accueil.html' || p.startsWith('/checklist/releves') },
      { icon: '✅', label: 'Check-lists', href: '/checklist/cuisine.html', active: (p) => is('/checklist/cuisine.html', '/checklist/resp-cuisine.html', '/checklist/session.html') },
      { icon: '⚖️', label: 'Coûts', href: '/checklist/cuisine-couts.html', active: (p) => p === '/checklist/cuisine-couts.html' },
      { icon: '👥', label: 'Groupes', href: '/checklist/cuisine-groupes.html', active: (p) => p === '/checklist/cuisine-groupes.html' },
      { icon: '📦', label: 'Commandes', href: '/checklist/cuisine-commandes-accueil.html', active: (p) => p.startsWith('/checklist/cuisine-commandes') },
      // Espace Responsables Cuisine (protégé) : planning cuisine, avantages staff, rapports, admin.
      { icon: '🔑', label: 'Responsable', href: '/responsable-cuisine.html', active: (p) => p === '/responsable-cuisine.html' || p.startsWith('/cuisine/') },
    ],
  };
  const TABS = SETS[section];

  const css = `
    .tabbar { display: none; }
    @media (max-width: 680px) {
      body { padding-bottom: calc(64px + env(safe-area-inset-bottom)) !important; }
      .tabbar { position: fixed; left: 0; right: 0; bottom: 0; z-index: 40; display: flex;
        background: rgba(255,255,255,.96); -webkit-backdrop-filter: blur(10px); backdrop-filter: blur(10px);
        border-top: 1px solid #e3ddd2; box-shadow: 0 -4px 16px rgba(15,42,31,.08);
        padding: 6px 4px calc(6px + env(safe-area-inset-bottom)); }
      .tabbar a { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: center; gap: 2px; text-decoration: none;
        color: #6f6961; font-family: inherit; font-size: .62rem; font-weight: 700; padding: 4px 1px; border-radius: 10px; white-space: nowrap; }
      .tabbar a .ti { font-size: 1.3rem; line-height: 1; }
      .tabbar a.on { color: #0B6646; background: #E5F2EA; }
      /* Pendant une saisie (clavier ouvert), la barre se cache. */
      html.saisie .tabbar { display: none; }
      /* Barre « serrée » (section cuisine, libellé long « Responsable ») : texte un peu plus petit. */
      .tabbar.tc { padding-left: 2px; padding-right: 2px; }
      .tabbar.tc a { font-size: .55rem; letter-spacing: -.01em; padding: 4px 0; }
      .tabbar.tc a > span:last-child { max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
      /* Les toasts remontent au-dessus de la barre. */
      .toast { bottom: calc(80px + env(safe-area-inset-bottom)) !important; }
    }`;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  const bar = document.createElement('nav');
  bar.className = 'tabbar' + (section === 'cuisine' ? ' tc' : '');
  bar.setAttribute('aria-label', 'Navigation');
  bar.innerHTML = TABS.map((t) => `<a href="${t.href}" class="${t.active(path) ? 'on' : ''}"><span class="ti">${t.icon}</span><span>${t.label}</span></a>`).join('');
  document.body.appendChild(bar);

  // ── Correctif iPhone (iOS 26) ─────────────────────────────────────────────
  // Après la fermeture du clavier, d'un sélecteur de date ou d'une liste
  // déroulante, Safari / l'appli de l'écran d'accueil peut laisser la barre
  // « flotter » au milieu de l'écran (bug WebKit connu : visualViewport.offsetTop
  // ne revient pas à 0). On cache la barre pendant la saisie, puis on « recale »
  // la page dès que la saisie se termine.
  const isField = (el) => !!el && el.matches && el.matches('input, select, textarea, [contenteditable="true"]');
  const vv = window.visualViewport;
  const recaler = () => {
    if (isField(document.activeElement)) return;
    const x = window.scrollX, y = window.scrollY;
    window.scrollTo(x, y + 1);
    window.scrollTo(x, y);
  };
  let t = null;
  const plusTard = () => { clearTimeout(t); t = setTimeout(recaler, 250); };
  document.addEventListener('focusin', (e) => {
    if (isField(e.target)) document.documentElement.classList.add('saisie');
  });
  document.addEventListener('focusout', () => {
    setTimeout(() => {
      if (!isField(document.activeElement)) document.documentElement.classList.remove('saisie');
    }, 0);
    plusTard();
  });
  if (vv) {
    vv.addEventListener('resize', plusTard);
    // Décalage resté après la saisie : on recale (au plus une fois toutes les 250 ms).
    vv.addEventListener('scroll', () => { if (vv.offsetTop > 1 && Math.abs(vv.scale - 1) < 0.01 && !isField(document.activeElement)) plusTard(); });
  }
  window.addEventListener('pageshow', plusTard);
})();
