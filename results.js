const $ = (id) => document.getElementById(id);
const number = new Intl.NumberFormat('en');
const percent = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 1 });
const dateFormat = new Intl.DateTimeFormat('en', { dateStyle: 'medium' });
const timeFormat = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', hour: 'numeric' });

// Neutral sits between the two poles in every chart.
const SENTIMENTS = ['positive', 'neutral', 'negative'];
const NAMES = { all: 'All', positive: 'Positive', neutral: 'Neutral', negative: 'Negative' };
const PAGE_SIZE = 10;

let data;
let pick = null; // the chart part being explored: { id, label, test(comment, index) }
let shown = PAGE_SIZE;

// Text always goes in through textContent: titles and comments come from YouTube users.
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const plural = (n, word) => `${number.format(n)} ${word}${n === 1 ? '' : 's'}`;

function show(id) {
  for (const part of ['loading', 'error', 'results']) $(part).hidden = part !== id;
}

/* ---------- Exploring: click a chart part to see its comments ---------- */

function makePickable(node, id, label, test) {
  node.dataset.pick = id;
  node.addEventListener('click', () => setPick(pick?.id === id ? null : { id, label, test }));
}

function setPick(next) {
  pick = next;
  shown = PAGE_SIZE;
  document.body.classList.toggle('has-pick', Boolean(pick));
  markPicked();
  labelDonut();
  renderComments();
}

function markPicked() {
  for (const node of document.querySelectorAll('[data-pick]')) {
    const active = node.dataset.pick === pick?.id;
    node.classList.toggle('is-picked', active);
    if (node.tagName === 'BUTTON') node.setAttribute('aria-pressed', active);
  }
  // Dim the rest only inside the chart that was clicked.
  for (const chart of document.querySelectorAll('#donut, .legend, .chart, #words')) {
    chart.classList.toggle('dim-others', Boolean(chart.querySelector('.is-picked')));
  }
}

/* ---------- Tooltip ---------- */

function setupTooltip() {
  const tip = $('tooltip');
  const place = (target) => {
    tip.textContent = target.dataset.tip;
    tip.hidden = false;
    const box = target.getBoundingClientRect();
    const left = box.left + box.width / 2 - tip.offsetWidth / 2;
    const top = box.top - tip.offsetHeight - 8;
    tip.style.left = Math.max(8, Math.min(left, document.documentElement.clientWidth - tip.offsetWidth - 8)) + 'px';
    tip.style.top = (top < 8 ? box.bottom + 8 : top) + 'px';
  };
  const update = (event) => {
    const target = event.target.closest?.('[data-tip]');
    if (target) place(target); else tip.hidden = true;
  };
  document.addEventListener('pointerover', update);
  document.addEventListener('focusin', update);
  document.addEventListener('focusout', () => { tip.hidden = true; });
  addEventListener('scroll', () => { tip.hidden = true; }, { passive: true });
}

/* ---------- Charts ---------- */

// The middle of the donut names the given sentiment, or else the clicked one, or else the biggest.
function labelDonut(key) {
  const picked = SENTIMENTS.find((name) => pick?.id === 'mood:' + name);
  const biggest = SENTIMENTS.reduce((a, b) => (data.sentiment[b] > data.sentiment[a] ? b : a));
  const name = key || picked || biggest;
  $('donut-value').textContent = percent.format(data.sentiment[name] / data.usable);
  $('donut-name').textContent = NAMES[name];
}

