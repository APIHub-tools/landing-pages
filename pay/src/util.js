// Small helpers shared by the routes.

// Headers for every page that shows order data.
export const PRIVATE = {
  'cache-control': 'no-store',
  'x-robots-tag': 'noindex',
  'referrer-policy': 'no-referrer',
};

export const json = (data, status = 200, headers = {}) =>
  Response.json(data, { status, headers: { 'cache-control': 'no-store', ...headers } });

export const text = (body, status, headers = {}) =>
  new Response(body, { status, headers: { ...PRIVATE, 'content-type': 'text/plain; charset=utf-8', ...headers } });

export async function sha256(value) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

export const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

export const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Agorot → "9.99".
export const shekels = (agorot) => (agorot / 100).toFixed(2);
