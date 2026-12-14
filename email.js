/**
 * Purchase-delivery email.
 *
 * The delivery address is captured at checkout and stored on the order, and
 * the "resend" endpoint is already wired. The SMTP transport itself is
 * intentionally NOT installed yet — the mailbox/SMTP credentials are still to
 * be provided. Until then this function logs the pending send and returns
 * { sent: false, reason: 'not-configured' } so payments and downloads are never
 * blocked by mail.
 *
 * When the SMTP details arrive, install the transport and replace the body of
 * sendPurchaseEmail with a real send to `order.delivery_email || user.email`.
 */
async function sendPurchaseEmail({ order, user }) {
  const to = String(order?.delivery_email || user?.email || '').trim();
  if (!to) return { sent: false, reason: 'no-recipient' };

  console.log(
    `[email] purchase email deferred (SMTP not configured) — order ${order?.id} to ${to}`
  );
  return { sent: false, reason: 'not-configured' };
}

function isConfigured() {
  return false;
}

module.exports = { sendPurchaseEmail, isConfigured };
