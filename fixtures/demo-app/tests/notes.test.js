import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNotesApp } from '../src/app.js';

async function withServer(fn) {
  const server = createNotesApp();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('creates a note', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/notes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Buy milk' }),
    });
    assert.equal(res.status, 201);
    const note = await res.json();
    assert.ok(note.id.startsWith('note_'));
    assert.equal(note.title, 'Buy milk');
  });
});

test('rejects an empty title', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/notes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '   ' }),
    });
    assert.equal(res.status, 422);
    const body = await res.json();
    assert.equal(body.error, 'validation_error');
  });
});

test('lists notes as JSON', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/notes`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), []);
  });
});

test('returns 404 for an unknown note', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/notes/note_missing`, { method: 'DELETE' });
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error, 'not_found');
  });
});
