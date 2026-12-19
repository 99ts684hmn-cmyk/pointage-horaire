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

  // ── Menu de gauche + fil d'Ariane, sur ORDINATEUR uniquement (≥ 681 px) ──
  // Sur téléphone, rien ne change : ce bloc est caché (display:none).
  (function menuOrdinateur() {
    const cuisineHome = (p) => p === '/checklist/cuisine-accueil.html';
    const MENU = [
      { icon: '🏠', label: 'Accueil', href: '/', active: HOME.active },
      { titre: 'Salle' },
      { icon: '🛎️', label: 'Salle', href: '/salle.html', sec: 'salle', home: true, active: (p) => p === '/salle.html' },
      { icon: '🕒', label: 'Planning', href: '/pointage.html', sec: 'salle', active: (p) => p === '/pointage.html' },
      SETS.salle[3] && Object.assign({}, SETS.salle[3], { sec: 'salle', active: (p) => section === 'salle' && SETS.salle[3].active(p) }),
      Object.assign({}, SETS.salle[4], { sec: 'salle' }),
      Object.assign({}, SETS.salle[5], { sec: 'salle' }),
      { titre: 'Cuisine' },
      { icon: '🧑‍🍳', label: 'Cuisine', href: '/checklist/cuisine-accueil.html', sec: 'cuisine', home: true, active: cuisineHome },
      { icon: '✅', label: 'Check-lists', href: '/checklist/cuisine.html', sec: 'cuisine', active: (p) => section === 'cuisine' && is('/checklist/cuisine.html', '/checklist/resp-cuisine.html', '/checklist/session.html') },
      { icon: '🌡️', label: 'Relevés', href: '/checklist/releves.html', sec: 'cuisine', active: (p) => p.startsWith('/checklist/releves') },
      Object.assign({}, SETS.cuisine[2], { sec: 'cuisine' }),
      Object.assign({}, SETS.cuisine[3], { sec: 'cuisine' }),
      Object.assign({}, SETS.cuisine[4], { sec: 'cuisine' }),
      Object.assign({}, SETS.cuisine[5], { sec: 'cuisine' }),
      { titre: 'Direction' },
      { icon: '👸', label: 'Charlène', href: '/charlene.html', active: (p) => p === '/charlene.html' },
    ].filter(Boolean);

    const css2 = `
      .sidenav, .ariane { display: none; }
      @media (min-width: 681px) {
        body { padding-left: 232px !important; }
        .sidenav { display: flex; flex-direction: column; position: fixed; top: 0; bottom: 0; left: 0; width: 232px; z-index: 45;
          background: #fff; border-right: 1px solid #DCEBE2; box-shadow: 4px 0 18px rgba(15,42,31,.04);
          padding: 18px 12px 16px; overflow-y: auto; font-family: "Nunito", -apple-system, sans-serif; }
        .sidenav .sn-brand { display: flex; align-items: center; gap: 10px; text-decoration: none; color: #0F2A1F; padding: 2px 8px 16px; }
        .sidenav .sn-brand img { width: 38px; height: 38px; border-radius: 10px; }
        .sidenav .sn-brand b { font-family: "Rubik", "Nunito", sans-serif; font-size: 1.05rem; line-height: 1.1; }
        .sidenav .sn-brand small { display: block; font-size: .72rem; color: #5E7A6C; font-weight: 600; }
        .sidenav .sn-t { font-size: .68rem; font-weight: 800; letter-spacing: .08em; text-transform: uppercase; color: #9DB5A8; padding: 14px 10px 4px; }
        .sidenav a.sn { display: flex; align-items: center; gap: 11px; padding: 8px 10px; margin: 1px 0; border-radius: 11px; text-decoration: none;
          color: #3E5A4C; font-size: .9rem; font-weight: 700; }
        .sidenav a.sn .ti { font-size: 1.15rem; width: 22px; display: inline-flex; justify-content: center; color: #5E7A6C; }
        .sidenav a.sn:hover { background: #F3F9F5; color: #0F2A1F; }
        .sidenav a.sn.on { background: #E5F2EA; color: #0B6646; }
        .sidenav a.sn.on .ti { color: #0B6646; }
        .sidenav a.sn.on svg.lu .o { display: none; } .sidenav a.sn.on svg.lu .f { display: inline; }
        .sidenav a.sn.sous { padding-left: 18px; }
        .ariane { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; align-self: stretch; box-sizing: border-box; width: 100%; max-width: none; margin: 0; padding: 14px 28px 4px; position: relative; z-index: 2;
          font-family: "Nunito", -apple-system, sans-serif; font-size: .84rem; font-weight: 700; color: #5E7A6C; }
        .ariane a { color: #13875F; text-decoration: none; } .ariane a:hover { text-decoration: underline; }
        .ariane .sep { color: #9DB5A8; } .ariane .ici { color: #0F2A1F; }
        .ariane .retour { margin-right: 8px; display: inline-flex; align-items: center; gap: 4px; padding: 3px 10px 3px 8px; border-radius: 999px;
          background: #fff; border: 1px solid #DCEBE2; color: #0B6646; cursor: pointer; font: inherit; }
        .ariane .retour:hover { background: #E5F2EA; }
      }
      /* Écran moyen (tablette, petite fenêtre) : menu réduit aux icônes. */
      @media (min-width: 681px) and (max-width: 1023px) {
        body { padding-left: 76px !important; }
        .sidenav { width: 76px; padding: 14px 8px; }
        .sidenav .sn-brand { justify-content: center; padding: 2px 0 10px; } .sidenav .sn-brand span { display: none; }
        .sidenav .sn-t { text-align: center; padding: 10px 0 2px; font-size: .55rem; letter-spacing: .02em; }
        .sidenav a.sn, .sidenav a.sn.sous { flex-direction: column; gap: 2px; padding: 7px 2px; font-size: .62rem; text-align: center; }
      }
      @media print { .sidenav, .ariane { display: none !important; } body { padding-left: 0 !important; } }`;
    const st2 = document.createElement('style');
    st2.textContent = css2;
    document.head.appendChild(st2);

    const actif = MENU.find((m) => m.href && m.active(path));
    const nav = document.createElement('nav');
    nav.className = 'sidenav';
    nav.setAttribute('aria-label', 'Menu');
    nav.innerHTML = `<a class="sn-brand" href="/"><img src="/logo-192.png" alt=""><span><b>Bœuf &amp; Cow</b><small>Espace de gestion</small></span></a>`
      + MENU.map((m) => m.titre
        ? `<div class="sn-t">${m.titre}</div>`
        : `<a class="sn${m === actif ? ' on' : ''}${m.sec && !m.home ? ' sous' : ''}" href="${m.href}"><span class="ti">${m.icon}</span><span>${m.label}</span></a>`).join('');
    document.body.appendChild(nav);

    // Fil d'Ariane : Accueil › Salle/Cuisine › rubrique › page.
    if (path === '/' || path === '/index.html') return;
    const titreH1 = () => {
      const h = document.querySelector('main h1, h1');
      const t = h ? h.childNodes : [];
      let txt = '';
      t.forEach && t.forEach((n) => { if (n.nodeType === 3) txt += n.textContent; });
      txt = (txt || (h && h.textContent) || '').replace(/\s+/g, ' ').trim();
      return txt || (document.title.split('—').pop() || '').trim();
    };
    const crumbs = [{ label: 'Accueil', href: '/' }];
    const sec = actif && actif.sec ? actif.sec : (section !== 'accueil' ? section : null);
    if (sec) {
      const home = MENU.find((m) => m.sec === sec && m.home);
      crumbs.push({ label: home.label, href: home.href });
    }
    if (actif && !actif.home && actif.href !== '/') crumbs.push({ label: actif.label, href: actif.href });
    const last = crumbs[crumbs.length - 1];
    const enPlus = !actif || (actif.href.split('?')[0] !== path && !(actif.href === '/checklist/' && path === '/checklist/index.html'));
    const draw = () => {
      const items = crumbs.slice();
      if (enPlus) { const t = titreH1(); if (t && t !== last.label) items.push({ label: t }); }
      const html = items.map((c, i) => (i === items.length - 1 && (!c.href || !enPlus || items.length > crumbs.length)
        ? `<span class="ici">${c.label}</span>` : `<a href="${c.href}">${c.label}</a>`)).join('<span class="sep">›</span>');
      ar.innerHTML = `<button type="button" class="retour" aria-label="Retour">‹ Retour</button>` + html;
      ar.querySelector('.retour').addEventListener('click', () => {
        if (history.length > 1 && document.referrer && new URL(document.referrer).origin === location.origin) history.back();
        else location.href = items.length > 1 ? (items[items.length - 2].href || '/') : '/';
      });
    };
    const ar = document.createElement('div');
    ar.className = 'ariane';
    document.body.insertBefore(ar, document.body.firstChild);
    draw();
  })();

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
