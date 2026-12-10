// The pages this server serves itself: plain files under one folder. Only known kinds of file,
// never a dotfile, never anything outside the folder.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

// Answers what to send for a path: { file, type, size, modified }, { folder: true } for a folder asked
// without its slash, or null when the folder holds no such page.
export function siteFiles(dir) {
  const root = path.resolve(dir);
  return async function find(pathname) {
    let name;
    try {
      name = decodeURIComponent(pathname);
    } catch {
      return null;
    }
    // A part that starts with a dot is a dotfile or a step out of the folder ("..").
    if (name.includes('\0') || name.split('/').some((part) => part.startsWith('.'))) return null;
    let file = path.join(root, name);
    let info = await stat(file).catch(() => null);
    if (info?.isDirectory()) {
      if (!name.endsWith('/')) return { folder: true };
      file = path.join(file, 'index.html');
      info = await stat(file).catch(() => null);
    }
    const type = TYPES[path.extname(file).toLowerCase()];
    return info?.isFile() && type ? { file, type, size: info.size, modified: info.mtime } : null;
  };
}

// Sends a file found above. Browsers ask again each time (no-cache) and get "not modified" for a page
// that did not change, so an edited page shows at once.
export function sendFile(req, res, { file, type, size, modified }) {
  const headers = { 'content-type': type, 'last-modified': modified.toUTCString(), 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' };
  if (type.startsWith('text/html')) headers['x-frame-options'] = 'DENY';
  // Only the very same version counts as not modified: after going back to an earlier commit a file carries its
  // earlier time, and a browser that holds the later version must get the page again.
  if (Date.parse(req.headers['if-modified-since'] ?? '') === Math.floor(modified.getTime() / 1000) * 1000) return res.writeHead(304, headers).end();
  res.writeHead(200, { ...headers, 'content-length': size });
  if (req.method === 'HEAD') return res.end();
  pipeline(createReadStream(file), res, () => {}); // the file is closed also when the visitor leaves half way
}
