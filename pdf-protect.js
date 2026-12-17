/**
 * Per-buyer PDF protection.
 *
 * Each delivered copy is rebuilt into a fresh PDF to drop the original
 * metadata/attachments/forms, flattened, stamped with a visible + invisible
 * per-buyer watermark, and encrypted with AES-256 and view-only permissions.
 *
 * NOTE: PDF permission flags can be bypassed by determined users using tools
 * that ignore permissions or re-render pages. The unique watermark + license
 * record are the main traceability and deterrent protections.
 */
const crypto = require('crypto');
const { PDFDocument, StandardFonts, rgb, degrees } = require('@cantoo/pdf-lib');

let fallbackOwnerPassword = null;

/**
 * Strong owner password derived from a server-side secret. It is never sent to
 * the client. The buyer does not need a password to open the file because the
 * user password is intentionally empty; the owner password only controls
 * permissions/editing.
 */
function ownerPassword() {
  const configured =
    process.env.PDF_OWNER_PASSWORD ||
    process.env.DOWNLOAD_SECRET ||
    process.env.PAYFAST_PASSPHRASE;
  if (configured) {
    return crypto.createHash('sha256').update(`ticu-pdf-owner-v1:${configured}`).digest('hex');
  }
  if (!fallbackOwnerPassword) {
    fallbackOwnerPassword = crypto.randomBytes(32).toString('hex');
  }
  return fallbackOwnerPassword;
}

function sanitize(value) {
  return String(value == null ? '' : value)
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/[\u00A0\u2007\u202F]/g, ' ')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateToWidth(text, font, size, maxWidth) {
  const value = String(text || '');
  try {
    if (font.widthOfTextAtSize(value, size) <= maxWidth) return value;
    let low = 0;
    let high = value.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      const candidate = `${value.slice(0, mid)}...`;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) low = mid;
      else high = mid - 1;
    }
    return `${value.slice(0, Math.max(0, low))}...`;
  } catch {
    return value;
  }
}

async function protectPdf(inputBytes, options = {}) {
  const buyerName = sanitize(options.buyerName).slice(0, 80) || 'TICU customer';
  const buyerEmail = sanitize(options.buyerEmail).slice(0, 120);
  const purchaseId =
    options.purchaseId == null ? '' : String(options.purchaseId);
  const bookTitle = sanitize(options.bookTitle).slice(0, 120) || 'TICU book';
  const licenseId = sanitize(options.licenseId).slice(0, 80);
  const downloadNumber = Number(options.downloadNumber) || 0;
  const maxDownloads = Number(options.maxDownloads) || 1;
  const copyLabel =
    sanitize(options.copyLabel).slice(0, 40) ||
    `Copy ${downloadNumber}/${maxDownloads}`;
  const downloadedAt = options.downloadedAt ? new Date(options.downloadedAt) : new Date();
  const stamp = Number.isNaN(downloadedAt.getTime())
    ? new Date().toISOString()
    : downloadedAt.toISOString();

  const source = await PDFDocument.load(inputBytes, {
    ignoreEncryption: true,
    updateMetadata: false,
  });

  // Flatten interactive forms before copying so fields are no longer editable.
  try {
    const form = source.getForm();
    if (form.getFields().length > 0) form.flatten();
  } catch (_) {
    // No form / XFA-only document: nothing to flatten.
  }

  // Rebuild into a clean document: this drops the source catalog metadata,
  // attachments, outlines and layers that we do not explicitly copy.
  const doc = await PDFDocument.create();
  const copiedPages = await doc.copyPages(source, source.getPageIndices());
  for (const page of copiedPages) doc.addPage(page);

  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  const licenseLine = [
    `Licensed to ${buyerName}${buyerEmail ? ` <${buyerEmail}>` : ''}`,
    `Purchase #${purchaseId}`,
    copyLabel,
    licenseId ? `License ${licenseId}` : null,
    stamp,
  ]
    .filter(Boolean)
    .join(' | ');

  const diagonalBase = `${buyerEmail || buyerName} | Purchase #${purchaseId}`;

  for (const page of doc.getPages()) {
    const { width, height } = page.getSize();

    const wmSize = Math.min(34, Math.max(18, width / 26));
    const diagonal = truncateToWidth(diagonalBase, bold, wmSize, width * 0.8);
    const wmWidth = bold.widthOfTextAtSize(diagonal, wmSize);
    page.drawText(diagonal, {
      x: Math.max(24, width / 2 - wmWidth * 0.35),
      y: height * 0.42,
      size: wmSize,
      font: bold,
      color: rgb(0.16, 0.23, 0.34),
      opacity: 0.1,
      rotate: degrees(32),
    });

    page.drawRectangle({
      x: 0,
      y: 0,
      width,
      height: 20,
      color: rgb(0.97, 0.97, 0.96),
      opacity: 0.72,
    });
    const footer = truncateToWidth(licenseLine, font, 7, width - 32);
    page.drawText(footer, {
      x: 16,
      y: 6.5,
      size: 7,
      font,
      color: rgb(0.22, 0.24, 0.28),
      opacity: 0.92,
    });

    // Invisible trace marker (also carried in the PDF metadata).
    page.drawText(`TICU-LICENSE:${licenseId}|${buyerEmail}|${purchaseId}|${stamp}`, {
      x: 1,
      y: 1,
      size: 1,
      font,
      color: rgb(1, 1, 1),
      opacity: 0,
    });
  }

  doc.setTitle(`${bookTitle} - licensed to ${buyerEmail || buyerName}`);
  doc.setAuthor(buyerName);
  doc.setSubject(`TICU purchase #${purchaseId} - license ${licenseId}`);
  doc.setKeywords([`license:${licenseId}`, `purchase:${purchaseId}`, `buyer:${buyerEmail}`]);
  doc.setCreator('TICU Online Store');
  doc.setProducer('TICU Online Store');

  doc.encrypt({
    ownerPassword: ownerPassword(),
    userPassword: '',
    algorithm: 'AES-256',
    permissions: {
      printing: false,
      modifying: false,
      copying: false,
      annotating: false,
      fillingForms: false,
      contentAccessibility: false,
      documentAssembly: false,
    },
  });

  const bytes = await doc.save({ useObjectStreams: false });
  return Buffer.from(bytes);
}

module.exports = {
  protectPdf,
};
