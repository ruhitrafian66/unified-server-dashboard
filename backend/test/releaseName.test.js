import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRelease, episodeOf, seasonsInName, hasReleaseMarkers, releaseMarkerCount,
} from '../lib/releaseName.js';

test('parseRelease reads title, year, seasons and quality from release names', () => {
  assert.deepEqual(
    parseRelease('Modern Family (2009) Season 1-11 S01-S11 (1080p Mixed x265 HEVC 10bit AAC 5.1 Silence)'),
    { title: 'Modern Family', year: 2009, seasons: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], quality: ['1080p', 'HEVC'] },
  );
  const movie = parseRelease('www.UIndex.org    -    Toy Story 2 1999 1080p DSNP WEB-DL DDP5 1 H 264.mkv');
  assert.equal(movie.title, 'Toy Story 2');
  assert.equal(movie.year, 1999);
  assert.deepEqual(movie.seasons, []);
});

test('a title that is itself a year keeps the title and finds the release year', () => {
  const p = parseRelease('1917.2019.2160p.UHD.BluRay.x265');
  assert.equal(p.title, '1917');
  assert.equal(p.year, 2019);
});

test('episodeOf finds season and episode in file paths', () => {
  assert.deepEqual(episodeOf('Show.S02E05.1080p.mkv'), { season: 2, episode: 5 });
  assert.deepEqual(episodeOf('Season 2/Episode 04.mkv'), { season: 2, episode: 4 });
  assert.deepEqual(episodeOf('Show 1x04.mkv'), { season: 1, episode: 4 });
  assert.equal(episodeOf('Film.2026.1920x1080.mkv'), null);
});

test('seasonsInName expands ranges', () => {
  assert.deepEqual(seasonsInName('Show S01-S03 1080p'), [1, 2, 3]);
  assert.deepEqual(seasonsInName('Show.S02.1080p'), [2]);
  assert.deepEqual(seasonsInName('Film.2026.1080p'), []);
});

test('release markers must stand alone as words', () => {
  for (const personal of ['PS5 captures', 'Docs2', 'Backups', 'DalleFiles', 'Photos2019']) {
    assert.equal(releaseMarkerCount(personal), 0, personal);
    assert.equal(hasReleaseMarkers(personal), false, personal);
  }
});

test('a lone year is one marker; a real release name carries several kinds', () => {
  assert.equal(releaseMarkerCount('Taxes 2023'), 1);
  assert.equal(releaseMarkerCount('Photos 2019'), 1);
  assert.equal(releaseMarkerCount('The.Odyssey.2026.2160p.UHD.Blu-ray.Remux.HDR.HEVC.DTS-HD.MA.5.1-CiNEPHiLES'), 4);
  assert.equal(releaseMarkerCount('Trying.S02.1080p.WEBRip.x265-KONTRAST'), 4);
  assert.equal(releaseMarkerCount('Community Season 1  [1080p x265 10bit FS89 Joy]'), 3);
});
