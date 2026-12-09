import { useState, useEffect, useRef } from 'react';
import axios from 'axios';
import { useToast } from '../App';
import { apiError, formatBytes } from '../lib/format';

// Common shape of malware posing as a video release.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SUSPICIOUS_NAME = /\.(exe|scr|bat|cmd|msi|lnk|vbs|jar|apk)\b|\bpassword\b/i;

export default function TorrentSearch({ initialQuery }) {
  const { showToast } = useToast();
  const [newTorrent, setNewTorrent] = useState('');
  const [searchQuery, setSearchQuery] = useState(initialQuery || '');
  const [searchResults, setSearchResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [selectedTorrent, setSelectedTorrent] = useState(null);
  const [recentSearches, setRecentSearches] = useState(() => {
    try { return JSON.parse(localStorage.getItem('recentSearches') || '[]'); } catch { return []; }
  });
  const [sortBy, setSortBy] = useState('seeders');
  const runRef = useRef(0);

  // Auto-run search if initialQuery was supplied (handoff from Media)
  useEffect(() => {
    if (initialQuery) searchTorrents(initialQuery);
    return () => { runRef.current++; }; // stop polling when the tab closes
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const saveRecentSearch = (query) => {
    const updated = [query, ...recentSearches.filter(q => q !== query)].slice(0, 5);
    setRecentSearches(updated);
    localStorage.setItem('recentSearches', JSON.stringify(updated));
  };

  const addMagnet = async () => {
    if (!newTorrent.trim()) { showToast('Paste a magnet link or torrent URL', 'warning'); return; }
    try {
      await axios.post('/api/qbittorrent/torrents/add', { urls: newTorrent });
      setNewTorrent('');
      showToast('Torrent added!', 'success');
    } catch (error) {
      showToast('Error: ' + apiError(error), 'error');
    }
  };

  const searchTorrents = async (query = searchQuery) => {
    if (!query.trim()) { showToast('Enter a search query', 'warning'); return; }
    // One search at a time: a newer run makes every older loop stop.
    const run = ++runRef.current;
    const current = () => run === runRef.current;
    setSearching(true);
    setSearchResults([]);
    setSelectedTorrent(null);
    saveRecentSearch(query);
    let jobId = null;
    try {
      const response = await axios.post('/api/qbittorrent/search/start', { pattern: query, plugins: 'enabled', category: 'all' });
      jobId = response.data.id;
      // Poll once a second, one request at a time, for up to 30 s. Stop early
      // when the job ends or the result count holds still for 3 polls.
      let lastTotal = 0, stableCount = 0, done = false;
      for (let poll = 0; poll < 30 && !done && current(); poll++) {
        await sleep(1000);
        if (!current()) break;
        const status = await axios.get(`/api/qbittorrent/search/status/${jobId}`);
        const job = status.data?.[0];
        if (!job) continue;
        const total = job.total || 0;
        stableCount = total === lastTotal && total > 0 ? stableCount + 1 : 0;
        lastTotal = total;
        done = job.status === 'Stopped' || stableCount >= 3;
      }
      if (current()) {
        const res = await axios.get(`/api/qbittorrent/search/results/${jobId}?limit=200`);
        if (current()) {
          const results = res.data?.results || [];
          setSearchResults(results);
          if (!results.length) showToast(done ? 'No results found. Try different keywords.' : 'Search timed out', 'warning');
        }
      }
    } catch (error) {
      if (current()) showToast('Search failed: ' + apiError(error), 'error');
    } finally {
      if (current()) setSearching(false);
      // Stopping also deletes the job in qBittorrent.
      if (jobId != null) axios.post('/api/qbittorrent/search/stop', { id: jobId }).catch(() => {});
    }
  };

  const addSearchedTorrent = async () => {
    if (!selectedTorrent) return;
    const url = selectedTorrent.fileUrl;
    if (!url || (!url.startsWith('magnet:') && !url.endsWith('.torrent'))) {
      showToast('Invalid download link', 'error'); return;
    }
    try {
      await axios.post('/api/qbittorrent/torrents/add', { urls: url });
      setSelectedTorrent(null);
      setSearchResults([]);
      setSearchQuery('');
      showToast('Torrent added!', 'success');
    } catch (error) {
      showToast('Error: ' + apiError(error), 'error');
    }
  };

  const getSortedResults = () => {
    const valid = searchResults.filter(r => r.fileUrl && (r.fileUrl.startsWith('magnet:') || r.fileUrl.endsWith('.torrent')));
    return [...valid].sort((a, b) =>
      sortBy === 'seeders' ? b.nbSeeders - a.nbSeeders :
      sortBy === 'size' ? b.fileSize - a.fileSize :
      a.fileName.localeCompare(b.fileName)
    );
  };

  return (
    <>
      {/* Torrent search */}
      <div className="card">
        <h2>🔍 Search Torrents</h2>
        <p style={{ color: '#b0b0c0', fontSize: '0.875rem', marginBottom: '1rem' }}>
          Search for movies, TV shows, or any content
        </p>
        <div className="mobile-search-container">
          <div className="mobile-search-icon">🔍</div>
          <input
            className="mobile-search-input"
            type="text"
            placeholder="Breaking Bad, The Matrix, etc..."
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && searchTorrents()}
          />
        </div>
        <button className="button mb-2" onClick={() => searchTorrents()} disabled={searching}>
          {searching ? <><span className="spinner" style={{ width: '16px', height: '16px', borderWidth: '2px' }} /><span>Searching...</span></> : <><span>🔍</span><span>Search</span></>}
        </button>
        {recentSearches.length > 0 && !searching && searchResults.length === 0 && (
          <div>
            <p style={{ color: '#b0b0c0', fontSize: '0.875rem', marginBottom: '0.5rem' }}>Recent:</p>
            <div className="filter-buttons">
              {recentSearches.map((q, i) => (
                <button key={i} className="filter-button" onClick={() => { setSearchQuery(q); searchTorrents(q); }}>{q}</button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Results */}
      {searchResults.length > 0 && (
        <div className="card">
          <div className="card-header-row">
            <h2>📋 Results ({getSortedResults().length})</h2>
            <span className="hint">Tap a result to download</span>
          </div>
          <div className="mobile-tabs mb-2" role="tablist" aria-label="Sort results">
            {['seeders', 'size', 'name'].map(s => (
              <button key={s} role="tab" aria-selected={sortBy === s}
                className={`mobile-tab ${sortBy === s ? 'active' : ''}`} onClick={() => setSortBy(s)}>
                {s === 'seeders' ? 'Seeders' : s.charAt(0).toUpperCase() + s.slice(1)}
              </button>
            ))}
          </div>
          <div className="mobile-grid result-grid">
            {getSortedResults().map((result, i) => {
              const quality = result.nbSeeders > 50 ? 'Excellent' : result.nbSeeders > 10 ? 'Good' : 'Fair';
              const qColor = result.nbSeeders > 50 ? '#4caf50' : result.nbSeeders > 10 ? '#2196f3' : '#ff9800';
              const isSelected = selectedTorrent === result;
              const suspicious = SUSPICIOUS_NAME.test(result.fileName || '');
              return (
                <div key={i} className={`mobile-card result-card ${isSelected ? 'selected' : ''}`}
                  role="button" tabIndex={0} aria-expanded={isSelected}
                  onClick={() => setSelectedTorrent(isSelected ? null : result)}
                  onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setSelectedTorrent(isSelected ? null : result); } }}
                >
                  <div className="mobile-list-title result-name">{result.fileName}</div>
                  {suspicious && (
                    <div className="inline-alert inline-alert-bad" style={{ padding: '0.5rem 0.75rem' }}>
                      ⚠ Looks like malware (executable or password-protected archive). Don't download.
                    </div>
                  )}
                  <div className="result-meta">
                    <span>{result.fileSize > 0 ? formatBytes(result.fileSize) : 'Size unknown'}</span>
                    <span style={{ color: qColor }}>● {quality} · {result.nbSeeders} seeders</span>
                  </div>
                  {isSelected && (
                    <div className="result-actions" onClick={(e) => e.stopPropagation()}>
                      <p className="hint">Downloads in order, so playback can start early.</p>
                      <div className="mobile-grid-2">
                        <button className="button button-small" onClick={addSearchedTorrent}><span>⬇</span><span>Download</span></button>
                        <button className="button button-small button-secondary" onClick={() => setSelectedTorrent(null)}>Cancel</button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Manual magnet add */}
      <div className="card">
        <h2>🔗 Add Magnet Link</h2>
        <p style={{ color: '#b0b0c0', fontSize: '0.875rem', marginBottom: '1rem' }}>Paste a magnet link or torrent URL directly</p>
        <div className="form-group">
          <input className="input" type="text" placeholder="magnet:?xt=urn:btih:..." value={newTorrent}
            onChange={e => setNewTorrent(e.target.value)} onKeyDown={e => e.key === 'Enter' && addMagnet()} />
        </div>
        <button className="button" onClick={addMagnet}><span>➕</span><span>Add Download</span></button>
        <p className="hint" style={{ marginTop: '0.75rem' }}>Downloads in order, so playback can start early.</p>
      </div>
    </>
  );
}