function renderDonut() {
  labelDonut();

  const radius = 80;
  const length = 2 * Math.PI * radius;
  const parts = SENTIMENTS.filter((key) => data.sentiment[key]);
  const gap = parts.length > 1 ? 3 : 0;
  let start = 0;

  for (const key of SENTIMENTS) {
    const count = data.sentiment[key];
    const share = count / data.usable;
    const test = (comment) => comment.sentiment === key;
    const text = `${NAMES[key].toLowerCase()} comments`;

    if (count) {
      const arc = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      const attributes = {
        cx: 100, cy: 100, r: radius, class: 'arc stroke-' + key, transform: 'rotate(-90 100 100)',
        'stroke-dasharray': `${Math.max(share * length - gap, 1)} ${length}`, 'stroke-dashoffset': -start * length,
      };
      for (const [name, value] of Object.entries(attributes)) arc.setAttribute(name, value);
      arc.addEventListener('pointerenter', () => labelDonut(key));
      arc.addEventListener('pointerleave', () => labelDonut());
      makePickable(arc, 'mood:' + key, text, test);
      $('donut').append(arc);
      start += share;
    }

    const row = el('button', 'legend-row');
    row.type = 'button';
    row.disabled = !count;
    row.append(el('span', 'swatch ' + key), el('span', '', NAMES[key]),
      el('strong', '', number.format(count)), el('span', 'legend-share', percent.format(share)));
    makePickable(row, 'mood:' + key, text, test);
    $('legend').append(row);
  }
}

// Columns made of stacked sentiment parts. Each column: { id, label, tip, counts, test }
function renderColumns(container, columns) {
  const total = (column) => SENTIMENTS.reduce((sum, key) => sum + (column.counts[key] || 0), 0);
  const max = Math.max(...columns.map(total));
  const plot = el('div', 'plot');
  for (const column of columns) {
    const count = total(column);
    const button = el('button', 'column');
    button.type = 'button';
    button.disabled = !count;
    button.dataset.tip = `${column.tip}: ${plural(count, 'comment')}${column.detail ? column.detail(column.counts) : ''}`;
    button.setAttribute('aria-label', button.dataset.tip);
    const stack = el('span', 'stack');
    stack.style.height = count / max * 100 + '%';
    for (const key of SENTIMENTS) {
      if (!column.counts[key]) continue;
      const part = el('span', key);
      part.style.flexGrow = column.counts[key];
      stack.append(part);
    }
    button.append(stack);
    makePickable(button, column.id, column.label, column.test);
    plot.append(button);
  }
  const scale = el('div', 'scale');
  scale.append(el('span', '', number.format(max)), el('span', '', '0'));
  container.append(scale, plot);
}

function renderSpread() {
  // Bins are 0.1 wide and centred on 0, so the middle one is exactly VADER's neutral zone (-0.05 to 0.05).
  const binOf = ({ score, sentiment }) =>
    (sentiment === 'neutral' ? 0 : Math.sign(score) * Math.max(1, Math.round(Math.abs(score) * 10)));
  const columns = [];
  for (let bin = -10; bin <= 10; bin++) {
    const key = bin > 0 ? 'positive' : bin < 0 ? 'negative' : 'neutral';
    const score = (bin / 10).toFixed(1);
    columns.push({
      id: 'score:' + bin,
      tip: `Score around ${score}`,
      label: `comments scored around ${score}`,
      counts: { [key]: data.comments.filter((c) => binOf(c) === bin).length },
      test: (c) => binOf(c) === bin,
    });
  }
  renderColumns($('spread'), columns);

  const average = data.comments.reduce((sum, c) => sum + c.score, 0) / data.usable;
  $('average').textContent = `Average score ${average.toFixed(2)}, on a scale from -1 to +1`;
}

