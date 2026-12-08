// Invite and new-password links made before 0.3.0 look like /#/join/<code>. The server never sees the part after #,
// so it sends them here; this passes them on to the app.
if (location.hash.startsWith('#/')) location.replace('/?signin' + location.hash);

// With paid sign-up switched on and a seat free, each plan's button starts the sign-up itself.
// Otherwise the buttons stay as they are in the page: email links.
document.addEventListener('DOMContentLoaded', () => {
  const buttons = document.querySelectorAll('[data-start]');
  if (!buttons.length) return;
  fetch('/api/hosted').then((r) => (r.ok ? r.json() : null)).then((h) => {
    if (!h || !h.plans) return;
    for (const b of buttons) {
      const plan = b.getAttribute('data-start');
      if (h.plans[plan]) b.href = '/start?plan=' + plan;
    }
  }).catch(() => {});
});
