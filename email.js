const fs = require('fs');
const nodemailer = require('nodemailer');
const downloads = require('./downloads');

let transporter = null;

// Keep the raw attachment total below the common 25 MB mailbox limit once
// base64 encoding is applied. Larger files stay available in My Purchases.
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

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

const STOREFRONT_ORIGIN = 'https://www.ticuonlinestore.com';

function frontendBase() {
  const configured = (process.env.FRONTEND_URL || '').replace(/\/+$/, '');
  if (
    !configured ||
    configured === 'https://ticu-frontend.vercel.app' ||
    configured === 'https://ticu.vercel.app'
  ) {
    return STOREFRONT_ORIGIN;
  }
  return configured;
}

function purchasesUrl() {
  return `${frontendBase()}/auth/purchases`;
}

function adminUrl() {
  return `${frontendBase()}/admin`;
}

const ADMIN_NOTIFICATION_EMAIL =
  process.env.ADMIN_NOTIFICATION_EMAIL || 'rakesh@joyministries.co.za';

function money(value, currency) {
  const amount = Number(value) || 0;
  const code = String(currency || 'USD').toUpperCase();
  try {
    return new Intl.NumberFormat('en', {
      style: 'currency',
      currency: code,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${code} ${amount.toFixed(2)}`;
  }
}

function safePdfName(title) {
  const base =
    String(title || 'TICU book')
      .replace(/[\\/:*?"<>|]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || 'TICU book';
  return `${base}.pdf`;
}

function receiptDate(order) {
  const value = order?.completed_at || order?.created_at;
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  try {
    return new Intl.DateTimeFormat('en-ZA', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'Africa/Johannesburg',
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

/**
 * Resolve the private PDFs for the purchased books. Only files that exist and
 * fit inside the attachment budget are included. Missing or oversized files
 * never prevent the receipt email from being sent.
 */
function buildAttachments(items, booksById) {
  const attachments = [];
  const seen = new Set();
  let skipped = 0;
  let totalBytes = 0;

  for (const item of items || []) {
    const bookId = Number(item.id);
    if (!bookId || seen.has(bookId)) continue;
    seen.add(bookId);

    const book = booksById?.[bookId] || booksById?.[String(bookId)];
    const file = downloads.privatePdfPath(book);
    if (!file) {
      skipped += 1;
      continue;
    }

    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size <= 0) {
        skipped += 1;
        continue;
      }
      if (totalBytes + stat.size > MAX_ATTACHMENT_BYTES) {
        skipped += 1;
        continue;
      }
      totalBytes += stat.size;
      attachments.push({
        filename: safePdfName(item.title || book?.name),
        path: file,
        contentType: 'application/pdf',
      });
    } catch (error) {
      skipped += 1;
    }
  }

  return { attachments, skipped, totalBytes };
}

function receiptModel(order, items) {
  const currency = order?.currency || 'USD';
  const rows = (items || []).map((item) => {
    const quantity = Math.max(1, Number(item.quantity) || 1);
    const unit = Number(item.price) || 0;
    const originalUnit = Number(item.original_price) || unit;
    const lineTotal = Number(item.line_total) || unit * quantity;
    const discount =
      Number(item.line_discount) || Math.max(0, (originalUnit - unit) * quantity);
    return {
      title: item.title || 'TICU book',
      quantity,
      unit,
      originalUnit,
      lineTotal,
      discount,
    };
  });

  const itemsTotal = rows.reduce((sum, row) => sum + row.originalUnit * row.quantity, 0);
  const discountTotal = rows.reduce((sum, row) => sum + row.discount, 0);
  const subtotal = Number(order?.subtotal) || rows.reduce((sum, row) => sum + row.lineTotal, 0);
  const tax = Number(order?.tax) || 0;
  const total = Number(order?.total) || subtotal + tax;

  return { currency, rows, itemsTotal, discountTotal, subtotal, tax, total };
}

async function sendPurchaseEmail({ order, user, items, booksById }) {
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
  const receipt = receiptModel(order, items);
  const { attachments, skipped } = buildAttachments(items, booksById);
  const receiptDateValue = receiptDate(order);
  const billedTo =
    [user?.first_name, user?.last_name].filter(Boolean).join(' ') ||
    user?.username ||
    user?.email ||
    to;
  const paymentMethod = order?.payment_method
    ? String(order.payment_method).replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
    : 'PayFast';

  const bookLines = receipt.rows.map((row) => {
    const qty = row.quantity > 1 ? ` × ${row.quantity}` : '';
    return `${row.title}${qty} — ${money(row.lineTotal, receipt.currency)}`;
  });

  const receiptText = [
    `Receipt for order #${order.id}`,
    receiptDateValue ? `Date: ${receiptDateValue}` : null,
    `Billed to: ${billedTo}`,
    `Delivery email: ${to}`,
    '',
    'Your books:',
    ...bookLines.map((line) => `- ${line}`),
    '',
    `Items total: ${money(receipt.itemsTotal, receipt.currency)}`,
    receipt.discountTotal > 0
      ? `Discount: -${money(receipt.discountTotal, receipt.currency)}`
      : null,
    `Subtotal: ${money(receipt.subtotal, receipt.currency)}`,
    `Tax: ${money(receipt.tax, receipt.currency)}`,
    `Total paid: ${money(receipt.total, receipt.currency)}`,
    `Payment method: ${paymentMethod}`,
    '',
    attachments.length > 0 ? 'PDF copies of your books are attached.' : null,
    skipped > 0
      ? 'Some books were too large to attach. Download them from My Purchases.'
      : null,
    '',
    `Open My Purchases: ${url}`,
    '',
    'Your download links are tied to your TICU account.',
  ].filter((line) => line != null);

  const rowsHtml = receipt.rows
    .map((row) => {
      const price =
        row.discount > 0
          ? `<s>${escapeHtml(money(row.originalUnit, receipt.currency))}</s> ${escapeHtml(
              money(row.unit, receipt.currency)
            )}`
          : escapeHtml(money(row.unit, receipt.currency));
      return `
        <tr>
          <td style="padding:8px 6px;border-bottom:1px solid #e5e7eb;">${escapeHtml(row.title)}</td>
          <td style="padding:8px 6px;border-bottom:1px solid #e5e7eb;text-align:center;">${row.quantity}</td>
          <td style="padding:8px 6px;border-bottom:1px solid #e5e7eb;text-align:right;white-space:nowrap;">${price}</td>
          <td style="padding:8px 6px;border-bottom:1px solid #e5e7eb;text-align:right;white-space:nowrap;">${escapeHtml(
            money(row.lineTotal, receipt.currency)
          )}</td>
        </tr>`;
    })
    .join('');

  const summaryRows = [
    `<tr><td style="padding:3px 6px;color:#4b5563;">Items total</td><td style="padding:3px 6px;text-align:right;">${escapeHtml(
      money(receipt.itemsTotal, receipt.currency)
    )}</td></tr>`,
    receipt.discountTotal > 0
      ? `<tr><td style="padding:3px 6px;color:#4b5563;">Discount</td><td style="padding:3px 6px;text-align:right;color:#047857;">-${escapeHtml(
          money(receipt.discountTotal, receipt.currency)
        )}</td></tr>`
      : '',
    `<tr><td style="padding:3px 6px;color:#4b5563;">Subtotal</td><td style="padding:3px 6px;text-align:right;">${escapeHtml(
      money(receipt.subtotal, receipt.currency)
    )}</td></tr>`,
    `<tr><td style="padding:3px 6px;color:#4b5563;">Tax</td><td style="padding:3px 6px;text-align:right;">${escapeHtml(
      money(receipt.tax, receipt.currency)
    )}</td></tr>`,
    `<tr><td style="padding:9px 6px;border-top:2px solid #111827;font-weight:700;">Total paid</td><td style="padding:9px 6px;border-top:2px solid #111827;text-align:right;font-weight:700;">${escapeHtml(
      money(receipt.total, receipt.currency)
    )}</td></tr>`,
  ].join('');

  const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;color:#111827;max-width:640px;margin:0 auto;">
      <div style="border-bottom:3px solid #111827;padding-bottom:12px;margin-bottom:18px;">
        <div style="font-size:22px;font-weight:700;letter-spacing:.02em;">TICU Online Store</div>
        <div style="font-size:12px;color:#4b5563;margin-top:4px;">Team Impact Christian University</div>
      </div>

      <h1 style="font-size:20px;margin:0 0 6px;">Receipt for order #${escapeHtml(order.id)}</h1>
      ${receiptDateValue ? `<p style="margin:0 0 14px;color:#4b5563;font-size:13px;">${escapeHtml(receiptDateValue)}</p>` : ''}

      <table style="width:100%;font-size:13px;margin-bottom:18px;">
        <tr><td style="color:#4b5563;padding:2px 0;">Billed to</td><td style="padding:2px 0;">${escapeHtml(billedTo)}</td></tr>
        <tr><td style="color:#4b5563;padding:2px 0;">Delivery email</td><td style="padding:2px 0;">${escapeHtml(to)}</td></tr>
        <tr><td style="color:#4b5563;padding:2px 0;">Payment method</td><td style="padding:2px 0;">${escapeHtml(paymentMethod)}</td></tr>
      </table>

      <table style="width:100%;border-collapse:collapse;font-size:13px;">
        <thead>
          <tr style="background:#f3f4f6;">
            <th style="padding:8px 6px;text-align:left;border-bottom:2px solid #111827;">Book</th>
            <th style="padding:8px 6px;text-align:center;border-bottom:2px solid #111827;">Qty</th>
            <th style="padding:8px 6px;text-align:right;border-bottom:2px solid #111827;">Price</th>
            <th style="padding:8px 6px;text-align:right;border-bottom:2px solid #111827;">Total</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>

      <table style="width:100%;font-size:13px;margin-top:14px;">
        ${summaryRows}
      </table>

      ${attachments.length > 0 ? '<p style="font-size:13px;margin-top:18px;">PDF copies of your books are attached.</p>' : ''}
      ${skipped > 0 ? '<p style="font-size:13px;color:#b45309;margin-top:8px;">Some books were too large to attach. Download them from My Purchases.</p>' : ''}

      <p style="margin-top:20px;"><a href="${escapeHtml(url)}" style="color:#0369a1;">Open My Purchases</a></p>
      <p style="font-size:12px;color:#6b7280;">Your download links are tied to your TICU account.</p>
    </div>
  `;

  try {
    await transport.sendMail({
      from,
      to,
      subject: `Your TICU receipt — order #${order.id}`,
      text: receiptText.join('\n'),
      html,
      attachments,
    });
    console.log(
      `[email] receipt sent for order ${order?.id} to ${to} (${attachments.length} attachment(s), ${skipped} skipped)`
    );
    return { sent: true, to, attachments: attachments.length, skipped };
  } catch (error) {
    console.error(`[email] send failed for order ${order?.id}:`, error.message);
    return { sent: false, reason: 'send-failed' };
  }
}

