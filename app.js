'use strict';
const $ = id => document.getElementById(id);
const COLORS = ['#b3202c', '#1d4f91', '#0f5c4a', '#5b2a78', '#a34a12', '#0b6477', '#7a1f4f', '#3a3a42'];

let decks = [];     // [{id, name, color, qs: [{n, q, o, a, e, c}]}], same shape as Models.swift
let runs = {};      // deck id -> {order, pos, pick, missed, round, right, first, at}
let adding = false; // the paste screen is open
let changes = 0;    // goes up with every local change, so a slow reload never undoes one

// ---------- Progress rules (same as Models.swift) ----------

function shuffled(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const freshRun = (count, at = Date.now()) =>
  ({ order: shuffled(Array(count).keys()), pos: 0, pick: null, missed: [], round: 1, right: 0, first: 0, at });

const isOver = run => run.pos >= run.order.length;
const doneCount = run => Math.min(run.pos + (run.pick ? 1 : 0), run.order.length);

function fits(run, count) {
  const whole = n => Number.isInteger(n) && n >= 0;
  return !!run && Array.isArray(run.order) && Array.isArray(run.missed) && run.order.length > 0
    && whole(run.pos) && run.pos <= run.order.length
    && [run.round, run.right, run.first].every(whole) && Number.isFinite(run.at)
    && [...run.order, ...run.missed].every(i => whole(i) && i < count);
}

const isText = list => Array.isArray(list) && list.every(s => typeof s === 'string');

function isUsable(q) {
  return !!q && Number.isInteger(q.n) && isText(q.q) && q.q.length > 0 && isText(q.e) && (q.c == null || isText(q.c))
    && Array.isArray(q.o) && q.o.length > 1 && q.o.every(o => isText(o) && o.length === 2) && q.o.some(o => o[0] === q.a);
}

const identity = q => JSON.stringify([q.c || [], q.q, q.a, q.o]);

/// The same progress after a deck's questions change: moved questions are followed, removed ones
/// dropped, and new ones join the questions still to come. Null when nothing carries over.
function movedRun(run, oldQs, newQs) {
  const places = new Map(), to = new Map();
  newQs.forEach((q, i) => { const k = identity(q); places.set(k, [...(places.get(k) || []), i]); });
  oldQs.forEach((q, i) => { const p = places.get(identity(q)); if (p && p.length) to.set(i, p.shift()); });
  if (!to.size) return null;

  const follow = list => list.filter(i => to.has(i)).map(i => to.get(i));
  const answered = follow(run.order.slice(0, run.pos));
  const current = isOver(run) ? [] : follow([run.order[run.pos]]);
  let ahead = follow(run.order.slice(run.pos + 1));
  const added = [...places.values()].flat();
  if (added.length) ahead = shuffled([...ahead, ...added]);

  const next = { ...run, order: [...answered, ...current, ...ahead], pos: answered.length,
    pick: current.length ? run.pick : null, missed: follow(run.missed) };
  next.right = Math.max(doneCount(next) - next.missed.length, 0);
  next.first = run.round === 1 ? next.right : Math.min(run.first, newQs.length);
  return next.order.length ? next : null;
}

// ---------- Storage ----------

let database = null;
const otherTabs = 'BroadcastChannel' in window ? new BroadcastChannel('question-decks') : null;

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('question-decks', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('decks');
      request.result.createObjectStore('runs');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/// Runs `work` as one all-or-nothing change.
function change(work) {
  changes++;
  return new Promise((resolve, reject) => {
    if (!database) return reject(new Error('Storage is not available.'));
    const t = database.transaction(['decks', 'runs'], 'readwrite');
    t.oncomplete = () => { if (otherTabs) otherTabs.postMessage('changed'); resolve(); };
    t.onabort = t.onerror = () => reject(t.error);
    work(t.objectStore('decks'), t.objectStore('runs'));
  });
}

async function reload() {
  const before = changes;
  const t = database.transaction(['decks', 'runs']);
  const read = request => new Promise((ok, no) => { request.onsuccess = () => ok(request.result); request.onerror = () => no(request.error); });
  const [d, keys, values] = await Promise.all([
    read(t.objectStore('decks').getAll()), read(t.objectStore('runs').getAllKeys()), read(t.objectStore('runs').getAll())]);
  if (changes !== before) return;
  decks = sorted(d);
  runs = {};
  keys.forEach((k, i) => { const deck = findDeck(k); if (deck && fits(values[i], deck.qs.length)) runs[k] = values[i]; });
}

function notice(text) { $('notice').textContent = text; $('notice').hidden = !text; }
const notSaved = () => notice('Your last change could not be saved. This browser may be out of storage, or in private mode. Save a backup before you close this page.');

const sorted = list => [...list].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
const findDeck = id => decks.find(d => d.id === id);

function saveRun(id, run) {
  runs[id] = run;
  change((_, r) => r.put(run, id)).catch(notSaved);
}

// ---------- Import, backup, paste ----------

/// Adds the decks in an export file. A deck already here is replaced, and the newer progress is kept.
async function importFile(file) {
  const data = JSON.parse(await file.text());
  if (!data || !Array.isArray(data.decks)) throw new SyntaxError('No decks');
  const incoming = data.decks.filter(d => d && typeof d.id === 'string' && d.id && typeof d.name === 'string'
    && Array.isArray(d.qs) && d.qs.length && d.qs.every(isUsable));
  const list = [...decks], newRuns = { ...runs };
  for (const { id, name, color, qs } of incoming) {
    const deck = { id, name, qs, color: /^#[0-9a-f]{6}$/i.test(color) ? color : COLORS[7] };
    const i = list.findIndex(d => d.id === id);
    if (i < 0) list.push(deck);
    else {
      if (newRuns[id]) newRuns[id] = movedRun(newRuns[id], list[i].qs, qs);
      list[i] = deck;
    }
    if (!fits(newRuns[id], qs.length)) delete newRuns[id];
    const run = data.progress && data.progress[id];
    if (fits(run, qs.length) && run.at > (newRuns[id] ? newRuns[id].at : 0)) newRuns[id] = run;
  }
  await change((d, r) => {
    for (const { id } of incoming) {
      d.put(list.find(x => x.id === id), id);
      if (newRuns[id]) r.put(newRuns[id], id); else r.delete(id);
    }
  });
  decks = sorted(list);
  runs = newRuns;
  return { read: incoming.length, skipped: data.decks.length - incoming.length };
}

async function importFiles(files) {
  let read = 0, skipped = 0;
  const failed = [];
  for (const file of files) {
    try { const r = await importFile(file); read += r.read; skipped += r.skipped; }
    catch (error) { failed.push(error instanceof SyntaxError ? `${file.name} is not a question decks file.` : `${file.name} could not be saved in this browser.`); }
  }
  draw();
  $('status').textContent = [`${read} ${read === 1 ? 'deck' : 'decks'} imported.`,
    skipped ? `${skipped} left out because a question in it has no usable choices or answer.` : '', ...failed].filter(Boolean).join(' ');
}

/// Every deck and all progress, in the format the iOS app reads.
function saveBackup() {
  const progress = {};
  for (const d of decks) if (runs[d.id]) progress[d.id] = runs[d.id];
  const url = URL.createObjectURL(new Blob([JSON.stringify({ version: 1, decks, progress })], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'question-decks-backup.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function parseQuestions(text) {
  const lines = text.replace(/\r/g, '').replace(/[\u00a0\u200b]/g, ' ').split('\n').map(s => s.trim()).filter(Boolean);
  const all = [];
  let q = null, part = '', set = null;
  for (const s of lines) {
    let m;
    if (/^Case \d+\b.{0,60}$/.test(s) && (!q || q.a)) { set = { text: [], from: 0, to: Infinity }; part = 'case'; continue; }
    if (set && part === 'case' && (m = s.match(/^Questions? (\d+)\s*(?:to|-|–|and)\s*(\d+)\b/i))) { set.from = +m[1]; set.to = +m[2]; continue; }
    if ((m = s.match(/^(\d{1,3})[.)]\s+(.+)/)) && (!q || q.a || (+m[1] === q.n + 1 && q.o.length))) {
      q = { n: +m[1], q: [m[2]], o: [], a: '', e: [], c: set && +m[1] >= set.from && +m[1] <= set.to ? set.text : null };
      all.push(q); part = 'q'; continue;
    }
    if (part === 'case') { set.text.push(s); continue; }
    if (!q || part === 'end') continue;
    if (/^Case[- ]based Questions?:?$/i.test(s)) { part = 'end'; continue; }
    if (!q.a && (m = s.match(/^\(?([A-H])[).]\s*(.+)/))) { q.o.push([m[1], m[2]]); part = 'o'; continue; }
    if ((m = s.match(/^Correct Answers?\s*[:\-–]?\s*[(\[]?\s*([A-H])\b/i))) { q.a = m[1].toUpperCase(); part = 'a'; continue; }
    if ((m = s.match(/^Explanation\s*:?\s*(.*)/i))) { if (m[1]) q.e.push(m[1]); part = 'e'; continue; }
    if (part === 'e' && /^(Subscribe to our|Quick links|Follow us|Back to top|©)/i.test(s)) { part = 'end'; continue; }
    if (part === 'q') q.q.push(s);
    else if (part === 'o') q.o[q.o.length - 1][1] += ' ' + s;
    else if (part === 'e') q.e.push(s);
  }
  // Section headings caught at the end of an explanation are dropped.
  for (const x of all) x.e = x.e.filter((t, i) => !i || t.length > 60 || /[.?!”")]$/.test(t));
  const first = lines.findIndex(s => /^1[.)]\s/.test(s));
  return { name: first > 0 && lines[first - 1].length <= 60 ? lines[first - 1] : '',
    good: all.filter(isUsable), bad: all.filter(x => !isUsable(x)).map(x => x.n) };
}

// ---------- Practice ----------

const currentDeck = () => findDeck(decodeURIComponent(location.hash.slice(1)));

function choose(letter) {
  const deck = currentDeck(), run = deck && runs[deck.id];
  if (!run || run.pick || isOver(run)) return;
  const index = run.order[run.pos], q = deck.qs[index];
  if (!q.o.some(o => o[0] === letter)) return;
  const next = { ...run, pick: letter, at: Date.now() };
  if (letter === q.a) { next.right++; if (run.round === 1) next.first++; }
  else next.missed = [...run.missed, index];
  saveRun(deck.id, next);
  draw();
  $('verdict').focus({ preventScroll: true });
  $('feedback').scrollIntoView({ block: 'nearest' });
}

function nextQuestion() {
  const deck = currentDeck(), run = deck && runs[deck.id];
  if (!run || !run.pick) return;
  saveRun(deck.id, { ...run, pos: run.pos + 1, pick: null, at: Date.now() });
  $('case').open = true;
  draw();
  scrollTo(0, 0);
  if (isOver(runs[deck.id])) $('score').focus({ preventScroll: true });
}

function again() {
  const deck = currentDeck(), run = runs[deck.id];
  saveRun(deck.id, run.missed.length
    ? { ...run, order: shuffled(run.missed), missed: [], pos: 0, right: 0, round: run.round + 1, at: Date.now() }
    : freshRun(deck.qs.length));
  draw();
  scrollTo(0, 0);
}

// ---------- Screens ----------

function make(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;
  return e;
}

function button(text, action, className) {
  const b = make('button', className, text);
  b.onclick = action;
  return b;
}

/// Shows a question to the person. Gives the typed text (or true), or null if they say no.
function ask({ title, text = '', yes, no = 'Cancel', value }) {
  const box = $('ask'), input = $('askInput');
  $('askTitle').textContent = title;
  $('askText').textContent = text;
  $('askText').hidden = !text;
  $('askYes').textContent = yes;
  $('askNo').textContent = no;
  input.hidden = value == null;
  input.value = value || '';
  box.returnValue = '';
  box.showModal();
  if (value != null) input.select(); else $('askNo').focus();
  return new Promise(resolve => {
    box.onclose = () => resolve(box.returnValue !== 'yes' ? null : value == null ? true : input.value.trim());
  });
}

function paragraphs(box, items) {
  box.replaceChildren(...items.map(text => {
    const p = make('p');
    for (const piece of text.split(/(https:\/\/\S+)/)) {
      if (!piece.startsWith('https://')) { p.append(piece); continue; }
      const link = make('a', '', piece);
      link.href = piece; link.target = '_blank'; link.rel = 'noopener noreferrer';
      p.append(link);
    }
    return p;
  }));
}

async function rename(deck) {
  const name = await ask({ title: 'Rename deck', yes: 'Save', value: deck.name });
  if (!name) return;
  const renamed = { ...deck, name };
  decks = sorted(decks.map(d => d.id === deck.id ? renamed : d));
  change(d => d.put(renamed, deck.id)).catch(notSaved);
  draw();
}

async function remove(deck) {
  if (!await ask({ title: `Delete ${deck.name}?`, text: 'The deck and its progress are removed from this browser.', yes: 'Delete', no: 'Keep it' })) return;
  decks = decks.filter(d => d.id !== deck.id);
  delete runs[deck.id];
  change((d, r) => { d.delete(deck.id); r.delete(deck.id); }).catch(notSaved);
  draw();
}

function statusText(run) {
  if (!run || (run.round === 1 && !doneCount(run))) return 'Not started';
  if (isOver(run) && !run.missed.length) return `Cleared, ${run.first} right on the first try`;
  return `${run.round === 1 ? '' : `Missed round ${run.round}: `}${doneCount(run)} of ${run.order.length} done, ${run.missed.length} missed`;
}

function deckCard(deck) {
  const run = runs[deck.id], item = make('li', 'pack');
  item.style.setProperty('--c', deck.color);
  const face = button('', () => { location.hash = encodeURIComponent(deck.id); }, 'face');
  const bar = make('div', 'bar'), fill = make('i');
  fill.style.width = (run ? 100 * doneCount(run) / run.order.length : 0) + '%';
  bar.append(fill);
  face.append(make('strong', '', deck.qs.length), make('span', '', 'questions'), make('h2', '', deck.name), make('span', '', statusText(run)), bar);
  const edit = make('div', 'edit');
  for (const [label, action] of [['Rename', rename], ['Delete', remove]]) {
    const b = button(label, () => action(deck));
    b.setAttribute('aria-label', `${label} ${deck.name}`);
    edit.append(b);
  }
  item.append(face, edit);
  return item;
}

function drawQuiz(deck, run) {
  const total = run.order.length, over = isOver(run), missed = run.missed.length;
  $('quiz').style.setProperty('--c', deck.color);
  $('quiz').style.setProperty('--tint', `light-dark(${deck.color},color-mix(in srgb,${deck.color} 55%,#fff))`);
  $('title').textContent = run.round === 1 ? deck.name : `${deck.name}, missed questions, round ${run.round}`;
  $('stat').textContent = over ? `${total} of ${total} done` : `Question ${run.pos + 1} of ${total}, ${run.right} right, ${missed} missed`;
  $('fill').style.width = 100 * doneCount(run) / total + '%';
  $('card').hidden = over;
  $('done').hidden = !over;

  if (over) {
    $('score').textContent = missed ? `${run.right} of ${total} right` : 'Deck cleared';
    $('summary').textContent = !missed ? `You got ${run.first} of ${deck.qs.length} right on the first try.`
      : missed === 1 ? '1 question missed. It comes back until you get it right.'
      : `${missed} questions missed. They come back in a new random order until you get every one right.`;
    $('again').textContent = !missed ? 'Restart entire deck' : missed === 1 ? 'Practise the missed question' : `Practise the missed ${missed} questions`;
    return;
  }

  const q = deck.qs[run.order[run.pos]], pick = run.pick;
  $('num').textContent = q.n;
  $('case').hidden = !(q.c && q.c.length);
  paragraphs($('facts'), q.c || []);
  paragraphs($('stem'), q.q);
  $('stem').lastElementChild.className = 'question';
  $('choices').replaceChildren(...q.o.map(([letter, text]) => {
    const b = button('', () => choose(letter)), body = make('span', '', text);
    b.append(make('b', '', letter), body);
    if (pick) {
      b.disabled = true;
      if (letter === q.a) { b.className = 'right'; body.append(make('em', '', pick === letter ? 'Your answer, correct' : 'Correct answer')); }
      else if (letter === pick) { b.className = 'wrong'; body.append(make('em', '', 'Your answer')); }
    }
    return b;
  }));
  $('feedback').hidden = !pick;
  if (!pick) return;
  $('verdict').textContent = pick === q.a ? 'Correct' : `Incorrect. The answer is ${q.a}.`;
  $('verdict').className = pick === q.a ? '' : 'bad';
  paragraphs($('why'), q.e.length ? q.e : ['No explanation in the source.']);
  $('next').textContent = run.pos + 1 < total ? 'Next question' : 'Finish round';
}

function draw() {
  const deck = adding ? null : currentDeck();
  // Opening a deck is not practice, so the new run is dated 0 and any imported progress beats it.
  if (deck && !runs[deck.id]) saveRun(deck.id, freshRun(deck.qs.length, 0));
  $('home').hidden = adding || !!deck;
  $('add').hidden = !adding;
  $('quiz').hidden = !deck;
  document.title = deck ? `${deck.name} · Question decks` : 'Question decks';
  if (deck) drawQuiz(deck, runs[deck.id]);
  else if (!adding) {
    $('list').replaceChildren(...decks.map(deckCard));
    $('backup').hidden = !decks.length;
  }
}

function showAdd(on) { adding = on; draw(); scrollTo(0, 0); if (on) $('src').focus(); }
const goHome = () => { location.hash = ''; };

$('import').onclick = () => $('file').click();
$('file').onchange = async () => { const files = [...$('file').files]; $('file').value = ''; await importFiles(files); };
$('backup').onclick = saveBackup;
$('paste').onclick = () => showAdd(true);
$('cancel').onclick = () => showAdd(false);
$('src').oninput = () => {
  const { good, bad, name } = parseQuestions($('src').value);
  if (good.length && !$('name').value) $('name').value = name;
  $('found').textContent = !good.length ? '' : `${good.length} ${good.length === 1 ? 'question' : 'questions'} found.`
    + (bad.length ? ` These have no usable choices or answer and will be left out: ${bad.join(', ')}.` : '');
};
$('build').onclick = async () => {
  const { good, name } = parseQuestions($('src').value);
  if (!good.length) { $('found').textContent = 'No questions found. Each one needs a number, lettered choices and a "Correct Answer" line.'; return; }
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const used = COLORS.map(c => decks.filter(d => d.color === c).length);
  const deck = { id, name: $('name').value.trim() || name || `Deck ${decks.length + 1}`, color: COLORS[used.indexOf(Math.min(...used))], qs: good };
  try { await change(d => d.put(deck, id)); }
  catch { $('found').textContent = 'The deck could not be saved in this browser.'; return; }
  decks = sorted([...decks, deck]);
  $('src').value = $('name').value = $('found').textContent = '';
  adding = false;
  location.hash = id;
};
$('all').onclick = goHome;
$('next').onclick = nextQuestion;
$('again').onclick = again;
$('restart').onclick = async () => {
  const deck = currentDeck();
  if (!await ask({ title: 'Restart the entire deck?', text: 'Your progress is cleared and every question is reshuffled.', yes: 'Restart', no: 'Keep going' })) return;
  saveRun(deck.id, freshRun(deck.qs.length));
  draw();
  scrollTo(0, 0);
};

addEventListener('hashchange', () => { adding = false; $('case').open = true; draw(); scrollTo(0, 0); });
addEventListener('keydown', e => {
  if (e.ctrlKey || e.metaKey || e.altKey || $('quiz').hidden || $('ask').open) return;
  if (/^[a-h]$/i.test(e.key)) choose(e.key.toUpperCase());
  else if (e.key === 'Enter' && !e.target.closest('button,summary,a')) { e.preventDefault(); nextQuestion(); }
});

async function refresh() {
  if (!database || adding || $('ask').open) return;
  await reload();
  draw();
}
if (otherTabs) otherTabs.onmessage = () => refresh().catch(() => {});

(async () => {
  try { database = await openDatabase(); await reload(); }
  catch { notice('This browser is blocking storage, so decks cannot be saved here. Private windows do this.'); }
  draw();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
