'use strict';

// Bandeau « Activer les notifications » sur l'accueil : un seul geste, sans
// passer par une page à part. Il disparaît une fois les notifications activées.
// Sur iPhone dans Safari, il explique d'abord l'ajout à l'écran d'accueil.
(function () {
  const box = document.getElementById('notif-banner');
  if (!box) return;
  const foot = document.getElementById('notif-foot');
  const KEY = 'bc_notif_banner_masque';
  const masque = () => { try { return localStorage.getItem(KEY) === '1'; } catch (e) { return false; } };
  const setMasque = (v) => { try { if (v) localStorage.setItem(KEY, '1'); else localStorage.removeItem(KEY); } catch (e) { /* tant pis */ } };
  let reg = null;

  // Lien en bas de l'accueil : « Désactiver » si activé, « Activer » sinon.
  function footer(active) {
    if (!foot) return;
    foot.innerHTML = '';
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'notif-toggle';
    b.textContent = active ? '🔕 Désactiver les notifications' : '🔔 Activer les notifications';
    b.addEventListener('click', async () => {
      if (!active) { setMasque(false); showActivate(); box.scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
      b.disabled = true;
      try {
        const sub = await reg.pushManager.getSubscription();
        if (sub) {
          await post('/api/push/unsubscribe', { endpoint: sub.endpoint });
          await sub.unsubscribe();
        }
        setMasque(true); // ne pas reproposer le bandeau aussitôt
        footer(false);
        flash('🔕', 'Notifications désactivées', 'Vous ne recevrez plus d\'alertes sur ce téléphone.');
      } catch (e) { b.disabled = false; alertMsg('Désactivation impossible : ' + e.message); }
    });
    const r = document.createElement('a');
    r.href = 'notifications.html'; r.textContent = 'Réglages des alertes';
    foot.append(b, document.createTextNode(' · '), r);
  }
  function flash(ic, t, sub) {
    box.innerHTML = '<span class="nb-ic">' + ic + '</span><div class="nb-t"><b>' + t + '</b><span>' + sub + '</span></div>';
    box.hidden = false;
    setTimeout(() => { box.hidden = true; }, 4000);
  }
  function alertMsg(t) { flash('⚠️', 'Notifications', t); }

  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
    .then((r) => r.json().then((d) => { if (!r.ok) throw new Error(d.error || 'Erreur'); return d; }));
  function b64ToBytes(s) {
    const raw = atob((s + '='.repeat((4 - (s.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  }
  function render(html) {
    box.innerHTML = html + '<button type="button" class="nb-x" aria-label="Masquer">×</button>';
    box.hidden = false;
    box.querySelector('.nb-x').addEventListener('click', () => {
      try { localStorage.setItem(KEY, '1'); } catch (e) { /* tant pis */ }
      box.hidden = true;
    });
  }

  (async () => {
    if (isIOS && !standalone) {
      if (masque()) return;
      render('<span class="nb-ic">📲</span><div class="nb-t"><b>Recevoir les alertes sur ce téléphone</b>'
        + '<span>Touchez Partager ⬆️ puis « Sur l\'écran d\'accueil », et ouvrez l\'appli depuis son icône.</span></div>');
      return;
    }
    if (!supported || Notification.permission === 'denied') return;
    reg = await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      const st = await post('/api/push/status', { endpoint: sub.endpoint });
      if (st.subscribed) { footer(true); return; } // déjà activé : pas de bandeau
    }
    footer(false);
    if (!masque()) showActivate();
  })().catch(() => { box.hidden = true; });

  function showActivate() {
    render('<span class="nb-ic">🔔</span><div class="nb-t"><b>Activer les notifications</b>'
      + '<span>Des rappels à 9 h, 17 h et 18 h 55 pour l'équipe.</span></div>'
      + '<button type="button" class="nb-go">Activer</button>');
    const go = box.querySelector('.nb-go');
    go.addEventListener('click', async () => {
      go.disabled = true;
      try {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') { box.hidden = true; return; }
        const { publicKey } = await fetch('/api/push/key').then((r) => r.json());
        const s = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(publicKey) });
        await post('/api/push/subscribe', { subscription: s.toJSON(), label: isIOS ? 'iPhone' : 'Téléphone', types: ['matin', 'soir', 'service'] });
        footer(true);
        flash('✅', 'Notifications activées', 'Vous serez prévenu sur ce téléphone.');
      } catch (e) {
        go.disabled = false;
        box.querySelector('.nb-t span').textContent = 'Activation impossible : ' + e.message;
      }
    });
  }
})();
