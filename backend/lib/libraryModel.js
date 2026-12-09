/**
 * Pure rules of the media library: what an entry is, which files belong
 * together, and what counts as a duplicate. No filesystem or network access,
 * so everything here is covered by backend/test/libraryModel.test.js.
 */
import path from 'path';
import {
  VIDEO_EXT, SUBTITLE_EXT, parseRelease, episodeOf, hasReleaseMarkers, releaseMarkerCount,
} from './releaseName.js';

const SAMPLE = /(^|[\W_])sample([\W_]|$)/i;
const MIN_MOVIE_BYTES = 150 * 1024 * 1024;
// A video-less folder is only called a leftover download when its name carries
// at least this many kinds of release metadata ("Film 2026 1080p"). One kind
// is too weak: "Taxes 2023" is a personal folder, not a release.
const LEFTOVER_MIN_MARKERS = 2;

const ext = (name) => path.extname(name).toLowerCase();
export const isSubtitle = (name) => SUBTITLE_EXT.has(ext(name));
const SIDECAR_EXT = new Set([...SUBTITLE_EXT, '.nfo', '.jpg', '.jpeg', '.png']);

/**
 * Top-level files that belong to a top-level video: the video's name up to its
 * extension, then ".<anything>" ("Film.2026.mkv" owns "Film.2026.en.srt").
 * Returns Map(sidecar name → video name); the longest matching video wins.
 */
export const matchSidecars = (fileNames) => {
  const videos = fileNames
    .filter((n) => VIDEO_EXT.has(ext(n)))
    .map((n) => ({ name: n, stem: n.slice(0, n.length - path.extname(n).length) }))
    .sort((a, b) => b.stem.length - a.stem.length);
  const owners = new Map();
  for (const n of fileNames) {
    if (!SIDECAR_EXT.has(ext(n))) continue;
    const owner = videos.find((v) => n.startsWith(`${v.stem}.`));
    if (owner) owners.set(n, owner.name);
  }
  return owners;
};

/**
 * Classify one top-level entry from its name and file list.
 * `files` are { rel, size } with `rel` relative to the entry (or the file name).
 */
export const classify = (name, files, torrent) => {
  const parsed = parseRelease(name);
  const videos = files.filter((f) => VIDEO_EXT.has(ext(f.rel)));
  const mainVideos = videos.filter((f) => !SAMPLE.test(f.rel));
  const episodes = [];
  const extras = [];
  for (const v of mainVideos) {
    const ep = episodeOf(v.rel);
    if (ep) episodes.push({ ...ep, file: v.rel, size: v.size });
    else extras.push(v);
  }
  const subtitles = files.filter((f) => isSubtitle(f.rel)).length;

  let kind;
  if (episodes.length > 0 || (parsed.seasons.length > 0 && mainVideos.length > 0)) {
    kind = 'tv';
  } else if (mainVideos.length > 0) {
    const big = mainVideos.filter((v) => v.size >= MIN_MOVIE_BYTES);
    // A folder full of loose videos with no release-style name is personal media.
    kind = (hasReleaseMarkers(name) || big.length) && mainVideos.length <= 3 ? 'movie' : 'other';
  } else {
    kind = releaseMarkerCount(name) >= LEFTOVER_MIN_MARKERS && !torrent ? 'leftover' : 'other';
  }

  // TV: fold episodes into seasons (dedupe repeated episode numbers).
  let seasons = [];
  if (kind === 'tv') {
    const bySeason = new Map();
    for (const e of episodes) {
      if (!bySeason.has(e.season)) bySeason.set(e.season, new Map());
      const s = bySeason.get(e.season);
      if (!s.has(e.episode) || s.get(e.episode).size < e.size) s.set(e.episode, e);
    }
    seasons = [...bySeason.entries()].sort((a, b) => a[0] - b[0]).map(([season, eps]) => {
      const list = [...eps.values()].sort((a, b) => a.episode - b.episode);
      return {
        season,
        episodes: list.map((e) => ({ episode: e.episode, file: e.file, size: e.size })),
        size: list.reduce((a, e) => a + e.size, 0),
      };
    });
    // Release name says S01 but files have no SxxEyy: one season of loose files.
    if (!seasons.length && parsed.seasons.length === 1) {
      seasons = [{
        season: parsed.seasons[0],
        episodes: mainVideos.map((v, i) => ({ episode: i + 1, file: v.rel, size: v.size })),
        size: mainVideos.reduce((a, v) => a + v.size, 0),
      }];
    }
  }

  const mainFile = kind === 'movie' ? mainVideos.sort((a, b) => b.size - a.size)[0] : null;

  return {
    kind,
    title: parsed.title,
    year: parsed.year,
    // Quality from the folder name, falling back to the main file name.
    quality: parsed.quality.length ? parsed.quality : parseRelease(mainFile?.rel || '').quality,
    seasons,
    episodeCount: seasons.reduce((a, s) => a + s.episodes.length, 0),
    // The release name promises seasons that aren't on disk (partial download/selection).
    missingSeasons: kind === 'tv' && seasons.length
      ? parsed.seasons.filter((n) => !seasons.some((s) => s.season === n))
      : [],
    extras: extras.filter((x) => kind === 'tv' || x !== mainFile).map((x) => ({ file: x.rel, size: x.size })),
    subtitles,
    videoCount: mainVideos.length,
    mainFile: mainFile ? { file: mainFile.rel, size: mainFile.size } : null,
  };
};

const episodeKeys = (item) =>
  new Set(item.seasons.flatMap((s) => s.episodes.map((e) => `${s.season}x${e.episode}`)));

/**
 * Set `duplicateOf` (ids of other copies) on every item.
 *   - Movies: same title; years must agree when both names carry one
 *     (so a remake is a different film, and "Film" matches "Film 2026").
 *   - TV: same title AND at least one episode in common. Two seasons, or two
 *     episodes, of one show are not copies of each other.
 */
export const markDuplicates = (items) => {
  const groups = new Map();
  for (const it of items) {
    it.duplicateOf = [];
    if (it.kind !== 'movie' && it.kind !== 'tv') continue;
    const key = `${it.kind}|${it.title.toLowerCase()}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ it, episodes: it.kind === 'tv' ? episodeKeys(it) : null });
  }
  const sameWork = (a, b) => {
    if (a.it.year && b.it.year && a.it.year !== b.it.year) return false;
    if (a.it.kind === 'movie') return true;
    for (const k of b.episodes) if (a.episodes.has(k)) return true;
    return false;
  };
  for (const group of groups.values()) {
    for (const a of group) {
      a.it.duplicateOf = group.filter((b) => b !== a && sameWork(a, b)).map((b) => b.it.id);
    }
  }
  return items;
};
