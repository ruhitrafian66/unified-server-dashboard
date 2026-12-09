/**
 * The library routes against a throw-away LIBRARY_PATH and a mock qBittorrent.
 * These endpoints delete files, so every rule that decides what may be removed
 * is exercised here on a temp folder.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

let tmp;
let lib;
let api;
let appServer;
let qbServer;
const qb = { up: true, torrents: [], deleted: [] };

const listen = (server) => new Promise((resolve) => {
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});

const put = async (rel, content = 'x') => {
  const abs = path.join(lib, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
};
const exists = (rel) => fs.access(path.join(lib, rel)).then(() => true, () => false);
const idOf = (name) => Buffer.from(name, 'utf8').toString('base64url');
const scan = async () => (await fetch(`${api}/?refresh=1`)).json();
const call = (method, url) => fetch(`${api}${url}`, { method });

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dash-library-'));
  lib = path.join(tmp, 'library');
  await fs.mkdir(lib);

  qbServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (!qb.up) { res.writeHead(500); return res.end('down'); }
      if (req.url.startsWith('/api/v2/auth/login')) {
        res.writeHead(200, { 'Set-Cookie': 'SID=test; path=/' });
        return res.end('Ok.');
      }
      if (req.url.startsWith('/api/v2/torrents/info')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(qb.torrents));
      }
      if (req.url.startsWith('/api/v2/torrents/delete')) {
        qb.deleted.push(Object.fromEntries(new URLSearchParams(body)));
        return res.end('');
      }
      res.writeHead(404);
      res.end();
    });
  });
  const qbPort = await listen(qbServer);

  // The modules read these when they are first imported.
  process.env.LIBRARY_PATH = lib;
  process.env.DATA_DIR = path.join(tmp, 'data');
  process.env.QBITTORRENT_URL = `http://127.0.0.1:${qbPort}`;
  delete process.env.TMDB_API_KEY;

  const { default: express } = await import('express');
  const { default: libraryRoutes } = await import('../routes/library.js');
  const app = express();
  app.use('/api/library', libraryRoutes);
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message }));
  appServer = http.createServer(app);
  api = `http://127.0.0.1:${await listen(appServer)}/api/library`;
});

after(async () => {
  appServer.closeAllConnections();
  qbServer.closeAllConnections();
  await Promise.all([appServer, qbServer].map((s) => new Promise((r) => s.close(r))));
  await fs.rm(tmp, { recursive: true, force: true });
});

beforeEach(async () => {
  qb.up = true;
  qb.torrents = [];
  qb.deleted = [];
  for (const name of await fs.readdir(lib)) await fs.rm(path.join(lib, name), { recursive: true, force: true });
});

test('a single-file movie owns the subtitles beside it, and deleting it removes them', async () => {
  const film = 'The.Odyssey.2026.2160p.Remux.HEVC-GRP';
  await put(`${film}.mkv`, 'video');
  await put(`${film}.en.srt`, 'subs');
  await put(`${film}.es.srt`, 'subs');
  await put('Other.Film.2025.1080p.WEB.mkv', 'video');

  const before = await scan();
  assert.equal(before.items.length, 2);
  const item = before.items.find((i) => i.name === `${film}.mkv`);
  assert.equal(item.kind, 'movie');
  assert.deepEqual(item.sidecars.sort(), [`${film}.en.srt`, `${film}.es.srt`]);
  assert.equal(item.fileCount, 3);
  assert.equal(item.subtitles, 2);
  assert.equal(before.junk.count, 0);

  const res = await call('DELETE', `/items/${idOf(`${film}.mkv`)}`);
  assert.equal(res.status, 200);
  assert.equal(await exists(`${film}.mkv`), false);
  assert.equal(await exists(`${film}.en.srt`), false);
  assert.equal(await exists(`${film}.es.srt`), false);
  assert.equal(await exists('Other.Film.2025.1080p.WEB.mkv'), true);
});

test('a subtitle whose video is gone is junk, and cleanup removes it', async () => {
  await put('Gone.Film.2025.2160p.WEB.en.srt', 'subs');
  await put('Kept.Film.2025.1080p.WEB.mkv', 'video');

  const data = await scan();
  assert.deepEqual(data.items.map((i) => i.name), ['Kept.Film.2025.1080p.WEB.mkv']);
  assert.equal(data.junk.count, 1);
  assert.equal(data.junk.items[0].reason, 'Subtitle file without its video');

  const res = await (await call('POST', '/cleanup')).json();
  assert.equal(res.removed, 1);
  assert.equal(await exists('Gone.Film.2025.2160p.WEB.en.srt'), false);
  assert.equal(await exists('Kept.Film.2025.1080p.WEB.mkv'), true);
});

test('cleanup removes every junk file, not just the 200 that are listed', async () => {
  const show = 'Show.S01.1080p.WEB.x264-GRP';
  await put(`${show}/Show.S01E01.mkv`, 'video');
  await Promise.all(Array.from({ length: 250 }, (_, i) => put(`${show}/._junk${i}`, 'm')));

  const data = await scan();
  assert.equal(data.junk.count, 250);
  assert.equal(data.junk.items.length, 200);

  const res = await (await call('POST', '/cleanup')).json();
  assert.equal(res.removed, 250);
  assert.deepEqual(await fs.readdir(path.join(lib, show)), ['Show.S01E01.mkv']);
});

test('a personal folder with a year in its name is read-only and untouched by cleanup', async () => {
  await put('Taxes 2023/return.pdf', 'pdf');
  await put('Taxes 2023/.DS_Store', 'meta');

  const data = await scan();
  const item = data.items.find((i) => i.name === 'Taxes 2023');
  assert.equal(item.kind, 'other');
  assert.equal(item.deletable, false);
  assert.equal(data.junk.count, 0);

  assert.equal((await call('DELETE', `/items/${idOf('Taxes 2023')}`)).status, 403);
  await call('POST', '/cleanup');
  assert.equal(await exists('Taxes 2023/return.pdf'), true);
  assert.equal(await exists('Taxes 2023/.DS_Store'), true);
});

test('an empty folder is junk only while qBittorrent can confirm no torrent owns it', async () => {
  await fs.mkdir(path.join(lib, 'Empty.Release.2024.1080p.WEB'));

  qb.up = false;
  const offline = await scan();
  assert.equal(offline.torrentsAvailable, false);
  assert.equal(offline.junk.count, 0);
  await call('POST', '/cleanup');
  assert.equal(await exists('Empty.Release.2024.1080p.WEB'), true);

  qb.up = true;
  const online = await scan();
  assert.equal(online.junk.count, 1);
  assert.equal(online.junk.items[0].reason, 'Empty folder');
  await call('POST', '/cleanup');
  assert.equal(await exists('Empty.Release.2024.1080p.WEB'), false);
});

test('two seasons of a show are not flagged; two copies of a film are', async () => {
  await put('Show.S01.1080p.WEB/Show.S01E01.mkv', 'video');
  await put('Show.S02.1080p.WEB/Show.S02E01.mkv', 'video');
  await put('Film.2020.1080p.BluRay.mkv', 'video');
  await put('Film.2020.2160p.WEB-DL.mkv', 'video');

  const data = await scan();
  const dup = Object.fromEntries(data.items.map((i) => [i.name, i.duplicateOf.length]));
  assert.deepEqual(dup, {
    'Show.S01.1080p.WEB': 0,
    'Show.S02.1080p.WEB': 0,
    'Film.2020.1080p.BluRay.mkv': 1,
    'Film.2020.2160p.WEB-DL.mkv': 1,
  });
});

test('deleting an item with a torrent removes the torrent from qBittorrent first', async () => {
  const name = 'Film.2024.1080p.WEB.x264-GRP';
  await put(`${name}/Film.2024.mkv`, 'video');
  qb.torrents = [{ hash: 'abc123', save_path: '/downloads', content_path: `/downloads/${name}`, state: 'stoppedUP', progress: 1 }];

  const data = await scan();
  assert.equal(data.items[0].torrent.hash, 'abc123');

  const res = await call('DELETE', `/items/${idOf(name)}`);
  assert.equal(res.status, 200);
  assert.deepEqual(qb.deleted, [{ hashes: 'abc123', deleteFiles: 'true' }]);
  assert.equal(await exists(name), false);
});