function renderTimeline() {
  const HOUR = 36e5;
  const DAY = 24 * HOUR;
  const steps = [[HOUR, 'hour'], [3 * HOUR, '3 hours'], [6 * HOUR, '6 hours'], [12 * HOUR, '12 hours'], [DAY, 'day'],
    [2 * DAY, '2 days'], [7 * DAY, 'week'], [14 * DAY, '2 weeks'], [30 * DAY, '30 days'], [91 * DAY, '3 months'],
    [182 * DAY, '6 months'], [365 * DAY, 'year'], [730 * DAY, '2 years']];
  const times = data.comments.map((c) => Date.parse(c.published));
  const first = Math.min(...times);
  const last = Math.max(...times);
  const [step, name] = steps.find(([size]) => (last - first) / size < 24) || steps.at(-1);
  const format = step < DAY ? timeFormat : dateFormat;
  const binOf = (c) => Math.floor((Date.parse(c.published) - first) / step);

  const columns = Array.from({ length: Math.floor((last - first) / step) + 1 }, (_, bin) => {
    const from = first + bin * step;
    const to = Math.min(from + step, last);
    const range = format.format(from) === format.format(to) ? format.format(from) : format.formatRange(from, to);
    return {
      id: 'time:' + bin,
      tip: range,
      label: `comments from ${range}`,
      counts: { positive: 0, neutral: 0, negative: 0 },
      detail: (counts) => ` (${counts.positive} positive, ${counts.neutral} neutral, ${counts.negative} negative)`,
      test: (c) => binOf(c) === bin,
    };
  });
  for (const comment of data.comments) columns[binOf(comment)].counts[comment.sentiment]++;
  renderColumns($('timeline'), columns);
  $('time-sub').textContent = `Comments per ${name}, newest ${number.format(data.fetched)} only`;
  $('time-axis').append(el('span', '', format.format(first)), el('span', '', format.format(last)));
}

function renderBar(label, value, share) {
  const row = el('button', 'bar-row');
  row.type = 'button';
  const track = el('span', 'track');
  const bar = el('span', 'bar');
  bar.style.width = share * 100 + '%';
  track.append(bar);
  row.append(el('span', 'bar-label', label), track, el('span', 'bar-value', value));
  return row;
}

function renderWords(group) {
  for (const tab of $('word-tabs').children) tab.setAttribute('aria-pressed', tab.dataset.group === group);
  const words = data.words[group];
  $('words').className = 'bars bars-' + group;
  $('words').replaceChildren(...words.map(({ word, comments }) => {
    const row = renderBar(word, number.format(comments.length), comments.length / words[0].comments.length);
    const ids = new Set(comments);
    const kind = group === 'all' ? 'comments' : group + ' comments';
    makePickable(row, `word:${group}:${word}`, `${kind} using "${word}"`, (_, index) => ids.has(index));
    return row;
  }));
  if (!words.length) $('words').append(el('p', 'sub', 'No word appears in more than one of these comments.'));
  markPicked();
}

function renderWordTabs() {
  for (const group of ['all', ...SENTIMENTS]) {
    const tab = el('button', '', NAMES[group]);
    tab.type = 'button';
    tab.dataset.group = group;
    tab.addEventListener('click', () => renderWords(group));
    $('word-tabs').append(tab);
  }
  renderWords('all');
}

function renderModels() {
  if (!data.models) {
    $('models-summary').textContent = 'Not enough data to compare models. At least two sentiments need '
      + `${data.min_per_class} or more comments each.`;
    $('models-note').hidden = true;
    return;
  }
  const best = data.models.filter((m) => m.accuracy === data.models[0].accuracy).map((m) => m.model);
  $('models-summary').textContent = `Closest to VADER: ${best.join(' and ')}`;
  for (const { model, accuracy } of data.models) {
    const row = el('div', 'bar-row');
    row.append(...renderBar(model, percent.format(accuracy), accuracy).childNodes);
    $('models').append(row);
  }
  if (data.left_out.length) {
    $('left-out').textContent = `Sentiments with fewer than ${data.min_per_class} comments were left out: ${data.left_out.join(', ')}.`;
  }
}

/* ---------- Comments ---------- */

const SORTS = {
  newest: (a, b) => Date.parse(b.published) - Date.parse(a.published),
  likes: (a, b) => b.likes - a.likes,
  positive: (a, b) => b.score - a.score,
  negative: (a, b) => a.score - b.score,
};

