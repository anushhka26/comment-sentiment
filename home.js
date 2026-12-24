const form = document.getElementById('analyze-form');
const input = document.getElementById('url');
const button = form.querySelector('button');
const statusLine = document.getElementById('form-status');

function setLoading(loading) {
  button.disabled = loading;
  input.readOnly = loading;
  button.textContent = loading ? 'Analyzing...' : 'Analyze';
  form.classList.toggle('is-loading', loading);
}

function showError(message) {
  setLoading(false);
  statusLine.textContent = message;
  statusLine.classList.add('is-error');
  input.setAttribute('aria-invalid', 'true');
  input.focus();
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (button.disabled) return;
  const url = input.value.trim();
  if (!url) return showError('Paste a YouTube link first.');

  setLoading(true);
  input.removeAttribute('aria-invalid');
  statusLine.classList.remove('is-error');
  statusLine.textContent = 'Reading and scoring the comments. This usually takes a few seconds.';

  try {
    const response = await fetch('/api/analyze?url=' + encodeURIComponent(url));
    const data = await response.json();
    if (!response.ok) return showError(data.message);
    // The result is cached now, so the results page loads it without using more quota.
    location.href = '/results?v=' + encodeURIComponent(data.video.id);
  } catch {
    showError("Couldn't reach the server. Check that it is running and try again.");
  }
});

// Coming back with the browser's Back button can restore the page mid-loading.
addEventListener('pageshow', (event) => {
  if (event.persisted) { setLoading(false); statusLine.textContent = ''; }
});

// Recent videos, saved by the results page in this browser only.
const RECENT_DAYS = 30;

function loadRecent() {
  try {
    const cutoff = Date.now() - RECENT_DAYS * 864e5;
    return JSON.parse(localStorage.getItem('recent') || '[]').filter((v) => new Date(v.at) > cutoff);
  } catch {
    return [];
  }
}

function showRecent() {
  const videos = loadRecent();
  document.getElementById('recent').hidden = !videos.length;
  document.getElementById('recent-list').replaceChildren(...videos.map((video) => {
    const item = document.createElement('li');
    const link = document.createElement('a');
    link.href = '/results?v=' + encodeURIComponent(video.id);

    const thumb = document.createElement('span');
    thumb.className = 'thumb';
    if (video.thumbnail) {
      const image = document.createElement('img');
      image.src = video.thumbnail;
      image.alt = '';
      image.loading = 'lazy';
      thumb.append(image);
    }

    const title = document.createElement('strong');
    title.textContent = video.title;
    const channel = document.createElement('span');
    channel.className = 'channel';
    channel.textContent = video.channel;

    const share = document.createElement('span');
    share.className = 'share';
    const total = video.sentiment.positive + video.sentiment.neutral + video.sentiment.negative;
    for (const key of ['positive', 'neutral', 'negative']) {
      if (!video.sentiment[key]) continue;
      const part = document.createElement('span');
      part.className = key;
      part.style.flexGrow = video.sentiment[key];
      share.append(part);
    }
    const mood = document.createElement('span');
    mood.className = 'note';
    mood.textContent = total ? Math.round(video.sentiment.positive / total * 100) + '% positive' : 'No usable comments';

    link.append(thumb, title, channel, share, mood);
    item.append(link);
    return item;
  }));
}

document.getElementById('clear-recent').addEventListener('click', () => {
  try { localStorage.removeItem('recent'); } catch { /* storage blocked */ }
  showRecent();
});
addEventListener('pageshow', showRecent);
