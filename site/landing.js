// Invite and new-password links made before 0.3.0 look like /#/join/<code>. The server never sees the part after #,
// so it sends them here; this passes them on to the app.
if (location.hash.startsWith('#/')) location.replace('/?signin' + location.hash);

// With paid sign-up switched on and a seat free, the hosted plan's button starts the sign-up itself.
// Otherwise it stays as it is in the page: an email link.
const startMonth = document.getElementById('start-month');
if (startMonth) {
  fetch('/api/hosted').then((r) => (r.ok ? r.json() : null)).then((h) => {
    if (h && h.plans && h.plans.month) { startMonth.href = '/start?plan=month'; startMonth.textContent = 'Start for $9 a month'; }
  }).catch(() => {});
}
