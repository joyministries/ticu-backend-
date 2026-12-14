const nodemailer = require('nodemailer');

let transporter = null;

function isConfigured() {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

function getTransporter() {
  if (!isConfigured()) return null;
  if (!transporter) {
    const port = Number(process.env.SMTP_PORT || 587);
    const secure =
      String(process.env.SMTP_SECURE || '').toLowerCase() === 'true' || port === 465;
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });
  }
  return transporter;
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function purchasesUrl() {
  const configured = (process.env.FRONTEND_URL || '').replace(/\/+$/, '');
  const base =
    !configured || configured === 'https://ticu.vercel.app'
      ? 'https://ticu-frontend.vercel.app'
      : configured;
  return `${base}/auth/purchases`;
}

async function sendPurchaseEmail({ order, user, items }) {
  const to = String(order?.delivery_email || user?.email || '').trim();
  if (!to) return { sent: false, reason: 'no-recipient' };

  const transport = getTransporter();
  if (!transport) {
    console.log(
      `[email] purchase email deferred (SMTP not configured) — order ${order?.id} to ${to}`
    );
    return { sent: false, reason: 'not-configured' };
  }

  const from = process.env.SMTP_FROM || process.env.SMTP_USER;
  const url = purchasesUrl();
  const bookLines = (items || []).map((item) => {
    const qty = Number(item.quantity) > 1 ? ` × ${item.quantity}` : '';
    return `${item.title}${qty}`;
  });

  const text = [
    `Thank you for your order #${order.id}.`,
    '',
    'Your books:',
    ...bookLines.map((line) => `- ${line}`),
    '',
    `Open My Purchases: ${url}`,
    '',
    'Your download links are tied to your TICU account.',
  ].join('\n');

  const html = `
    <p>Thank you for your order <strong>#${escapeHtml(order.id)}</strong>.</p>
    <p>Your books:</p>
    <ul>${(items || [])
      .map((item) => {
        const qty = Number(item.quantity) > 1 ? ` × ${escapeHtml(item.quantity)}` : '';
        return `<li>${escapeHtml(item.title)}${qty}</li>`;
      })
      .join('')}</ul>
    <p><a href="${escapeHtml(url)}">Open My Purchases</a></p>
    <p>Your download links are tied to your TICU account.</p>
  `;

  try {
    await transport.sendMail({
      from,
      to,
      subject: `Your TICU books — order #${order.id}`,
      text,
      html,
    });
    return { sent: true, to };
  } catch (error) {
    console.error(`[email] send failed for order ${order?.id}:`, error.message);
    return { sent: false, reason: 'send-failed' };
  }
}

module.exports = { sendPurchaseEmail, isConfigured };