/**
 * Internal merchant alert. Sent to ADMIN_NOTIFICATION_EMAIL for every completed
 * purchase. Deliberately has no PDF attachments — it is a purchase-details
 * notification, not a second buyer receipt.
 */
async function sendAdminPurchaseNotification({ order, user, items }) {
  const to = ADMIN_NOTIFICATION_EMAIL;
  if (!to) return { sent: false, reason: 'no-recipient' };

  const transport = getTransporter();
  if (!transport) {
    console.log(
      `[email] admin purchase notification deferred (SMTP not configured) — order ${order?.id}`
    );
    return { sent: false, reason: 'not-configured' };
  }

  const from = process.env.SMTP_FROM || process.env.SMTP_USER;
  const receipt = receiptModel(order, items);
  const receiptDateValue = receiptDate(order);
  const billedTo =
    [user?.first_name, user?.last_name].filter(Boolean).join(' ') ||
    user?.username ||
    user?.email ||
    'Unknown buyer';
  const buyerEmail = user?.email || 'Unknown';
  const deliveryEmail = order?.delivery_email || user?.email || 'Unknown';
  const paymentMethod = order?.payment_method
    ? String(order.payment_method)
        .replace(/[_-]+/g, ' ')
        .replace(/\b\w/g, (c) => c.toUpperCase())
    : 'PayFast';
  const adminLink = adminUrl();

  const itemLines = receipt.rows.map((row) => {
    const qty = row.quantity > 1 ? ` × ${row.quantity}` : '';
    const discount =
      row.discount > 0 ? ` (discount ${money(row.discount, receipt.currency)})` : '';
    return `${row.title}${qty} — ${money(row.lineTotal, receipt.currency)}${discount}`;
  });

  const text = [
    `New TICU purchase — order #${order.id}`,
    receiptDateValue ? `Date: ${receiptDateValue}` : null,
    `Buyer: ${billedTo} <${buyerEmail}>`,
    `Delivery email: ${deliveryEmail}`,
    `Payment method: ${paymentMethod}`,
    `Payment reference: ${order.payment_reference || '—'}`,
    '',
    'Items:',
    ...itemLines.map((line) => `- ${line}`),
    '',
    `Items total: ${money(receipt.itemsTotal, receipt.currency)}`,
    receipt.discountTotal > 0
      ? `Discount: -${money(receipt.discountTotal, receipt.currency)}`
      : null,
    `Subtotal: ${money(receipt.subtotal, receipt.currency)}`,
    `Tax: ${money(receipt.tax, receipt.currency)}`,
    `Total paid: ${money(receipt.total, receipt.currency)}`,
    '',
    `Admin: ${adminLink}`,
    '',
    `This alert is sent to ${to} for every completed TICU purchase.`,
  ].filter((line) => line != null);

  const rowsHtml = receipt.rows
    .map((row) => {
      const price =
        row.discount > 0
          ? `<s>${escapeHtml(money(row.originalUnit, receipt.currency))}</s> ${escapeHtml(
              money(row.unit, receipt.currency)
            )}`
          : escapeHtml(money(row.unit, receipt.currency));
      return `
        <tr>
          <td style="padding:8px 6px;border-bottom:1px solid #e5e7eb;">${escapeHtml(row.title)}</td>
          <td style="padding:8px 6px;border-bottom:1px solid #e5e7eb;text-align:center;">${row.quantity}</td>
          <td style="padding:8px 6px;border-bottom:1px solid #e5e7eb;text-align:right;white-space:nowrap;">${price}</td>
          <td style="padding:8px 6px;border-bottom:1px solid #e5e7eb;text-align:right;white-space:nowrap;">${escapeHtml(
            money(row.lineTotal, receipt.currency)
          )}</td>
        </tr>`;
    })
    .join('');

  const summaryRows = [
    `<tr><td style="padding:3px 6px;color:#4b5563;">Items total</td><td style="padding:3px 6px;text-align:right;">${escapeHtml(
      money(receipt.itemsTotal, receipt.currency)
    )}</td></tr>`,
    receipt.discountTotal > 0
      ? `<tr><td style="padding:3px 6px;color:#4b5563;">Discount</td><td style="padding:3px 6px;text-align:right;color:#047857;">-${escapeHtml(
          money(receipt.discountTotal, receipt.currency)
        )}</td></tr>`
      : '',
    `<tr><td style="padding:3px 6px;color:#4b5563;">Subtotal</td><td style="padding:3px 6px;text-align:right;">${escapeHtml(
      money(receipt.subtotal, receipt.currency)
    )}</td></tr>`,
    `<tr><td style="padding:3px 6px;color:#4b5563;">Tax</td><td style="padding:3px 6px;text-align:right;">${escapeHtml(
      money(receipt.tax, receipt.currency)
    )}</td></tr>`,
    `<tr><td style="padding:9px 6px;border-top:2px solid #111827;font-weight:700;">Total paid</td><td style="padding:9px 6px;border-top:2px solid #111827;text-align:right;font-weight:700;">${escapeHtml(
      money(receipt.total, receipt.currency)
    )}</td></tr>`,
  ].join('');

  const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;color:#111827;max-width:640px;margin:0 auto;">
      <div style="border-bottom:3px solid #111827;padding-bottom:12px;margin-bottom:18px;">
        <div style="font-size:22px;font-weight:700;letter-spacing:.02em;">TICU Online Store</div>
        <div style="font-size:12px;color:#4b5563;margin-top:4px;">New purchase notification</div>
      </div>

      <h1 style="font-size:20px;margin:0 0 6px;">New purchase — order #${escapeHtml(order.id)}</h1>
      ${receiptDateValue ? `<p style="margin:0 0 14px;color:#4b5563;font-size:13px;">${escapeHtml(receiptDateValue)}</p>` : ''}

      <table style="width:100%;font-size:13px;margin-bottom:18px;">
        <tr><td style="color:#4b5563;padding:2px 0;">Buyer</td><td style="padding:2px 0;">${escapeHtml(billedTo)} &lt;${escapeHtml(buyerEmail)}&gt;</td></tr>
        <tr><td style="color:#4b5563;padding:2px 0;">Delivery email</td><td style="padding:2px 0;">${escapeHtml(deliveryEmail)}</td></tr>
        <tr><td style="color:#4b5563;padding:2px 0;">Payment method</td><td style="padding:2px 0;">${escapeHtml(paymentMethod)}</td></tr>
        <tr><td style="color:#4b5563;padding:2px 0;">Reference</td><td style="padding:2px 0;">${escapeHtml(order.payment_reference || '—')}</td></tr>
      </table>

      <table style="width:100%;border-collapse:collapse;font-size:13px;">
        <thead>
          <tr style="background:#f3f4f6;">
            <th style="padding:8px 6px;text-align:left;border-bottom:2px solid #111827;">Book</th>
            <th style="padding:8px 6px;text-align:center;border-bottom:2px solid #111827;">Qty</th>
            <th style="padding:8px 6px;text-align:right;border-bottom:2px solid #111827;">Price</th>
            <th style="padding:8px 6px;text-align:right;border-bottom:2px solid #111827;">Total</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>

      <table style="width:100%;font-size:13px;margin-top:14px;">
        ${summaryRows}
      </table>

      <p style="margin-top:20px;"><a href="${escapeHtml(adminLink)}" style="color:#0369a1;">Open the admin dashboard</a></p>
      <p style="font-size:12px;color:#6b7280;">This alert is sent to ${escapeHtml(to)} for every completed TICU purchase.</p>
    </div>
  `;

  try {
    await transport.sendMail({
      from,
      to,
      subject: `New TICU purchase — order #${order.id}`,
      text: text.join('\n'),
      html,
    });
    console.log(`[email] admin purchase notification sent for order ${order?.id} to ${to}`);
    return { sent: true, to };
  } catch (error) {
    console.error(
      `[email] admin purchase notification failed for order ${order?.id}:`,
      error.message
    );
    return { sent: false, reason: 'send-failed' };
  }
}

module.exports = { sendPurchaseEmail, sendAdminPurchaseNotification, isConfigured };
