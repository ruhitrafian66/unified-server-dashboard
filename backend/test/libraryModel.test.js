import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, matchSidecars, markDuplicates } from '../lib/libraryModel.js';

const GB = 1024 ** 3;
const video = (rel, size = 2 * GB) => ({ rel, size });

test('matchSidecars ties subtitles and artwork to the video they are named after', () => {
  const film = 'The.Odyssey.2026.2160p.Remux-GRP';
  const owners = matchSidecars([
    `${film}.mkv`, `${film}.en.srt`, `${film}.en.sdh.srt`, `${film}.nfo`,
    'Other.Film.2025.1080p.mkv', 'Unrelated.2024.en.srt', 'notes.txt',
  ]);
  assert.equal(owners.get(`${film}.en.srt`), `${film}.mkv`);
  assert.equal(owners.get(`${film}.en.sdh.srt`), `${film}.mkv`);
  assert.equal(owners.get(`${film}.nfo`), `${film}.mkv`);
  assert.equal(owners.has('Unrelated.2024.en.srt'), false);
  assert.equal(owners.has('notes.txt'), false);
  assert.equal(owners.has('Other.Film.2025.1080p.mkv'), false);
});

test('matchSidecars prefers the longest matching video name', () => {
  const owners = matchSidecars(['Film.mkv', 'Film.2.mkv', 'Film.2.en.srt', 'Film.en.srt']);
  assert.equal(owners.get('Film.2.en.srt'), 'Film.2.mkv');
  assert.equal(owners.get('Film.en.srt'), 'Film.mkv');
});

test('a folder without video is a leftover only when its name is clearly a release', () => {
  const docs = [{ rel: 'return.pdf', size: 1000 }];
  assert.equal(classify('Taxes 2023', docs, null).kind, 'other');
  assert.equal(classify('PS5 captures', docs, null).kind, 'other');
  assert.equal(classify('Docs2', docs, null).kind, 'other');
  assert.equal(classify('Film.2026.1080p.WEB-DL.x264-GRP', docs, null).kind, 'leftover');
  // With a torrent it is tracked by qBittorrent, not a leftover.
  assert.equal(classify('Film.2026.1080p.WEB-DL.x264-GRP', docs, { hash: 'abc' }).kind, 'other');
});

test('classify recognises movies and folds episodes into seasons', () => {
  const movie = classify('Feed.2026.1080p.WEB.H264-GRP.mp4', [video('Feed.2026.1080p.WEB.H264-GRP.mp4')], null);
  assert.equal(movie.kind, 'movie');
  assert.equal(movie.year, 2026);

  const show = classify('Trying.S02.1080p.WEBRip.x265-GRP', [
    video('Trying.S02E01.mkv'), video('Trying.S02E02.mkv'), { rel: 'Subs/Trying.S02E01.en.srt', size: 50_000 },
  ], null);
  assert.equal(show.kind, 'tv');
  assert.deepEqual(show.seasons.map((s) => [s.season, s.episodes.length]), [[2, 2]]);
  assert.equal(show.subtitles, 1);
});

const item = (id, name, files) => ({ id, name, ...classify(name, files, null) });

test('two seasons or two episodes of one show are not duplicates', () => {
  const items = markDuplicates([
    item('s1', 'Trying Season 1 S01 (1080p ATVP WEB-DL)', [video('Trying.S01E01.mkv'), video('Trying.S01E02.mkv')]),
    item('s2', 'Trying.S02.1080p.WEBRip.x265-GRP', [video('Trying.S02E01.mkv')]),
    item('e4', 'Lanterns.S01E04.1080p.WEB.h264-GRP.mkv', [video('Lanterns.S01E04.1080p.WEB.h264-GRP.mkv')]),
    item('e5', 'Lanterns.S01E05.1080p.WEB.h264-GRP.mkv', [video('Lanterns.S01E05.1080p.WEB.h264-GRP.mkv')]),
  ]);
  for (const it of items) assert.deepEqual(it.duplicateOf, [], it.name);
});

test('the same episode stored twice is a duplicate', () => {
  const [a, b] = markDuplicates([
    item('a', 'Lanterns.S01E04.1080p.WEB.h264-GRP.mkv', [video('Lanterns.S01E04.1080p.WEB.h264-GRP.mkv')]),
    item('b', 'Lanterns.S01.2160p.WEB-DL', [video('Lanterns.S01E04.2160p.mkv'), video('Lanterns.S01E05.2160p.mkv')]),
  ]);
  assert.deepEqual(a.duplicateOf, ['b']);
  assert.deepEqual(b.duplicateOf, ['a']);
});

test('movie copies are duplicates; a remake with another year is not', () => {
  const [hd, uhd, bare, remake] = markDuplicates([
    item('hd', 'Dune.2021.1080p.BluRay.x264.mkv', [video('Dune.2021.1080p.BluRay.x264.mkv')]),
    item('uhd', 'Dune.2021.2160p.WEB-DL.mkv', [video('Dune.2021.2160p.WEB-DL.mkv')]),
    item('bare', 'Dune.1080p.WEBRip.mkv', [video('Dune.1080p.WEBRip.mkv')]),
    item('remake', 'Dune.1984.1080p.BluRay.mkv', [video('Dune.1984.1080p.BluRay.mkv')]),
  ]);
  assert.deepEqual(hd.duplicateOf.sort(), ['bare', 'uhd']);
  assert.deepEqual(uhd.duplicateOf.sort(), ['bare', 'hd']);
  // No year in the name: could be either film, so it is flagged against all.
  assert.deepEqual(bare.duplicateOf.sort(), ['hd', 'remake', 'uhd']);
  assert.deepEqual(remake.duplicateOf, ['bare']);
});
