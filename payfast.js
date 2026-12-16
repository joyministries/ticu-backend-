/**
 * PayFast custom payment integration.
 *
 * Ported from the financial-system project so both stores sign and verify
 * PayFast payloads identically.
 *
 * Flow:
 *   1. POST /api/payments/payfast/initiate creates the hidden form fields
 *      (including the MD5 signature) for an existing pending order.
 *   2. The storefront auto-submits that form to PayFast.
 *   3. PayFast redirects the browser to /api/payments/payfast/return or
 *      /cancel and sends the authoritative ITN to /notify.
 *
 * Signature rules (PayFast docs):
 *   - use PAYFAST_FIELD_ORDER for an outgoing form, NOT alphabetical order;
 *     PayFast hashes the submitted fields in order
 *   - trim values and drop empty ones
 *   - encode like PHP urlencode(): spaces become "+", "~" becomes "%7E",
 *     percent escapes use uppercase hex
 *   - append "&passphrase=<encoded>" when a passphrase is configured
 *   - MD5, lowercase hex
 */
const crypto = require('crypto');

const SANDBOX_PROCESS = 'https://sandbox.payfast.co.za/eng/process';
const SANDBOX_VALIDATE = 'https://sandbox.payfast.co.za/eng/query/validate';
const LIVE_PROCESS = 'https://www.payfast.co.za/eng/process';
const LIVE_VALIDATE = 'https://www.payfast.co.za/eng/query/validate';

// Documented custom-integration field order.
const PAYFAST_FIELD_ORDER = [
  'merchant_id',
  'merchant_key',
  'return_url',
  'cancel_url',
  'notify_url',
  'name_first',
  'name_last',
  'email_address',
  'cell_number',
  'm_payment_id',
  'amount',
  'item_name',
  'item_description',
  'custom_int1',
  'custom_int2',
  'custom_int3',
  'custom_int4',
  'custom_int5',
  'custom_str1',
  'custom_str2',
  'custom_str3',
  'custom_str4',
  'custom_str5',
  'email_confirmation',
  'confirmation_address',
  'payment_method',
];

// Keep in sync with TICU-FRONTEND/src/lib/data.ts RATES.
const RATES = {
  USD: 1,
  KES: 129,
  ZAR: 18.2,
  NGN: 1500,
  GHS: 15.5,
  EGP: 30.9,
  MAD: 10.1,
  TND: 3.1,
  XOF: 605,
  XAF: 605,
  EUR: 0.92,
  GBP: 0.79,
};

function mode() {
  const configured = String(process.env.PAYFAST_MODE || '').toLowerCase();
  if (configured === 'live' || configured === 'production') return 'live';
  if (configured === 'sandbox' || configured === 'test') return 'sandbox';
  // Safer default when PAYFAST_MODE is absent.
  return String(process.env.PAYFAST_SANDBOX || '').toLowerCase() === 'false' ? 'live' : 'sandbox';
}

function processUrl() {
  return mode() === 'live' ? LIVE_PROCESS : SANDBOX_PROCESS;
}

function validateUrl() {
  return mode() === 'live' ? LIVE_VALIDATE : SANDBOX_VALIDATE;
}

function merchantId() {
  return (process.env.PAYFAST_MERCHANT_ID || '').trim();
}

function merchantKey() {
  return (process.env.PAYFAST_MERCHANT_KEY || '').trim();
}

function passphrase() {
  return (process.env.PAYFAST_PASSPHRASE || '').trim();
}

function isConfigured() {
  return Boolean(merchantId() && merchantKey());
}

