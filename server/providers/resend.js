// Resend (https://resend.com). One HTTPS call per email.
export async function sendResend(cfg, mail) {
  if (!cfg.api_key) throw Object.assign(new Error('Resend API key is missing.'), { permanent: true });
  const res = await fetch(cfg.endpoint || 'https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.api_key}`, 'Content-Type': 'application/json', 'Idempotency-Key': mail.idempotencyKey },
    body: JSON.stringify({
      from: mail.from, to: [mail.to], subject: mail.subject, html: mail.html, text: mail.text,
      ...(mail.replyTo ? { reply_to: mail.replyTo } : {}),
      ...(Object.keys(mail.headers || {}).length ? { headers: mail.headers } : {}),
    }),
    signal: AbortSignal.timeout(30000),
  });
  const body = await res.json().catch(() => ({}));
  // How much of the account's plan is used, by every app on it. Resend sends the daily figure only on its Free plan.
  const used = (name) => { const v = res.headers.get(name); return v && Number.isFinite(Number(v)) ? Number(v) : null; };
  const usage = { day: used('x-resend-daily-quota'), month: used('x-resend-monthly-quota') };
  if (!res.ok) {
    const err = new Error(`Resend said no (${res.status}): ${body.message || body.name || 'unknown error'}`);
    if (body.name === 'daily_quota_exceeded') usage.day = Infinity;
    if (body.name === 'monthly_quota_exceeded') usage.month = Infinity;
    err.usage = usage;
    // 4xx other than rate limiting means the request itself is wrong; retrying will not help.
    err.permanent = res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 409;
    // A bad key, an unverified domain or a used-up quota is about the account, not this one email.
    err.account = res.status === 401 || res.status === 403 || res.status === 429;
    const wait = Number(res.headers.get('retry-after'));
    if (Number.isFinite(wait) && wait > 0) err.retryAfter = Math.min(wait, 3600) * 1000;
    throw err;
  }
  return { id: body.id || '', usage };
}
