const fs = require('fs');
const nodemailer = require('nodemailer');
const { PDFDocument, StandardFonts, rgb } = require('@cantoo/pdf-lib');
const downloads = require('./downloads');
const licenses = require('./licenses');
const { protectPdf } = require('./pdf-protect');

let transporter = null;

const EMAIL_RESEND_LIMIT = 1;

/**
 * Atomically claim the single allowed purchase-email resend for an order.
 * Returns true when the claim succeeded, false when the limit is already used.
 */
async function claimEmailResend(db, orderId) {
  const updated = await db('ticu_orders')
    .where({ id: Number(orderId) })
    .where('email_resend_count', '<', EMAIL_RESEND_LIMIT)
    .update({ email_resend_count: db.raw('email_resend_count + 1') });
  return Number(updated) > 0;
}

/** Give a claimed resend slot back when the send did not happen. */
async function releaseEmailResend(db, orderId) {
  await db('ticu_orders')
    .where({ id: Number(orderId) })
    .where('email_resend_count', '>', 0)
    .update({ email_resend_count: db.raw('email_resend_count - 1') });
}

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
  const placeholder =
    !configured ||
    configured === 'https://ticu-frontend.vercel.app' ||
    configured === 'https://ticu.vercel.app' ||
    configured === 'https://your-frontend.vercel.app';
  const local = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(configured);
  if (placeholder || (process.env.NODE_ENV === 'production' && local)) {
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

function pdfSafe(value) {
  return String(value == null ? '' : value)
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncatePdfText(text, font, size, maxWidth) {
  const value = pdfSafe(text);
  try {
    if (font.widthOfTextAtSize(value, size) <= maxWidth) return value;
    let low = 0;
    let high = value.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (font.widthOfTextAtSize(`${value.slice(0, mid)}...`, size) <= maxWidth) low = mid;
      else high = mid - 1;
    }
    return `${value.slice(0, Math.max(0, low))}...`;
  } catch {
    return value;
  }
}

/**
 * Build the itemized receipt PDF attached to buyer emails. Ebook PDFs are never
 * attached raw: each attached book copy is watermarked/encrypted and consumes
 * one of the purchase's download slots.
 */
async function buildReceiptAttachment({
  order,
  user,
  to,
  receipt,
  receiptDateValue,
  billedTo,
  paymentMethod,
}) {
  try {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const ink = rgb(0.08, 0.08, 0.09);
    const gray = rgb(0.35, 0.38, 0.42);
    const lineColor = rgb(0.85, 0.83, 0.78);
    const pageWidth = 595.28;
    const pageHeight = 841.89;
    let page = doc.addPage([pageWidth, pageHeight]);
    let y = pageHeight - 48;

    const newPage = () => {
      page = doc.addPage([pageWidth, pageHeight]);
      y = pageHeight - 48;
    };
    const ensureSpace = (height) => {
      if (y - height < 64) newPage();
    };
    const draw = (text, x, size = 9, isBold = false, color = ink) => {
      page.drawText(pdfSafe(text), {
        x,
        y,
        size,
        font: isBold ? bold : font,
        color,
      });
    };

    draw('TICU Online Store', 48, 18, true);
    y -= 16;
    draw('Team Impact Christian University', 48, 9, false, gray);
    y -= 26;
    draw(`Receipt for order #${order.id}`, 48, 14, true);
    y -= 17;
    if (receiptDateValue) {
      draw(receiptDateValue, 48, 9, false, gray);
      y -= 14;
    }
    y -= 6;
    draw(`Billed to: ${billedTo}`, 48, 9);
    y -= 13;
    draw(`Delivery email: ${to}`, 48, 9);
    y -= 13;
    draw(`Payment method: ${paymentMethod}`, 48, 9);
    y -= 22;

    draw('Book', 48, 9, true);
    draw('Qty', 372, 9, true);
    draw('Price', 410, 9, true);
    draw('Total', 500, 9, true);
    y -= 6;
    page.drawLine({
      start: { x: 48, y },
      end: { x: pageWidth - 48, y },
      thickness: 1,
      color: ink,
    });
    y -= 15;

    for (const row of receipt.rows) {
      ensureSpace(18);
      const title = truncatePdfText(row.title, font, 9, 310);
      draw(title, 48, 9);
      draw(String(row.quantity), 378, 9);
      draw(money(row.unit, receipt.currency), 410, 9);
      draw(money(row.lineTotal, receipt.currency), 500, 9);
      y -= 14;
    }

    ensureSpace(80);
    y -= 4;
    page.drawLine({
      start: { x: 48, y },
      end: { x: pageWidth - 48, y },
      thickness: 0.7,
      color: lineColor,
    });
    y -= 16;

    const summary = [
      ['Items total', money(receipt.itemsTotal, receipt.currency), false],
      ...(receipt.discountTotal > 0
        ? [['Discount', `-${money(receipt.discountTotal, receipt.currency)}`, false]]
        : []),
      ['Subtotal', money(receipt.subtotal, receipt.currency), false],
      ['Tax', money(receipt.tax, receipt.currency), false],
      ['Total paid', money(receipt.total, receipt.currency), true],
    ];
    for (const [label, value, strong] of summary) {
      ensureSpace(16);
      draw(label, 390, 9, strong, strong ? ink : gray);
      draw(value, 500, 9, strong);
      y -= 14;
    }

    y -= 14;
    draw('Download your books from My Purchases (1 download per purchase).', 48, 8, false, gray);
    y -= 12;
    draw('You can resend this email once. Each copy is watermarked and licensed to your account.', 48, 8, false, gray);

    doc.setTitle(`TICU receipt - order #${order.id}`);
    doc.setAuthor('TICU Online Store');
    doc.setSubject(`Receipt for order #${order.id}`);
    doc.setCreator('TICU Online Store');
    doc.setProducer('TICU Online Store');

    const bytes = await doc.save();
    return [
      {
        filename: `TICU-receipt-order-${order.id}.pdf`,
        content: Buffer.from(bytes),
        contentType: 'application/pdf',
      },
    ];
  } catch (error) {
    console.error(`[email] receipt PDF failed for order ${order?.id}:`, error.message);
    return [];
  }
}

/**
 * Build the protected ebook attachments for the delivery email. Every attached
 * copy is rendered with the buyer watermark. The email attachment is a delivery
 * copy and does NOT consume the one permitted website download.
 */
async function buildBookAttachments({ db, order, user, to, items, booksById }) {
  const attachments = [];
  const delivered = [];
  const skipped = [];
  if (!db) return { attachments, delivered, skipped };

  const maxTotalBytes = Number(process.env.EMAIL_MAX_ATTACHMENT_BYTES || 20 * 1024 * 1024);
  let totalBytes = 0;
  const seen = new Set();
  const buyerName =
    [user?.first_name, user?.last_name].filter(Boolean).join(' ') ||
    user?.username ||
    to;

  for (const item of items || []) {
    const bookId = Number(item.id);
    if (!Number.isFinite(bookId) || seen.has(bookId)) continue;
    seen.add(bookId);

    const book = booksById?.[bookId] || booksById?.[String(bookId)];
    if (!book) {
      skipped.push({ bookId, reason: 'missing-book' });
      continue;
    }
    const pdfPath = downloads.privatePdfPath(book);
    if (!pdfPath) {
      skipped.push({ bookId, reason: 'missing-file' });
      continue;
    }

    let license = await db('ticu_book_licenses')
      .where({ purchase_id: Number(order.id), book_id: bookId })
      .first();
    if (!license) {
      license = await licenses.ensureLicense(db, {
        userId: order.user_id,
        bookId,
        purchaseId: order.id,
      });
    }

    let protectedBytes;
    try {
      const source = fs.readFileSync(pdfPath);
      protectedBytes = await protectPdf(source, {
        buyerName,
        buyerEmail: to,
        purchaseId: order.id,
        bookTitle: book.name || item.title || 'TICU book',
        licenseId: license.id,
        copyLabel: 'Email delivery',
        maxDownloads: license.max_downloads,
        downloadedAt: new Date(),
      });
    } catch (error) {
      console.error(
        `[email] book PDF protection failed for order ${order?.id} book ${bookId}:`,
        error.message
      );
      skipped.push({ bookId, reason: 'protection-failed' });
      continue;
    }

    if (totalBytes + protectedBytes.length > maxTotalBytes) {
      skipped.push({ bookId, reason: 'email-size-limit' });
      continue;
    }

    totalBytes += protectedBytes.length;
    delivered.push({ licenseId: license.id, bookId });
    attachments.push({
      filename: safePdfName(book.name || item.title),
      content: protectedBytes,
      contentType: 'application/pdf',
    });
  }

  return { attachments, delivered, skipped };
}

async function sendPurchaseEmail({ db, order, user, items, booksById }) {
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
  const receiptDateValue = receiptDate(order);
  const billedTo =
    [user?.first_name, user?.last_name].filter(Boolean).join(' ') ||
    user?.username ||
    user?.email ||
    to;
  const paymentMethod = order?.payment_method
    ? String(order.payment_method).replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
    : 'PayFast';
  const receiptAttachments = await buildReceiptAttachment({
    order,
    user,
    to,
    receipt,
    receiptDateValue,
    billedTo,
    paymentMethod,
  });
  const {
    attachments: bookAttachments,
    delivered,
    skipped,
  } = await buildBookAttachments({ db, order, user, to, items, booksById });
  const attachments = [...receiptAttachments, ...bookAttachments];
  const uniqueBookCount = new Set(
    (items || []).map((item) => Number(item.id)).filter((id) => Number.isFinite(id))
  ).size;
  const allBooksAttached =
    bookAttachments.length > 0 && bookAttachments.length === uniqueBookCount;

  const attachedLines = [];
  if (allBooksAttached) {
    attachedLines.push('PDF copies of your books are attached.');
  } else if (bookAttachments.length > 0) {
    attachedLines.push('PDF copies of the books still available on your account are attached.');
  } else {
    attachedLines.push('Your books are available to read online or download from My Purchases.');
  }
  if (receiptAttachments.length > 0) {
    attachedLines.push(
      bookAttachments.length > 0
        ? 'Your itemized receipt PDF is also attached.'
        : 'Your itemized receipt PDF is attached.'
    );
  }

  const text = [
    'Your books are ready to read online or download.',
    '',
    ...attachedLines,
    '',
    'You can also read your books online anytime from our site. Just click the link below, sign in, and open any book from your purchases:',
    '',
    `Open My Purchases: ${url}`,
    '',
    "Need another copy? Downloads are limited to one per book, and you can resend this email one more time from My Purchases. Reading online is always available, with no limit.",
    '',
    'Your download links are tied to your TICU account.',
    '',
    '© 2026 TICU Online Store. All rights reserved. This book is licensed for your personal use only. Reproducing, sharing, or distributing it without written permission is prohibited.',
  ].join('\n');

  const attachedHtml = attachedLines
    .map(
      (line) =>
        `<p style="font-size:14px;line-height:1.6;margin:10px 0;">${escapeHtml(line)}</p>`
    )
    .join('');

  const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;color:#111827;max-width:640px;margin:0 auto;">
      <div style="border-bottom:3px solid #111827;padding-bottom:12px;margin-bottom:18px;">
        <div style="font-size:22px;font-weight:700;letter-spacing:.02em;">TICU Online Store</div>
        <div style="font-size:12px;color:#4b5563;margin-top:4px;">Team Impact Christian University</div>
      </div>

      <h1 style="font-size:20px;line-height:1.3;margin:0 0 14px;">Your books are ready to read online or download</h1>
      ${attachedHtml}
      <p style="font-size:14px;line-height:1.6;margin:14px 0;">You can also read your books online anytime from our site. Just click the link below, sign in, and open any book from your purchases:</p>
      <p style="margin:20px 0;"><a href="${escapeHtml(url)}" style="display:inline-block;background:#0369a1;color:#ffffff;text-decoration:none;font-weight:700;padding:11px 18px;border-radius:6px;">Open My Purchases</a></p>
      <p style="font-size:14px;line-height:1.6;margin:14px 0;">Need another copy? Downloads are limited to one per book, and you can resend this email one more time from My Purchases. Reading online is always available, with no limit.</p>
      <p style="font-size:13px;line-height:1.6;margin:14px 0;">Your download links are tied to your TICU account.</p>
      <p style="font-size:11px;line-height:1.6;color:#6b7280;margin-top:22px;border-top:1px solid #e5e7eb;padding-top:12px;">© 2026 TICU Online Store. All rights reserved. This book is licensed for your personal use only. Reproducing, sharing, or distributing it without written permission is prohibited.</p>
    </div>
  `;

  try {
    await transport.sendMail({
      from,
      to,
      subject: 'Your books are ready to read online or download',
      text,
      html,
      attachments,
    });
    for (const item of delivered) {
      await licenses.logAttempt(db, {
        licenseId: item.licenseId,
        userId: order.user_id,
        bookId: item.bookId,
        purchaseId: order.id,
        action: 'email_delivery',
        success: true,
      });
    }
    console.log(
      `[email] purchase email sent for order ${order?.id} to ${to} (${bookAttachments.length} book attachment(s), ${receiptAttachments.length} receipt attachment(s), ${skipped.length} skipped)`
    );
    return {
      sent: true,
      to,
      attachments: attachments.length,
      booksAttached: bookAttachments.length,
      skipped: skipped.length,
    };
  } catch (error) {
    console.error(`[email] send failed for order ${order?.id}:`, error.message);
    for (const item of delivered) {
      await licenses.logAttempt(db, {
        licenseId: item.licenseId,
        userId: order.user_id,
        bookId: item.bookId,
        purchaseId: order.id,
        action: 'email_delivery',
        success: false,
        reason: 'EMAIL_SEND_FAILED',
      });
    }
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

module.exports = {
  EMAIL_RESEND_LIMIT,
  claimEmailResend,
  releaseEmailResend,
  sendPurchaseEmail,
  sendAdminPurchaseNotification,
  buildReceiptAttachment,
  buildBookAttachments,
  isConfigured,
};