/** PHP urlencode() compatible encoding — required for PayFast's MD5. */
function phpUrlencode(value) {
  return encodeURIComponent(String(value))
    // encodeURIComponent leaves these unescaped; PHP urlencode() encodes them.
    .replace(/[!'()*~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%20/g, '+');
}

/**
 * MD5 signature over `params` in their insertion order.
 * For an outgoing form pass the object built in PAYFAST_FIELD_ORDER; for an
 * ITN pass the fields in the order PayFast sent them.
 */
function generateSignature(params, passPhrase = passphrase()) {
  const items = Object.entries(params)
    .filter(([, value]) => value !== null && value !== undefined && String(value).trim() !== '')
    .map(([key, value]) => `${phpUrlencode(key)}=${phpUrlencode(String(value).trim())}`);
  let query = items.join('&');
  if (passPhrase) query += `&passphrase=${phpUrlencode(passPhrase.trim())}`;
  return crypto.createHash('md5').update(query).digest('hex');
}

function verifySignature(params, signature, passPhrase = passphrase()) {
  if (!signature) return false;
  const expected = generateSignature(params, passPhrase);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signature).toLowerCase(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Parse an incoming ITN body into ordered [key, value] pairs.
 *
 * Incoming ITNs are signed differently from outgoing checkout forms: PayFast
 * signs every field in the order received, including empty optional fields
 * (e.g. `custom_str1=`), and stops at the `signature` field. Outgoing forms
 * trim/drop empty values, so `generateSignature` must not be reused for ITNs.
 */
function parseItnFields(rawBody) {
  if (typeof rawBody !== 'string') return null;
  const body = rawBody.replace(/^\?/, '');
  if (!body) return [];
  const pairs = [];
  for (const part of body.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    const rawValue = eq === -1 ? '' : part.slice(eq + 1);
    let key;
    let value;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      value = decodeURIComponent(rawValue.replace(/\+/g, ' '));
    } catch {
      return null;
    }
    if (key === 'signature') break;
    pairs.push([key, value]);
  }
  return pairs;
}

/** Build the exact parameter string PayFast signed for an incoming ITN. */
function itnParamString(rawBody) {
  const pairs = parseItnFields(rawBody);
  if (!pairs) return null;
  return pairs.map(([key, value]) => `${key}=${phpUrlencode(value)}`).join('&');
}

function verifyItnSignature(rawBody, signature, passPhrase = passphrase()) {
  if (!signature) return false;
  const paramString = itnParamString(rawBody);
  if (paramString == null) return false;
  let query = paramString;
  if (passPhrase) query += `&passphrase=${phpUrlencode(passPhrase.trim())}`;
  const expected = crypto.createHash('md5').update(query).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signature).toLowerCase(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function backendUrl() {
  return (process.env.BACKEND_URL || 'http://localhost:3002').replace(/\/+$/, '');
}

function frontendUrl() {
  const configured = (process.env.FRONTEND_URL || '').replace(/\/+$/, '');
  // Production was provisioned with the old dead domain. Keep the storefront
  // on the canonical host even if that stale value is still in Vercel's env.
  if (
    !configured ||
    configured === 'https://ticu-frontend.vercel.app' ||
    configured === 'https://ticu.vercel.app'
  ) {
    return 'https://www.ticuonlinestore.com';
  }
  return configured;
}

function resolveReturnUrl(explicit) {
  return explicit || process.env.PAYFAST_RETURN_URL || `${backendUrl()}/api/payments/payfast/return`;
}

function resolveCancelUrl(explicit) {
  return explicit || process.env.PAYFAST_CANCEL_URL || `${backendUrl()}/api/payments/payfast/cancel`;
}

function resolveNotifyUrl(explicit) {
  return explicit || process.env.PAYFAST_NOTIFY_URL || `${backendUrl()}/api/payments/payfast/notify`;
}

/**
 * Build the hidden form fields for PayFast. Returns the object in the
 * documented order with `signature` appended, so posting
 * Object.entries(fields) as inputs signs the same string.
 */
function buildFormData({
  orderId,
  amount,
  itemName,
  itemDescription = '',
  nameFirst = 'Customer',
  nameLast = '',
  email = '',
  returnUrl,
  cancelUrl,
  notifyUrl,
} = {}) {
  const fields = {
    merchant_id: merchantId(),
    merchant_key: merchantKey(),
    return_url: resolveReturnUrl(returnUrl),
    cancel_url: resolveCancelUrl(cancelUrl),
    notify_url: resolveNotifyUrl(notifyUrl),
    name_first: String(nameFirst || 'Customer').trim(),
    name_last: String(nameLast || '').trim(),
    email_address: String(email || '').trim(),
    m_payment_id: String(orderId),
    amount: Number(amount).toFixed(2),
    item_name: String(itemName || '').trim(),
    item_description: String(itemDescription || '').trim(),
  };
  fields.signature = generateSignature(fields);
  return fields;
}

/** Convert an amount in `currency` to the ZAR amount PayFast charges. */
function toZar(amount, currency) {
  const code = String(currency || 'USD').toUpperCase();
  const rate = RATES[code] || 1;
  return Number(((Number(amount) / rate) * RATES.ZAR).toFixed(2));
}

/**
 * ZAR amount for an order. New orders store price_usd per line, which keeps
 * the conversion exact even when the order was placed in a rounded local
 * currency. Older orders fall back to converting the stored total.
 */
function orderAmountZar(order, items) {
  const lines = Array.isArray(items) ? items : [];
  if (lines.some((item) => item && item.price_usd != null)) {
    const usd = lines.reduce(
      (sum, item) => sum + Number(item.price_usd || 0) * (Number(item.quantity) || 1),
      0
    );
    return Number((usd * RATES.ZAR).toFixed(2));
  }
  return toZar(order?.total, order?.currency);
}

/**
 * Authoritative server-side ITN validation: re-submit the payload to
 * PayFast's /eng/query/validate endpoint and require a "VALID" response.
 */
async function validateItnWithPayfast(payload) {
  const url = validateUrl();
  const body =
    typeof payload === 'string'
      ? payload
      : new URLSearchParams(payload || {}).toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: controller.signal,
    });
    const text = (await response.text()).trim();
    if (!response.ok) {
      // Transient upstream failures should make PayFast retry the ITN (500),
      // not permanently reject a real payment with a 200.
      if (response.status >= 500 || response.status === 429) {
        throw new Error(`PayFast ITN validation HTTP ${response.status}`);
      }
      console.warn(`PayFast ITN validation returned HTTP ${response.status}`);
      return false;
    }
    return text.toUpperCase().startsWith('VALID');
  } catch (error) {
    console.warn('PayFast ITN validation request failed:', error.message);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  PAYFAST_FIELD_ORDER,
  RATES,
  mode,
  processUrl,
  validateUrl,
  isConfigured,
  phpUrlencode,
  generateSignature,
  verifySignature,
  itnParamString,
  verifyItnSignature,
  buildFormData,
  toZar,
  orderAmountZar,
  validateItnWithPayfast,
  frontendUrl,
  backendUrl,
};
