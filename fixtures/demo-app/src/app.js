import http from 'node:http';
import { randomUUID } from 'node:crypto';

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        reject(new Error('payload_too_large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

export function createNotesApp(seed = []) {
  const notes = new Map();
  for (const note of seed) notes.set(note.id, note);

  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const path = url.pathname;

    if (req.method === 'GET' && path === '/health') {
      return sendJson(res, 200, { status: 'ok' });
    }

    if (req.method === 'GET' && path === '/notes') {
      const list = [...notes.values()].sort((a, b) =>
        b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id),
      );
      return sendJson(res, 200, list);
    }

    if (req.method === 'POST' && path === '/notes') {
      let body;
      try {
        body = await readJson(req);
      } catch (error) {
        if (error.message === 'payload_too_large') {
          return sendJson(res, 413, { error: 'payload_too_large', message: 'Request body is too large' });
        }
        return sendJson(res, 400, { error: 'invalid_json', message: 'Request body must be valid JSON' });
      }
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      if (!title) {
        return sendJson(res, 422, { error: 'validation_error', message: 'title is required' });
      }
      const note = {
        id: `note_${randomUUID().slice(0, 8)}`,
        title,
        body: typeof body.body === 'string' ? body.body : '',
        created_at: new Date().toISOString(),
      };
      notes.set(note.id, note);
      return sendJson(res, 201, note);
    }

    const match = path.match(/^\/notes\/([^/]+)$/);
    if (match) {
      const id = decodeURIComponent(match[1]);
      if (req.method === 'GET') {
        const note = notes.get(id);
        if (!note) return sendJson(res, 404, { error: 'not_found', message: 'note not found' });
        return sendJson(res, 200, note);
      }
      if (req.method === 'DELETE') {
        if (!notes.has(id)) {
          return sendJson(res, 404, { error: 'not_found', message: 'note not found' });
        }
        notes.delete(id);
        res.writeHead(204);
        return res.end();
      }
    }

    return sendJson(res, 404, { error: 'not_found', message: 'route not found' });
  });
}
