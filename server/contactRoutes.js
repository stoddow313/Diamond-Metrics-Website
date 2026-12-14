import { sendEmail } from './notifications.js';
import { log } from './observability.js';
import { makeLimiter, rateLimit, clientIp } from './rateLimit.js';
import { contactEmailText, readContactInquiry } from './contactLogic.js';

const CONTACT_UNAVAILABLE = 'We could not send your message. Please try again or email info@diamondmetrics.ai.';

export function mountContactRoutes(app) {
  const byNetwork = makeLimiter({ limit: 10, windowMs: 10 * 60 * 1000 });
  const byEmail = makeLimiter({ limit: 5, windowMs: 60 * 60 * 1000 });
  const limits = rateLimit([
    { limiter: byNetwork, key: clientIp, message: 'Too many contact requests from this network.' },
    {
      limiter: byEmail,
      key: req => String(req.body?.Email || req.body?.email || '').trim().toLowerCase() || null,
      message: 'Too many contact requests for this email address.',
    },
  ]);

  app.post('/api/public/contact', limits, async (req, res) => {
    const parsed = readContactInquiry(req.body || {});
    if (parsed.error) return res.status(400).json({ error: parsed.error });

    const { email, topic } = parsed.value;
    const result = await sendEmail({
      to: process.env.DM_CONTACT_TO || 'info@diamondmetrics.ai',
      replyTo: email,
      subject: `Website inquiry${topic ? `: ${topic.replace(/[\r\n]/g, ' ')}` : ''}`,
      text: contactEmailText(parsed.value),
    });
    if (!result.ok) {
      log('warn', 'website_contact_email_failed', { status: result.status || null });
      return res.status(503).json({ error: CONTACT_UNAVAILABLE });
    }

    log('info', 'website_contact_email_sent', { has_organization: Boolean(parsed.value.organization) });
    return res.status(200).json({ ok: true });
  });
}