function renderComments() {
  const picked = data.comments.filter((c, index) => !pick || pick.test(c, index));
  const query = $('search').value.trim().toLowerCase();
  const matches = picked.filter((c) => c.text.toLowerCase().includes(query)).sort(SORTS[$('sort').value]);

  $('comment-count').textContent = `${number.format(matches.length)} ${pick ? pick.label : 'comments'}`
    + (query ? ` matching "${query}"` : '');
  $('clear-pick').hidden = !pick && !query;
  $('more').hidden = matches.length <= shown;

  $('comment-list').replaceChildren(...matches.slice(0, shown).map((comment) => {
    const item = el('li');
    const meta = el('p', 'comment-meta');
    meta.append(el('span', 'swatch ' + comment.sentiment),
      el('span', '', `${NAMES[comment.sentiment]} (${comment.score.toFixed(2)})`),
      el('span', '', dateFormat.format(new Date(comment.published))),
      el('span', '', plural(comment.likes, 'like')));
    item.append(el('p', 'comment-text', comment.text), meta);
    return item;
  }));

  $('pick-text').textContent = pick ? `${number.format(picked.length)} ${pick.label}` : '';
  updatePickBar();
}

// The bar follows a chart click, and goes away once the comments are on screen.
let commentsVisible = false;
function updatePickBar() {
  $('pick-bar').hidden = !pick || commentsVisible;
}

function setupComments() {
  const reset = () => { shown = PAGE_SIZE; renderComments(); };
  $('search').addEventListener('input', reset);
  $('sort').addEventListener('change', reset);
  $('more').addEventListener('click', () => { shown += PAGE_SIZE; renderComments(); });
  $('clear-pick').addEventListener('click', () => { $('search').value = ''; setPick(null); });
  $('pick-clear').addEventListener('click', () => setPick(null));
  $('pick-view').addEventListener('click', () => {
    $('comments').scrollIntoView();
    $('comments-heading').focus({ preventScroll: true });
  });
  new IntersectionObserver(([entry]) => {
    commentsVisible = entry.isIntersecting;
    updatePickBar();
  }, { rootMargin: '0px 0px -35% 0px' }).observe($('comments'));
}

/* ---------- Page ---------- */

function renderVideo(video) {
  document.title = video.title + ' - Comment Sentiment';
  $('title').textContent = video.title;
  $('channel').textContent = video.channel;
  $('thumb-link').href = 'https://www.youtube.com/watch?v=' + video.id;
  $('thumb-link').setAttribute('aria-label', 'Watch on YouTube');
  if (video.thumbnail) $('thumb').src = video.thumbnail;
  else $('thumb-link').hidden = true;

  const count = (value) => (value === null ? 'Hidden' : number.format(value));
  const stats = [
    ['Views', count(video.views)],
    ['Likes', count(video.likes)],
    ['Comments', count(video.comments)],
    ['Published', dateFormat.format(new Date(video.published))],
  ];
  for (const [label, value] of stats) {
    const group = el('div');
    group.append(el('dt', '', label), el('dd', '', value));
    $('stats').append(group);
  }
}

function saveRecent() {
  const { id, title, channel, thumbnail } = data.video;
  try {
    const others = JSON.parse(localStorage.getItem('recent') || '[]').filter((v) => v.id !== id);
    const entry = { id, title, channel, thumbnail, sentiment: data.sentiment, at: data.analyzed_at };
    localStorage.setItem('recent', JSON.stringify([entry, ...others].slice(0, 8)));
  } catch { /* storage blocked */ }
}

function showError(message) {
  $('error-text').textContent = message;
  document.title = "Couldn't analyze - Comment Sentiment";
  show('error');
}

async function load() {
  const params = new URLSearchParams(location.search);
  const link = params.get('v') || params.get('url') || '';
  let response;
  try {
    response = await fetch('/api/analyze?url=' + encodeURIComponent(link));
    data = await response.json();
  } catch {
    return showError("Couldn't reach the server. Check that it is running and try again.");
  }
  if (!response.ok) return showError(data.message);

  history.replaceState(null, '', '/results?v=' + encodeURIComponent(data.video.id));
  show('results');
  saveRecent();
  renderVideo(data.video);

  if (!data.usable) {
    $('sample').textContent = `${plural(data.fetched, 'comment')} fetched. There are no usable comments to analyze.`;
    $('sample').hidden = false;
    $('dashboard').hidden = true;
    return;
  }
  renderDonut();
  renderSpread();
  renderTimeline();
  renderWordTabs();
  renderModels();
  setupTooltip();
  setupComments();
  renderComments();
}

load();
