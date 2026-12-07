'use strict';

// Bandeau « Activer les notifications » sur l'accueil : un seul geste, sans
// passer par une page à part. Il disparaît une fois les notifications activées.
// Sur iPhone dans Safari, il explique d'abord l'ajout à l'écran d'accueil.
(function () {
  const box = document.getElementById('notif-banner');
  if (!box) return;
  const KEY = 'bc_notif_banner_masque';
  const masque = () => { try { return localStorage.getItem(KEY) === '1'; } catch (e) { return false; } };
  if (masque()) return;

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
      render('<span class="nb-ic">📲</span><div class="nb-t"><b>Recevoir les alertes sur ce téléphone</b>'
        + '<span>Touchez Partager ⬆️ puis « Sur l\'écran d\'accueil », et ouvrez l\'appli depuis son icône.</span></div>');
      return;
    }
    if (!supported || Notification.permission === 'denied') return;
    const reg = await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      const st = await post('/api/push/status', { endpoint: sub.endpoint });
      if (st.subscribed) return; // déjà activé : rien à afficher
    }
    render('<span class="nb-ic">🔔</span><div class="nb-t"><b>Activer les notifications</b>'
      + '<span>Relevé de températures oublié, produits congelés en fin de vie.</span></div>'
      + '<button type="button" class="nb-go">Activer</button>');
    const go = box.querySelector('.nb-go');
    go.addEventListener('click', async () => {
      go.disabled = true;
      try {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') { box.hidden = true; return; }
        const { publicKey } = await fetch('/api/push/key').then((r) => r.json());
        const s = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(publicKey) });
        await post('/api/push/subscribe', { subscription: s.toJSON(), label: isIOS ? 'iPhone' : 'Téléphone', types: ['temp', 'congel'] });
        box.innerHTML = '<span class="nb-ic">✅</span><div class="nb-t"><b>Notifications activées</b><span>Vous serez prévenu sur ce téléphone.</span></div>';
        setTimeout(() => { box.hidden = true; }, 4000);
      } catch (e) {
        go.disabled = false;
        box.querySelector('.nb-t span').textContent = 'Activation impossible : ' + e.message;
      }
    });
  })().catch(() => { box.hidden = true; });
})();
