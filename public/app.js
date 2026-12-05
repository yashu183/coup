/* global io */
(() => {
  const socket = io();
  const $ = id => document.getElementById(id);
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const ROLE = { duke: 'Duke', assassin: 'Assassin', captain: 'Captain', ambassador: 'Ambassador', contessa: 'Contessa' };
  const ROLE_POWER = {
    duke: 'Tax +3 · blocks Foreign Aid',
    assassin: 'Pay 3 to assassinate',
    captain: 'Steal 2 · blocks stealing',
    ambassador: 'Exchange · blocks stealing',
    contessa: 'Blocks assassination',
  };
  const ACTIONS = [
    { type: 'income', label: 'Income', desc: '+1 coin', cost: 0, icon: 'coin' },
    { type: 'foreign_aid', label: 'Foreign Aid', desc: '+2 · Duke blocks', cost: 0, icon: 'coins' },
    { type: 'tax', label: 'Tax', desc: 'Duke · +3 coins', cost: 0, role: 'duke' },
    { type: 'steal', label: 'Steal', desc: 'Captain · take 2', cost: 0, role: 'captain', targeted: true },
    { type: 'assassinate', label: 'Assassinate', desc: 'Assassin · pay 3', cost: 3, role: 'assassin', targeted: true },
    { type: 'exchange', label: 'Exchange', desc: 'Ambassador · swap', cost: 0, role: 'ambassador' },
    { type: 'coup', label: 'Coup', desc: 'Pay 7 · unstoppable', cost: 7, targeted: true, icon: 'coup' },
  ];
  const ACTION_BY = Object.fromEntries(ACTIONS.map(a => [a.type, a]));

  // Avatars and emotes (indexes must stay in range of AVATAR_COUNT / EMOTE_COUNT in src/rooms.ts)
  const AVATARS = ['🦊', '🐺', '🦁', '🐯', '🐻', '🐼', '🦉', '🐸', '🐙', '🦄', '🐲', '🦅', '🐧', '🦈', '🐝', '👻'];
  const EMOTES = ['😂', '😱', '🤔', '😏', '👏', '🔥', '😤', '🫡'];
  const avatarOf = id => state?.room.members.find(m => m.id === id)?.avatar ?? 0;
  /** Round avatar badge. `ring` adds the countdown ring for whoever the game is waiting on. */
  function avatarHtml(idx, cls = '', ring = '') {
    const i = ((Number(idx) % AVATARS.length) + AVATARS.length) % AVATARS.length;
    const hue = (i * 45 + Math.floor(i / 8) * 22) % 360; // 16 distinct hues
    return `<span class="av ${cls}" style="--h:${hue}">${AVATARS[i]}${ring}</span>`;
  }

  // ---------- icons ----------
  const roleDot = (r, cls = '') => `<span class="role-dot ${r} ${cls}"><svg><use href="#art-${r}"/></svg></span>`;
  const roleChip = r => `<span class="claim-chip">${roleDot(r)}${ROLE[r]}</span>`;
  const coinIcon = '<svg><use href="#ico-coin"/></svg>';
  function actionIcon(a) {
    if (a.role) return roleDot(a.role, 'ico');
    if (a.icon === 'coup') return '<svg class="ico coup-ico"><use href="#ico-coup"/></svg>';
    return `<svg class="ico"><use href="#ico-${a.icon}"/></svg>`;
  }

  // ---------- settings spec (values must match SETTING_CHOICES on the server) ----------
  const secLabel = v => (v === 0 ? 'No limit' : v < 60 ? `${v} sec` : v === 60 ? '1 min' : `${v / 60} min`);
  const secOptions = vals => vals.map(v => ({ value: v, label: secLabel(v) }));
  const SETTINGS_SPEC = [
    { key: 'copies', label: 'Copies of each character', hint: 'How big the court deck is', stepper: { min: 3, max: 9 } },
    { key: 'twoPlayerRule', label: '2-player first-move rule', hint: 'Starting player gets 1 coin instead of 2', toggle: true },
    { key: 'responseSec', label: 'Reaction window', hint: 'Time to challenge or block, then auto-allow',
      options: secOptions([0, 10, 15, 20, 30, 45, 60]) },
    { key: 'turnSec', label: 'Turn time limit', hint: 'Takes Income if time runs out',
      options: secOptions([0, 30, 45, 60, 90, 120]) },
    { key: 'choiceSec', label: 'Card choice limit', hint: 'Losing a card or picking an exchange',
      options: secOptions([0, 15, 30, 45, 60]) },
  ];
  const SETTINGS_KEY = 'coup.settings';
  const savedSettings = () => { try { return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}; } catch { return {}; } };

  // ---------- session ----------
  // The seat this tab is playing (room code + secret token) lives in sessionStorage, which is
  // per tab and survives reloads. So one browser can play several rooms, or several seats, at once.
  // localStorage keeps a short list of recent seats so a closed tab can rejoin from the home screen.
  const SESSION_KEY = 'coup.session';
  const RECENT_KEY = 'coup.recent';
  const RECENT_MAX = 5;
  const RECENT_TTL = 6 * 60 * 60 * 1000; // rooms are swept after an hour idle, so older entries are dead
  migrateOldSession();
  let session = load();
  let state = null;
  let deadline = null;       // { end, total } in local clock
  let picking = null;        // action type awaiting a target
  let exchangeSel = [];      // indices selected during exchange

  // Animation memory (what the last render showed)
  const seenCoins = new Map();
  const seenCards = new Map();   // `${pid}:${i}` -> `${role}|${revealed}`
  let seenLogKey = '';
  let unread = 0;

  function load() { try { return JSON.parse(sessionStorage.getItem(SESSION_KEY)) || null; } catch { return null; } }
  function save(s) {
    session = s;
    if (s) { sessionStorage.setItem(SESSION_KEY, JSON.stringify(s)); rememberSeat(s); }
    else sessionStorage.removeItem(SESSION_KEY);
  }
  function recentSeats() {
    try {
      const list = JSON.parse(localStorage.getItem(RECENT_KEY)) || [];
      return list.filter(x => x && x.code && x.token && Date.now() - (x.at || 0) < RECENT_TTL);
    } catch { return []; }
  }
  function writeRecent(list) { localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, RECENT_MAX))); }
  function rememberSeat(s) {
    writeRecent([{ code: s.code, token: s.token, name: s.name, at: Date.now() }, ...recentSeats().filter(x => x.token !== s.token)]);
  }
  function forgetSeat(token) { writeRecent(recentSeats().filter(x => x.token !== token)); }
  /** Older versions kept the seat in localStorage (shared by all tabs). Move it to the recent list. */
  function migrateOldSession() {
    try {
      const old = JSON.parse(localStorage.getItem(SESSION_KEY));
      localStorage.removeItem(SESSION_KEY);
      if (old?.token && !sessionStorage.getItem(SESSION_KEY)) sessionStorage.setItem(SESSION_KEY, JSON.stringify(old));
    } catch { localStorage.removeItem(SESSION_KEY); }
  }

  const params = new URLSearchParams(location.search);
  if (params.get('room')) $('code').value = params.get('room').toUpperCase();
  $('name').value = localStorage.getItem('coup.name') || '';

  function toast(msg, info) {
    const t = $('toast'); t.textContent = msg; t.className = 'toast' + (info ? ' info' : '');
    clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), 2600);
  }

  function emit(ev, payload) {
    return new Promise(resolve => socket.emit(ev, payload, res => {
      if (!res?.ok) toast(res?.error || 'Something went wrong');
      resolve(res);
    }));
  }
  const move = m => emit('move', m);

  function getName() {
    const n = $('name').value.trim();
    if (!n) { toast('Enter your name first'); $('name').focus(); return null; }
    localStorage.setItem('coup.name', n);
    return n;
  }

  // ---------- avatar picker (home) ----------
  const savedAv = localStorage.getItem('coup.avatar');
  let myAvatar = savedAv === null ? NaN : Number(savedAv);
  if (!Number.isInteger(myAvatar) || myAvatar < 0 || myAvatar >= AVATARS.length) myAvatar = Math.floor(Math.random() * AVATARS.length);
  (function buildAvatarPicker() {
    const wrap = $('avatarPicker');
    wrap.innerHTML = AVATARS.map((_, i) =>
      `<button type="button" class="av-pick" role="radio" data-i="${i}" aria-label="Avatar ${i + 1}">${avatarHtml(i)}</button>`).join('');
    const sync = () => wrap.querySelectorAll('.av-pick').forEach(b => b.setAttribute('aria-checked', String(Number(b.dataset.i) === myAvatar)));
    wrap.onclick = e => {
      const b = e.target.closest('.av-pick'); if (!b) return;
      myAvatar = Number(b.dataset.i);
      localStorage.setItem('coup.avatar', String(myAvatar));
      sync();
      b.animate([{ transform: 'scale(1.25) rotate(-8deg)' }, { transform: 'none' }], { duration: 300, easing: 'ease-out' });
    };
    sync();
  })();

  // ---------- emotes ----------
  function buildEmoteBar(el) {
    el.innerHTML = EMOTES.map((e, i) => `<button type="button" class="emote" data-e="${i}" aria-label="React ${e}">${e}</button>`).join('');
    el.onclick = ev => {
      const b = ev.target.closest('.emote'); if (!b) return;
      socket.emit('emote', Number(b.dataset.e), () => {});
      b.animate([{ transform: 'scale(1.4)' }, { transform: 'none' }], { duration: 250 });
      if (el.classList.contains('popup')) el.classList.add('hidden');
    };
  }
  buildEmoteBar($('lobbyEmotes'));
  buildEmoteBar($('gameEmotes'));
  $('emoteFab').onclick = () => $('gameEmotes').classList.toggle('hidden');
  document.addEventListener('pointerdown', e => { if (!$('emoteDock').contains(e.target)) $('gameEmotes').classList.add('hidden'); });
  socket.on('emote', ({ from, e }) => {
    const seat = document.querySelector(`#seats .seat[data-id="${from}"]`) || seatEl(from);
    if (!seat || !EMOTES[e]) return;
    const r = seat.getBoundingClientRect();
    const el = document.createElement('div');
    el.className = 'float-emote'; el.textContent = EMOTES[e];
    el.style.left = `${r.left + r.width / 2 + (Math.random() - 0.5) * r.width * 0.4}px`;
    el.style.top = `${r.top + r.height / 2}px`;
    fx.append(el);
    el.animate([
      { transform: 'translate(-50%,-50%) scale(.4)', opacity: 0 },
      { transform: 'translate(-50%,-90%) scale(1.3)', opacity: 1, offset: 0.2 },
      { transform: 'translate(-50%,-260%) scale(1)', opacity: 0 },
    ], { duration: 1600, easing: 'cubic-bezier(.2,.7,.3,1)' }).finished.then(() => el.remove());
    sfx('pop');
  });

  // ---------- in-app dropdown ----------
  let ddSeq = 0;
  /** Themed single-select dropdown. options: [{ value, label, hint? }] */
  function createDropdown(options, onChange) {
    const id = `dd${++ddSeq}`;
    const root = document.createElement('div');
    root.className = 'dropdown';
    root.innerHTML = `
      <button type="button" class="dd-trigger" aria-haspopup="listbox" aria-expanded="false" aria-controls="${id}">
        <span class="dd-value"></span>
        <svg class="dd-chev" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
      <ul class="dd-menu hidden" role="listbox" id="${id}" tabindex="-1">
        ${options.map(o => `<li role="option" data-value="${o.value}"><span>${esc(o.label)}</span>${o.hint ? `<small>${esc(o.hint)}</small>` : ''}</li>`).join('')}
      </ul>`;
    const trigger = root.querySelector('.dd-trigger');
    const menu = root.querySelector('.dd-menu');
    const items = [...menu.children];
    let value = null, active = 0;

    const setActive = i => {
      active = (i + items.length) % items.length;
      items.forEach((li, j) => li.classList.toggle('active', j === active));
      items[active].scrollIntoView({ block: 'nearest' });
    };
    const isOpen = () => !menu.classList.contains('hidden');
    const open = () => {
      menu.classList.remove('hidden');
      trigger.setAttribute('aria-expanded', 'true');
      setActive(Math.max(0, items.findIndex(x => x.dataset.value === String(value))));
      menu.focus({ preventScroll: true });
    };
    const close = (refocus = true) => {
      if (!isOpen()) return;
      menu.classList.add('hidden');
      trigger.setAttribute('aria-expanded', 'false');
      if (refocus) trigger.focus({ preventScroll: true });
    };
    const set = v => {
      value = v;
      const o = options.find(x => String(x.value) === String(v)) || options[0];
      trigger.querySelector('.dd-value').textContent = o.label;
      items.forEach(li => li.setAttribute('aria-selected', String(li.dataset.value === String(o.value))));
    };
    const pick = li => {
      const o = options.find(x => String(x.value) === li.dataset.value);
      close();
      if (String(o.value) !== String(value)) { set(o.value); onChange(o.value); }
    };

    trigger.onclick = () => (isOpen() ? close() : open());
    trigger.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); open(); }
    });
    items.forEach((li, i) => { li.onclick = () => pick(li); li.onmousemove = () => setActive(i); });
    menu.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown') { e.preventDefault(); setActive(active + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(active - 1); }
      else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(items[active]); }
      else if (e.key === 'Escape') { e.preventDefault(); close(); }
      else if (e.key === 'Tab') close(false);
    });
    document.addEventListener('pointerdown', e => { if (!root.contains(e.target)) close(false); });

    return {
      el: root, set,
      setDisabled(d) { trigger.disabled = d; if (d) close(false); },
    };
  }

  // ---------- settings panel (built once, synced on each render) ----------
  // The host gets controls; everyone else sees plain values. The same panel lives in the lobby
  // and, during a game, inside the settings dialog (host changes there apply immediately).
  const settingControls = {};
  const displayValue = (spec, v) => {
    if (spec.stepper) return `${v} each · ${v * 5} cards`;
    if (spec.toggle) return v ? 'On' : 'Off';
    return spec.options.find(o => o.value === v)?.label ?? String(v);
  };

  function stepper(spec, onChange) {
    const { min, max } = spec.stepper;
    const el = document.createElement('div');
    el.className = 'stepper ctl';
    el.innerHTML = `<button type="button" class="step" data-d="-1" aria-label="Fewer copies">−</button>
      <span class="step-val"><b></b><small></small></span>
      <button type="button" class="step" data-d="1" aria-label="More copies">+</button>`;
    let value = min;
    const [dec, inc] = el.querySelectorAll('.step');
    const set = v => {
      value = v;
      el.querySelector('b').textContent = `${v} each`;
      el.querySelector('small').textContent = `${v * 5} cards${v === 3 ? ' · standard' : ''}`;
      dec.disabled = v <= min; inc.disabled = v >= max;
    };
    el.querySelectorAll('.step').forEach(b => b.onclick = () => {
      const v = Math.min(max, Math.max(min, value + Number(b.dataset.d)));
      if (v !== value) { set(v); onChange(v); }
    });
    return { el, set };
  }

  (function buildSettings() {
    const wrap = $('settings');
    for (const spec of SETTINGS_SPEC) {
      const row = document.createElement('div');
      row.className = 'setting';
      row.dataset.key = spec.key;
      row.innerHTML = `<div class="setting-text"><span>${esc(spec.label)}</span><small class="hint">${esc(spec.hint)}</small></div>`;
      const change = async v => {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...savedSettings(), [spec.key]: v }));
        const res = await emit('settings', { [spec.key]: v });
        if (!res?.ok && state) syncSettings(state.room.settings, state.room.hostId === state.you, !!state.game); // revert
      };
      let ctl;
      if (spec.toggle) {
        const sw = document.createElement('button');
        sw.type = 'button'; sw.className = 'switch ctl'; sw.setAttribute('role', 'switch');
        sw.setAttribute('aria-label', spec.label);
        sw.onclick = () => {
          const v = sw.getAttribute('aria-checked') !== 'true';
          sw.setAttribute('aria-checked', String(v));
          change(v);
        };
        ctl = { el: sw, set: v => sw.setAttribute('aria-checked', String(!!v)) };
      } else if (spec.stepper) {
        ctl = stepper(spec, change);
      } else {
        ctl = createDropdown(spec.options, change);
        ctl.el.classList.add('ctl');
      }
      const ro = document.createElement('span');
      ro.className = 'ro-value';
      row.append(ctl.el, ro);
      settingControls[spec.key] = { ...ctl, ro, row };
      wrap.append(row);
    }
    const chips = document.createElement('div');
    chips.className = 'rules-chips';
    chips.id = 'rulesChips';
    wrap.append(chips);
  })();

  const RULE_ICON = { copies: '🃏', twoPlayerRule: '⚖️', responseSec: '⚡', turnSec: '⏳', choiceSec: '🎯' };
  const RULE_SHORT = { copies: 'Deck', twoPlayerRule: '2-player rule', responseSec: 'Reaction', turnSec: 'Turn limit', choiceSec: 'Card choice' };

  function syncSettings(settings, isHost, inGame) {
    for (const spec of SETTINGS_SPEC) {
      const c = settingControls[spec.key];
      c.set(settings[spec.key]);
      c.ro.textContent = displayValue(spec, settings[spec.key]);
      const hint = c.row.querySelector('.hint');
      hint.textContent = spec.key === 'twoPlayerRule' && inGame ? 'Applies from the next game' : spec.hint;
    }
    $('rulesChips').innerHTML = SETTINGS_SPEC.map(spec => {
      const v = settings[spec.key];
      const val = spec.stepper ? `${v} each` : displayValue(spec, v);
      const sub = spec.stepper ? `${v * 5} cards` : spec.toggle ? (v ? '1st player: 1 coin' : 'everyone: 2 coins') : (v ? 'then auto' : 'take your time');
      return `<div class="rule-chip ${spec.toggle && !v ? 'off' : ''}" title="${esc(spec.hint)}">
        <span class="rule-icon">${RULE_ICON[spec.key]}</span>
        <span class="rule-txt"><small>${RULE_SHORT[spec.key]}</small><b>${esc(val)}</b><small>${sub}</small></span></div>`;
    }).join('');
    $('settings').classList.toggle('readonly', !isHost);
    const note = isHost ? (inGame ? 'Changes apply right away' : 'Applies to the next game') : 'Only the host can change these';
    $('settingsNote').textContent = note;
    $('settingsDlgNote').textContent = note;
  }

  /** Tell non-hosts what the host changed (they can't see the controls move). */
  let knownSettings = null;
  function announceSettings(s) {
    const prev = knownSettings;
    knownSettings = s.room.settings;
    if (!prev || s.room.hostId === s.you) return;
    const changed = SETTINGS_SPEC.filter(spec => prev[spec.key] !== s.room.settings[spec.key]);
    if (!changed.length) return;
    const host = s.room.members.find(m => m.id === s.room.hostId)?.name ?? 'Host';
    toast(`${host} changed ${changed.map(spec => `${spec.label.toLowerCase()} → ${displayValue(spec, s.room.settings[spec.key])}`).join(', ')}`, true);
  }

  // In-game settings dialog: the panel moves in while it's open and back to the lobby after.
  $('settingsBtn').onclick = () => {
    $('settingsSlot').append($('settings'));
    syncSettings(state.room.settings, state.room.hostId === state.you, !!state.game);
    $('settingsDialog').showModal();
  };
  $('settingsDialog').addEventListener('close', () => $('settingsHome').append($('settings')));

  // ---------- connection ----------
  // Reload once if the server was updated while this tab stayed open (the seat is kept in sessionStorage).
  let build = null;
  socket.on('hello', ({ build: b } = {}) => {
    if (build && b && b !== build) location.reload();
    build = b;
  });

  socket.on('connect', async () => {
    if (session) {
      const res = await new Promise(r => socket.emit('join', { code: session.code, name: session.name, token: session.token }, r));
      if (!res?.ok) { forgetSeat(session.token); save(null); state = null; render(); }
    }
  });
  socket.on('disconnect', () => toast('Connection lost — reconnecting…', true));
  // Each state carries the game's recent events. New ones are played as animations
  // first; the state itself is only rendered once they finish (so reveals land on cue).
  let lastSeq = 0;
  let queue = [];
  let playing = false;
  let incoming = null;

  socket.on('state', s => {
    const d = s.room.deadline;
    const entry = { s, deadline: d ? { end: Date.now() + (d.at - d.now), total: d.total } : null };
    announceSettings(s);
    const evs = s.game?.events || [];
    const maxSeq = evs.length ? evs[evs.length - 1].seq : 0;
    if (!s.game) { lastSeq = 0; queue = []; }
    else if (maxSeq < lastSeq) lastSeq = 0;                       // a new game started ("Play again")
    else if (!state?.game && !(state && evs[0]?.seq === 1)) lastSeq = maxSeq; // reload / rejoin mid-game: don't replay
    const fresh = evs.filter(e => e.seq > lastSeq);
    lastSeq = maxSeq;
    incoming = entry;
    if (fresh.length > 14 || document.hidden) queue = []; else queue.push(...fresh);
    pump();
  });

  async function pump() {
    if (playing) return;
    playing = true;
    document.body.classList.toggle('animating', queue.length > 0);
    while (queue.length) {
      const e = queue.shift();
      if (document.hidden) continue;
      try { await play(e); } catch (err) { console.error('animation failed', err); }
    }
    playing = false;
    document.body.classList.remove('animating');
    if (incoming) { const x = incoming; incoming = null; applyState(x); }
  }

  function applyState({ s, deadline: dl }, quiet = false) {
    const prev = state;
    const prevPhase = prev?.game?.phase?.kind;
    state = s;
    deadline = dl;
    if (s.game?.phase.kind !== 'exchange') exchangeSel = [];
    if (s.game?.phase.kind !== 'action' || prevPhase !== 'action') picking = null;
    if (!s.game) { seenCoins.clear(); seenCards.clear(); seenLogKey = ''; unread = 0; stageClose(); resultsCache = null; }
    render();
    // Big "your turn" cue when the turn comes to you.
    const g = s.game;
    const myTurnNow = g?.phase.kind === 'action' && g.turnPlayer === s.you;
    const wasMyTurn = prev?.game?.phase.kind === 'action' && prev.game.turnPlayer === s.you;
    if (myTurnNow && !wasMyTurn && !quiet) { banner('<div class="b-main">YOUR TURN</div>', 'turn', 900); sfx('turn'); }
  }

  // ---------- buttons ----------
  $('createBtn').onclick = async () => {
    const name = getName(); if (!name) return;
    const res = await emit('create', { name, settings: savedSettings(), avatar: myAvatar });
    if (res?.ok) { save({ code: res.code, token: res.token, name }); render(); }
  };
  $('joinBtn').onclick = async () => {
    const name = getName(); if (!name) return;
    const code = $('code').value.trim().toUpperCase();
    if (code.length !== 4) return toast('Enter the 4-letter room code');
    const res = await emit('join', { code, name, avatar: myAvatar });
    if (res?.ok) { save({ code: res.code, token: res.token, name }); render(); }
  };
  $('code').addEventListener('keydown', e => { if (e.key === 'Enter') $('joinBtn').click(); });
  $('name').addEventListener('keydown', e => { if (e.key === 'Enter') $('createBtn').click(); });
  $('startBtn').onclick = () => emit('start');
  const leaveRoom = async () => {
    await emit('leave');
    if (session) forgetSeat(session.token);
    save(null); state = null; render();
  };
  $('leaveBtn').onclick = leaveRoom;
  $('helpBtn').onclick = () => $('help').showModal();

  const inviteUrl = () => `${location.origin}${location.pathname}?room=${state.room.code}`;
  const COPY_ICON = $('copyIcon').innerHTML;
  const CHECK_ICON = '<path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>';
  $('copyBtn').onclick = async () => {
    try { await copyText(inviteUrl()); } catch { return toast('Could not copy — the code is ' + state.room.code); }
    $('copyBtn').classList.add('copied'); $('copyIcon').innerHTML = CHECK_ICON; $('copyText').textContent = 'Link copied';
    clearTimeout(copyText.t);
    copyText.t = setTimeout(() => {
      $('copyBtn').classList.remove('copied'); $('copyIcon').innerHTML = COPY_ICON; $('copyText').textContent = 'Copy invite link';
    }, 1800);
  };
  if (navigator.share) $('shareBtn').classList.remove('hidden');
  $('shareBtn').onclick = async () => {
    try { await navigator.share({ title: 'Join my Coup game', url: inviteUrl() }); } catch { /* cancelled */ }
  };
  /** Clipboard API needs HTTPS/localhost. Fall back to execCommand over plain HTTP on a LAN IP. */
  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    const ta = document.createElement('textarea');
    ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy'); ta.remove();
    if (!ok) throw new Error('copy failed');
  }

  // Log drawer (phones). On wide screens it's a sidebar and these buttons are hidden.
  const setLogOpen = open => {
    $('logPanel').classList.toggle('open', open);
    $('logScrim').classList.toggle('open', open);
    if (open) { unread = 0; updateBadge(); }
  };
  $('logBtn').onclick = () => setLogOpen(true);
  $('logClose').onclick = () => setLogOpen(false);
  $('logScrim').onclick = () => setLogOpen(false);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') setLogOpen(false); });
  const updateBadge = () => { $('logBadge').textContent = unread; $('logBadge').classList.toggle('hidden', !unread); };

  // ---------- sound (synthesized, no assets) ----------
  let audio = null;
  let muted = localStorage.getItem('coup.muted') === '1';
  const syncSoundBtn = () => { $('soundBtn').textContent = muted ? '🔇' : '🔊'; };
  syncSoundBtn();
  $('soundBtn').onclick = () => { muted = !muted; localStorage.setItem('coup.muted', muted ? '1' : '0'); syncSoundBtn(); };
  document.addEventListener('pointerdown', () => {
    if (!audio) { try { audio = new (window.AudioContext || window.webkitAudioContext)(); } catch { /* no audio */ } }
    else if (audio.state === 'suspended') audio.resume();
  }, { capture: true });

  function tone(freq, start, dur, type = 'sine', vol = 0.12, slideTo) {
    const t = audio.currentTime + start;
    const o = audio.createOscillator(), gn = audio.createGain();
    o.type = type; o.frequency.setValueAtTime(freq, t);
    if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t + dur);
    gn.gain.setValueAtTime(0.0001, t);
    gn.gain.exponentialRampToValueAtTime(vol, t + 0.01);
    gn.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(gn).connect(audio.destination);
    o.start(t); o.stop(t + dur + 0.02);
  }
  function noise(start, dur, vol = 0.08, hp = 1500) {
    const t = audio.currentTime + start;
    const buf = audio.createBuffer(1, Math.ceil(audio.sampleRate * dur), audio.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / data.length);
    const src = audio.createBufferSource(), f = audio.createBiquadFilter(), gn = audio.createGain();
    src.buffer = buf; f.type = 'highpass'; f.frequency.value = hp; gn.gain.value = vol;
    src.connect(f).connect(gn).connect(audio.destination);
    src.start(t);
  }
  function sfx(name) {
    if (muted || !audio || audio.state !== 'running') return;
    switch (name) {
      case 'coin': tone(1320, 0, 0.12, 'triangle', 0.08); tone(1760, 0.05, 0.15, 'triangle', 0.06); break;
      case 'card': noise(0, 0.12, 0.06, 2500); break;
      case 'flip': noise(0, 0.08, 0.07, 1200); tone(520, 0.04, 0.12, 'triangle', 0.06); break;
      case 'stamp': tone(110, 0, 0.25, 'sine', 0.25, 55); noise(0, 0.1, 0.1, 400); break;
      case 'challenge': tone(220, 0, 0.12, 'sawtooth', 0.07); tone(330, 0.1, 0.18, 'sawtooth', 0.07); break;
      case 'bluff': tone(300, 0, 0.35, 'sawtooth', 0.07, 120); break;
      case 'proof': tone(523, 0, 0.12, 'triangle', 0.1); tone(659, 0.1, 0.12, 'triangle', 0.1); tone(784, 0.2, 0.25, 'triangle', 0.1); break;
      case 'block': tone(392, 0, 0.1, 'square', 0.05); tone(392, 0.12, 0.18, 'square', 0.05); break;
      case 'slash': noise(0, 0.22, 0.12, 3000); tone(900, 0, 0.2, 'sawtooth', 0.04, 200); break;
      case 'boom': tone(80, 0, 0.5, 'sine', 0.3, 40); noise(0, 0.3, 0.12, 200); break;
      case 'turn': tone(660, 0, 0.1, 'sine', 0.08); tone(880, 0.09, 0.16, 'sine', 0.08); break;
      case 'tick': tone(1000, 0, 0.04, 'square', 0.03); break;
      case 'pop': tone(700, 0, 0.08, 'sine', 0.06, 1100); break;
      case 'join': tone(523, 0, 0.1, 'triangle', 0.07); tone(784, 0.08, 0.14, 'triangle', 0.07); break;
      case 'win': [523, 659, 784, 1047].forEach((f, i) => tone(f, i * 0.12, 0.3, 'triangle', 0.1)); break;
    }
  }

  // ---------- animation helpers ----------
  const fx = $('fx');
  const stage = $('stage');
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const seatEl = pid => (pid === state?.you ? $('me') : document.querySelector(`.opp[data-id="${pid}"]`));
  const seatCard = (pid, i) => seatEl(pid)?.querySelectorAll('.cards .card')[i];
  const deckEl = () => $('deckPile');
  const bankEl = () => $('treasury');
  const nm = id => (id === state?.you ? 'You' : esc(state?.game?.players.find(p => p.id === id)?.name ?? '?'));
  const center = el => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
  const backCardHtml = (i, cls = '') => `<div class="card back ${cls}" data-i="${i}"><svg class="art"><use href="#art-back"/></svg></div>`;
  const faceCardHtml = (r, cls = '') => `<div class="card face ${r} ${cls}"><svg class="art"><use href="#art-${r}"/></svg><span class="cname">${ROLE[r]}</span></div>`;
  const COIN_HTML = '<svg class="fly-coin"><use href="#ico-coin"/></svg>';

  /** Fly some HTML from one element to another along an arc. */
  function fly(html, from, to, { dur = 600, delay = 0, cls = '', s0 = 1, s1 = 1, arc = 50, spin = 0 } = {}) {
    if (!from || !to) return wait(dur + delay);
    const a = center(from), b = center(to);
    const el = document.createElement('div');
    el.className = `flyer ${cls}`; el.innerHTML = html;
    el.style.left = `${a.x}px`; el.style.top = `${a.y}px`;
    fx.append(el);
    const dx = b.x - a.x, dy = b.y - a.y;
    const anim = el.animate([
      { transform: `translate(-50%,-50%) scale(${s0}) rotate(0deg)`, opacity: 0 },
      { opacity: 1, offset: 0.12 },
      { transform: `translate(calc(-50% + ${dx / 2}px), calc(-50% + ${dy / 2 - arc}px)) scale(${Math.max(s0, s1) * 1.12}) rotate(${spin / 2}deg)`, offset: 0.5 },
      { transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(${s1}) rotate(${spin}deg)`, opacity: 1 },
    ], { duration: dur, delay, easing: 'cubic-bezier(.45,0,.25,1)', fill: 'both' });
    return anim.finished.then(() => el.remove());
  }

  /** Stamped center banner. Resolves after it has gone. */
  function banner(html, cls = '', ms = 900) {
    const el = document.createElement('div');
    el.className = `banner ${cls}`; el.innerHTML = html;
    fx.append(el);
    return wait(ms).then(() => { el.classList.add('out'); return wait(220); }).then(() => el.remove());
  }

  /** A stamp placed over a seat (e.g. OUT). */
  function seatStamp(pid, html, cls, ms) {
    const seat = seatEl(pid); if (!seat) return wait(ms);
    const r = seat.getBoundingClientRect();
    const el = document.createElement('div');
    el.className = `seat-stamp ${cls}`; el.innerHTML = html;
    Object.assign(el.style, { left: `${r.left + r.width / 2}px`, top: `${r.top + r.height / 2}px` });
    fx.append(el);
    return wait(ms).then(() => el.remove());
  }

  function shake(el, strong = false) {
    el?.animate([
      { transform: 'translateX(0)' }, { transform: `translateX(${strong ? -10 : -6}px) rotate(-1deg)` },
      { transform: `translateX(${strong ? 10 : 6}px) rotate(1deg)` }, { transform: `translateX(${strong ? -7 : -4}px)` },
      { transform: 'translateX(0)' },
    ], { duration: 420, easing: 'ease-out' });
  }
  function glow(el, cls, ms) { if (!el) return; el.classList.add(cls); setTimeout(() => el.classList.remove(cls), ms); }

  function stageOpen(mode, title, cards, cls = '') {
    stage.dataset.mode = mode;
    stage.className = `stage ${cls}`;
    stage.innerHTML = `<div class="stage-box"><div class="stage-title">${title}</div><div class="stage-cards">${cards}</div></div>`;
  }
  function stageClose() { stage.className = 'stage hidden'; stage.dataset.mode = ''; stage.innerHTML = ''; }
  const stageTitle = html => { const t = stage.querySelector('.stage-title'); if (t) t.innerHTML = html; };

  function confetti() {
    const colors = ['#e3b341', '#8e5bd8', '#2f7fd1', '#3aa877', '#d0465e', '#fff'];
    for (let i = 0; i < 90; i++) {
      const el = document.createElement('div');
      el.className = 'confetti';
      el.style.left = `${Math.random() * 100}vw`;
      el.style.background = colors[i % colors.length];
      fx.append(el);
      const drift = (Math.random() - 0.5) * 240;
      el.animate([
        { transform: 'translate(0,-20px) rotate(0deg)', opacity: 1 },
        { transform: `translate(${drift}px, 105vh) rotate(${Math.random() * 900}deg)`, opacity: 0.9 },
      ], { duration: 2200 + Math.random() * 1800, delay: Math.random() * 500, easing: 'cubic-bezier(.2,.6,.4,1)', fill: 'both' })
        .finished.then(() => el.remove());
    }
  }

  // ---------- event animations (durations match ANIM_MS in src/rooms.ts) ----------
  async function play(e) {
    const you = state?.you;
    switch (e.type) {
      case 'start': {
        // Render the table first, then deal every card from the deck.
        if (incoming) { const x = incoming; incoming = null; applyState(x, true); }
        const cards = [...document.querySelectorAll('.opp .cards .card, #me .cards .card')];
        cards.forEach(c => { c.style.visibility = 'hidden'; });
        await wait(150);
        await Promise.all(cards.map((c, i) => fly(backCardHtml(0, 'mini-card'), deckEl(), c, { dur: 480, delay: i * 110, s1: 1 })
          .then(() => { c.style.visibility = ''; sfx('card'); if (c.closest('#me')) c.classList.add('flip'); })));
        const g = state?.game;
        if (g?.phase.kind === 'action' && g.turnPlayer === state.you) {
          sfx('turn');
          await banner('<div class="b-main">YOUR TURN</div>', 'turn', 900);
        }
        return;
      }
      case 'action': {
        const a = ACTION_BY[e.action];
        const art = a.role
          ? `<div class="banner-art ${a.role}"><svg><use href="#art-${a.role}"/></svg></div>`
          : `<div class="banner-art plain">${a.icon === 'coup' ? '<svg class="coup-ico"><use href="#ico-coup"/></svg>' : `<svg><use href="#ico-${a.icon}"/></svg>`}</div>`;
        glow(seatEl(e.actor), 'acting', 1000);
        sfx(a.role ? 'card' : 'tick');
        return banner(`${art}<div><div class="b-sub">${nm(e.actor)}${a.role ? ` claim${e.actor === you ? '' : 's'} ${ROLE[a.role]}` : ''}</div>
          <div class="b-main">${a.label}${e.target ? ` <span class="b-arrow">→</span> ${nm(e.target)}` : ''}</div></div>`, 'action', 800);
      }
      case 'coins': {
        const n = Math.min(Math.abs(e.delta), 5);
        const seat = seatEl(e.player)?.querySelector('.coins') || seatEl(e.player);
        const other = e.from ? (seatEl(e.from)?.querySelector('.coins') || seatEl(e.from)) : bankEl();
        const [from, to] = e.delta > 0 ? [other, seat] : [seat, bankEl()];
        glow(bankEl(), 'pile-pulse', 600);
        await Promise.all(Array.from({ length: n }, (_, i) =>
          fly(COIN_HTML, from, to, { dur: 520, delay: i * 90, arc: 40, spin: 360 }).then(() => sfx('coin'))));
        return wait(120);
      }
      case 'strike': {
        const target = seatEl(e.target);
        if (e.action === 'assassinate') {
          sfx('slash');
          await fly('<svg class="fly-dagger"><use href="#ico-dagger"/></svg>', seatEl(e.actor), target, { dur: 650, s0: 0.8, s1: 1.6, arc: 30, spin: 20 });
        } else {
          sfx('boom');
          await seatStamp(e.target, '<svg class="crosshair"><use href="#ico-coup"/></svg>', 'aim', 500);
        }
        shake(target, true); glow(target, 'hit', 700);
        return wait(450);
      }
      case 'block': {
        glow(seatEl(e.by), 'acting', 1100);
        sfx('block');
        return banner(`<div class="banner-art ${e.role}"><svg><use href="#art-${e.role}"/></svg></div>
          <div><div class="b-sub">${nm(e.by)} block${e.by === you ? '' : 's'} as ${ROLE[e.role]}</div><div class="b-main">BLOCK!</div></div>`, 'block', 1000);
      }
      case 'challenge': {
        sfx('challenge');
        shake(seatEl(e.claimant));
        return banner(`<div class="b-main">CHALLENGE!</div><div class="b-sub">${nm(e.by)} doubt${e.by === you ? '' : 's'} ${nm(e.claimant)}${e.claimant === you ? 'r' : "'s"} ${ROLE[e.role]}</div>`, 'challenge', 1000);
      }
      case 'proof': {
        // The claimant shows the card to everyone, it goes back into the deck, and a new card is drawn.
        stageOpen('proof', `${nm(e.player)} ${e.player === you ? 'have' : 'has'} the <b>${ROLE[e.role]}</b>!`, faceCardHtml(e.role, 'stage-card reveal'), 'good');
        sfx('proof');
        await wait(1300);
        const shown = stage.querySelector('.card');
        const r = shown?.getBoundingClientRect();
        stageClose();
        if (r) {
          const ghost = document.createElement('div');
          Object.assign(ghost.style, { position: 'fixed', left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
          fx.append(ghost);
          await fly(faceCardHtml(e.role, 'mini-card'), ghost, deckEl(), { dur: 520, s0: 1.6, s1: 0.4 });
          ghost.remove();
        }
        sfx('card');
        await fly(backCardHtml(0, 'mini-card'), deckEl(), seatCard(e.player, e.index), { dur: 520 });
        return wait(100);
      }
      case 'bluff': {
        sfx('bluff');
        shake(seatEl(e.player), true);
        return banner(`<div class="banner-art ${e.role} crossed"><svg><use href="#art-${e.role}"/></svg></div>
          <div><div class="b-main">BLUFF!</div><div class="b-sub">${nm(e.player)} didn't have the ${ROLE[e.role]}</div></div>`, 'bluff', 1000);
      }
      case 'blocked':
        return banner(`<div class="b-sub">The block stands</div><div class="b-main small">${ACTION_BY[e.action].label} fails</div>`, 'muted-banner', 800);
      case 'lose': {
        if (e.player === you) {
          // The chooser sees their own screen; their card flips in place on the next render.
          sfx('flip');
          return wait(250);
        }
        // Everyone else: the cards shuffle in the center until the chosen one turns over.
        const p = state?.game?.players.find(x => x.id === e.player);
        if (stage.dataset.mode !== `choose:${e.player}`) {
          const hidden = (p?.cards || []).map((c, i) => (c.revealed ? '' : backCardHtml(i, 'stage-card'))).join('') || backCardHtml(e.index, 'stage-card');
          stageOpen(`choose:${e.player}`, `${nm(e.player)} must lose a card…`, hidden, 'shuffling');
          await wait(700);
        }
        stage.classList.remove('shuffling');
        const slot = stage.querySelector(`.card[data-i="${e.index}"]`) || stage.querySelector('.card');
        if (slot) slot.outerHTML = faceCardHtml(e.role, 'stage-card reveal');
        stage.querySelectorAll('.card.back').forEach(c => c.classList.add('fade'));
        stageTitle(`${nm(e.player)} loses the <b>${ROLE[e.role]}</b>`);
        stage.classList.add('bad');
        sfx('flip');
        await wait(1000);
        const shown = stage.querySelector('.card.face');
        const r = shown?.getBoundingClientRect();
        stageClose();
        if (r) {
          const ghost = document.createElement('div');
          Object.assign(ghost.style, { position: 'fixed', left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
          fx.append(ghost);
          await fly(faceCardHtml(e.role, 'mini-card'), ghost, seatCard(e.player, e.index), { dur: 560, s0: 1.6, s1: 1 });
          ghost.remove();
        }
        return;
      }
      case 'out':
        sfx('stamp');
        return seatStamp(e.player, 'OUT', 'out', 1100);
      case 'draw':
        await Promise.all(Array.from({ length: e.count }, (_, i) =>
          fly(backCardHtml(0, 'mini-card'), deckEl(), seatEl(e.player), { dur: 520, delay: i * 140 }).then(() => sfx('card'))));
        return wait(150);
      case 'exchanged':
        await Promise.all(Array.from({ length: e.count }, (_, i) =>
          fly(backCardHtml(0, 'mini-card'), seatEl(e.player), deckEl(), { dur: 480, delay: i * 140 }).then(() => sfx('card'))));
        return wait(100);
      case 'timeout':
        sfx('tick');
        return banner(`<div class="b-main small">⏰ Time's up</div><div class="b-sub">${nm(e.player)}</div>`, 'muted-banner', 800);
      case 'win':
        confetti(); sfx('win');
        return wait(300);
    }
  }

  /** Home screen: rejoin buttons for seats from tabs that were closed. */
  function renderRecent() {
    const list = recentSeats();
    $('recent').classList.toggle('hidden', !list.length);
    $('recentList').innerHTML = list.map(x =>
      `<button class="recent-item" data-token="${esc(x.token)}"><span>Room <strong>${esc(x.code)}</strong></span><span class="muted">as ${esc(x.name)} · Rejoin →</span></button>`).join('');
    $('recentList').querySelectorAll('.recent-item').forEach(b => b.onclick = async () => {
      const seat = list.find(x => x.token === b.dataset.token);
      const res = await new Promise(r => socket.emit('join', { code: seat.code, name: seat.name, token: seat.token }, r));
      if (res?.ok) { save({ code: res.code, token: res.token, name: seat.name }); render(); }
      else { toast(res?.error === 'Room not found' ? `Room ${seat.code} has closed` : (res?.error || 'Could not rejoin')); forgetSeat(seat.token); renderRecent(); }
    });
  }

  // ---------- rendering ----------
  function show(id) {
    for (const s of ['home', 'lobby', 'game']) $(s).classList.toggle('hidden', s !== id);
    document.body.classList.toggle('in-game', id === 'game');
    $('emoteDock').classList.toggle('hidden', id !== 'game');
  }

  function render() {
    if (!state || !session) { renderRecent(); return show('home'); }
    if (!state.game) return renderLobby();
    renderGame();
  }

  const seenSeats = new Set();
  function renderLobby() {
    show('lobby');
    const { room, you } = state;
    $('lobbyCode').textContent = room.code;
    if ($('codeTiles').dataset.code !== room.code) {
      $('codeTiles').dataset.code = room.code;
      $('codeTiles').innerHTML = [...room.code].map((ch, i) => `<span class="tile" style="--i:${i}">${esc(ch)}</span>`).join('');
    }
    // Seats: everyone at the table, then empty chairs up to 6.
    const host = room.members.find(m => m.id === room.hostId);
    const fresh = room.members.filter(m => !seenSeats.has(m.id));
    if (seenSeats.size && fresh.some(m => m.id !== you)) sfx('join');
    const seats = room.members.map(m => {
      const isNew = !seenSeats.has(m.id); seenSeats.add(m.id);
      return `<div class="seat ${m.connected ? '' : 'offline'} ${m.id === you ? 'me' : ''} ${isNew ? 'new' : ''}" data-id="${m.id}">
        ${m.id === room.hostId ? '<span class="crown" title="Host">👑</span>' : ''}
        ${avatarHtml(m.avatar, 'big')}
        <span class="seat-name">${esc(m.name)}${m.id === you ? ' <small>(you)</small>' : ''}</span>
        <span class="seat-meta">${m.wins ? `<span class="wins" title="Games won in this room">🏆 ${m.wins}</span>` : ''}${m.connected ? '' : '<span class="off">offline</span>'}</span>
      </div>`;
    });
    for (let i = room.members.length; i < 6; i++) {
      seats.push(`<button type="button" class="seat empty" data-invite title="Copy invite link"><span class="plus">+</span><span class="seat-name">Invite</span></button>`);
    }
    $('seats').innerHTML = seats.join('');
    $('seats').querySelectorAll('[data-invite]').forEach(b => b.onclick = () => $('copyBtn').click());
    $('seatCount').textContent = `${room.members.length}/6 seated`;

    const isHost = room.hostId === you;
    if ($('settingsDialog').open) $('settingsDialog').close();
    syncSettings(room.settings, isHost, false);
    const n = room.members.filter(m => m.connected).length;
    $('startBtn').classList.toggle('hidden', !isHost);
    $('startBtn').disabled = n < 2;
    const dots = '<span class="dots"><i></i><i></i><i></i></span>';
    $('lobbyStatus').innerHTML = n < 2
      ? `<span class="mini-shuffle"><i></i><i></i></span><span><span>Waiting for players${dots}</span><small>Share the code — 2 to 6 can play</small></span>`
      : isHost ? `<span class="ready-badge">✓</span><span><span>${n} players at the table</span><small>Deal when everyone's ready</small></span>`
      : `<span class="mini-shuffle"><i></i><i></i></span><span><span>Waiting for ${host ? `${avatarHtml(host.avatar, 'tiny')} ${esc(host.name)}` : 'the host'} to deal${dots}</span><small>${n} players at the table</small></span>`;
    renderTimer();
  }

  const nameOf = id => state.game.players.find(p => p.id === id)?.name ?? '?';

  /** One card. `pid`/`i` identify it so a reveal or swap can animate once. */
  function cardHtml(c, pid, i, { extra = '', attrs = '', big = false } = {}) {
    const key = `${pid}:${i}`;
    const sig = `${c.role}|${c.revealed}`;
    const prev = seenCards.get(key);
    const flip = prev !== undefined && prev !== sig && c.role ? 'flip' : '';
    seenCards.set(key, sig);
    if (!c.role) return `<div class="card back ${extra}" ${attrs}><svg class="art"><use href="#art-back"/></svg></div>`;
    return `<div class="card face ${c.role} ${c.revealed ? 'revealed' : ''} ${flip} ${extra}" ${attrs}>
      <svg class="art"><use href="#art-${c.role}"/></svg><span class="cname">${ROLE[c.role]}</span>
      ${big && !c.revealed ? `<span class="power">${ROLE_POWER[c.role]}</span>` : ''}</div>`;
  }

  /** Coin counter that pops and shows +N / -N when it changes. */
  function coinsHtml(p) {
    const prev = seenCoins.get(p.id);
    seenCoins.set(p.id, p.coins);
    const diff = prev === undefined ? 0 : p.coins - prev;
    const delta = diff ? `<span class="delta ${diff > 0 ? 'up' : 'down'}">${diff > 0 ? '+' : ''}${diff}</span>` : '';
    return `<span class="coins ${diff ? 'bump' : ''}">${coinIcon}${p.coins}${delta}</span>`;
  }

  // ---------- end of game: podium + awards ----------
  let resultsCache = null;
  /** Built once per finished game so its entrance animation plays once. */
  function resultsEl(g, you) {
    const key = `${g.phase.winner}|${(g.outOrder || []).join(',')}|${g.events.at(-1)?.seq}`;
    if (resultsCache?.key === key) return resultsCache.el;
    const placing = [g.phase.winner, ...[...(g.outOrder || [])].reverse()];
    const nameFor = id => (id === you ? 'You' : esc(g.players.find(p => p.id === id)?.name ?? '?'));
    const podium = [1, 0, 2].filter(i => placing[i]).map(i => `
      <div class="podium-col place-${i + 1}" style="--d:${[1, 0, 2].indexOf(i)}">
        ${avatarHtml(avatarOf(placing[i]), 'big')}
        <span class="pod-name">${nameFor(placing[i])}</span>
        <div class="pod-block"><span class="medal">${['🥇', '🥈', '🥉'][i]}</span></div>
      </div>`).join('');
    const awards = computeAwards(g).map((a, i) => `
      <div class="award" style="--d:${i}">
        <span class="award-icon">${a.icon}</span>
        <span class="award-txt"><b>${a.title}</b><span>${avatarHtml(avatarOf(a.id), 'tiny')} ${nameFor(a.id)} · ${a.detail}</span></span>
      </div>`).join('');
    const el = document.createElement('div');
    el.className = 'results';
    el.innerHTML = `<div class="podium">${podium}</div>${awards ? `<div class="awards">${awards}</div>` : ''}`;
    setTimeout(() => el.classList.add('settled'), 3000); // stop entrance animations replaying on re-render
    resultsCache = { key, el };
    return el;
  }

  function computeAwards(g) {
    const S = g.stats || {};
    const ids = g.players.map(p => p.id);
    const top = (f, min = 1) => {
      let best = null, v = -Infinity;
      for (const id of ids) { const x = f(S[id] || {}); if (x > v) { v = x; best = id; } }
      return v >= min ? { id: best, v } : null;
    };
    const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
    const out = [];
    const add = (icon, title, r, detail) => { if (r) out.push({ icon, title, id: r.id, detail: detail(r.v) }); };
    add('🎭', 'Master Bluffer', top(s => (s.bluffs || 0) - (s.bluffsCaught || 0)), v => `${plural(v, 'bluff')} got away`);
    add('🔍', 'Lie Detector', top(s => s.challengesWon || 0), v => `caught ${plural(v, 'lie')}`);
    add('💰', 'Tycoon', top(s => s.coinsGained || 0), v => `${v} coins earned`);
    add('🗡️', 'Executioner', top(s => s.cardsTaken || 0), v => `${plural(v, 'card')} taken`);
    add('😇', 'Honest Soul', top(s => ((s.bluffs || 0) === 0 ? s.claims || 0 : 0), 2), v => `${v} claims, all true`);
    add('🤡', 'Caught Red-Handed', top(s => s.bluffsCaught || 0), v => `${plural(v, 'bluff')} exposed`);
    return out;
  }

  /** Who the game is waiting on right now (gets the countdown ring). */
  function waitingOn(g) {
    const ph = g.phase;
    if (ph.kind === 'respond') return ph.waiting;
    if (ph.kind === 'action') return [g.turnPlayer];
    if (ph.kind === 'lose' || ph.kind === 'exchange') return [ph.player];
    return [];
  }
  /** SVG ring that drains over the remaining time (pure CSS animation, no per-frame JS). */
  function ringHtml(active) {
    if (!active) return '';
    if (!deadline) return '<svg class="ring idle" viewBox="0 0 40 40"><circle cx="20" cy="20" r="18" pathLength="100"/></svg>';
    const left = deadline.end - Date.now();
    const elapsed = deadline.total - left;
    return `<svg class="ring" viewBox="0 0 40 40"><circle cx="20" cy="20" r="18" pathLength="100"
      style="animation-duration:${deadline.total}ms;animation-delay:${-elapsed}ms"/></svg>`;
  }

  function renderGame() {
    show('game');
    const { room, you, game: g } = state;
    const ph = g.phase;
    const me = g.players.find(p => p.id === you);
    const myTurn = g.turnPlayer === you && ph.kind === 'action';
    const member = id => room.members.find(m => m.id === id);

    $('gameCode').textContent = room.code;
    $('deckCount').textContent = g.deckCount;
    $('copiesInfo').textContent = `${room.settings.copies} of each`;

    const waiting = ph.kind === 'over' ? [] : waitingOn(g);
    // Opponents
    const opps = g.players.filter(p => p.id !== you);
    $('opponents').style.setProperty('--n', opps.length);
    $('opponents').innerHTML = opps.map((p, oi) => {
      const lift = Math.round((1 - Math.sin(Math.PI * (oi + 0.5) / opps.length)) * 34);
      const targetable = picking && p.alive;
      const off = member(p.id)?.connected === false ? '<span class="off">offline</span>' : '';
      return `<div class="opp ${g.turnPlayer === p.id ? 'turn' : ''} ${p.alive ? '' : 'out'} ${targetable ? 'targetable' : ''}" data-id="${p.id}" style="--y:${lift}px">
        <div class="nm"><span class="who">${avatarHtml(avatarOf(p.id), '', ringHtml(waiting.includes(p.id)))}<span class="pname">${esc(p.name)}</span>${off}</span>${coinsHtml(p)}</div>
        <div class="cards">${p.cards.map((c, i) => cardHtml(c, p.id, i)).join('')}</div></div>`;
    }).join('');
    document.querySelectorAll('.opp.targetable').forEach(el => el.onclick = () => {
      const type = picking; picking = null;
      move({ kind: 'action', action: type, target: el.dataset.id });
    });

    // Me
    const losing = ph.kind === 'lose' && ph.player === you;
    $('me').className = 'me' + (g.turnPlayer === you && ph.kind !== 'over' ? ' turn' : '');
    $('me').dataset.id = you;
    $('me').innerHTML = me ? `<div class="hdr"><span class="who">${avatarHtml(avatarOf(you), '', ringHtml(waiting.includes(you)))}<span class="pname">${esc(me.name)} <small class="muted">(you)</small></span></span>${coinsHtml(me)}</div>
      <div class="cards">${me.cards.map((c, i) => cardHtml(c, me.id, i, {
        big: true,
        extra: losing && !c.revealed ? 'pick lose' : '',
        attrs: losing && !c.revealed ? `data-i="${i}" title="Give up this card"` : '',
      })).join('')}</div>` : '';
    if (losing) document.querySelectorAll('#me .card.pick').forEach(el => el.onclick = () => move({ kind: 'lose', index: Number(el.dataset.i) }));

    // Status + panel
    const spKey = JSON.stringify([ph, g.pending, g.turnPlayer]);
    if ($('status').dataset.key !== spKey) { $('status').dataset.key = spKey; $('status').innerHTML = spotlightHtml(g, you); }
    const panel = $('panel');
    panel.innerHTML = '';

    if (ph.kind === 'over') {
      if (g.stats) panel.append(resultsEl(g, you));
      if (room.hostId === you) {
        panel.append(btn('Play again', 'primary', () => emit('start'), 'Same settings'));
        panel.append(btn('Change settings', '', () => emit('toLobby'), 'Back to the lobby'));
      } else panel.append(note('Waiting for the host to start a new game…'));
      panel.append(btn('Leave room', 'ghost', leaveRoom));
    } else if (myTurn && picking) {
      panel.append(note(`Tap a player to ${ACTION_BY[picking].label.toLowerCase()}.`));
      panel.append(btn('Cancel', 'ghost', () => { picking = null; render(); }));
    } else if (myTurn) {
      const grid = document.createElement('div'); grid.className = 'btn-grid actions';
      const mustCoup = me.coins >= 10;
      for (const a of ACTIONS) {
        const b = document.createElement('button');
        b.className = `claim ${a.role || ''} ${a.type === 'coup' && mustCoup ? 'primary' : ''}`;
        b.innerHTML = `${actionIcon(a)}<span class="txt"><span>${a.label}</span><small>${a.desc}</small></span>`;
        b.disabled = me.coins < a.cost || (mustCoup && a.type !== 'coup');
        if (me.coins < a.cost) { b.classList.add('locked'); b.querySelector('small').textContent = `🔒 Need ${a.cost} coins`; }
        b.onclick = () => {
          if (a.targeted) { picking = a.type; render(); }
          else move({ kind: 'action', action: a.type });
        };
        grid.append(b);
      }
      panel.append(grid);
      if (mustCoup) panel.append(note('You have 10+ coins — you must Coup.'));
    } else if (ph.kind === 'respond' && ph.waiting.includes(you)) {
      const grid = document.createElement('div'); grid.className = 'btn-grid';
      if (ph.allowChallenge) {
        const claimed = ph.window === 'block' ? ph.block.role : ACTION_BY[g.pending.type].role;
        grid.append(btn('Challenge', 'danger', () => move({ kind: 'respond', response: { type: 'challenge' } }),
          `They don't have ${ROLE[claimed]}`, '<svg class="ico" viewBox="0 0 24 24"><path d="M12 3v11M12 19v1" stroke="#fff" stroke-width="3" stroke-linecap="round"/></svg>'));
      }
      for (const r of ph.myBlockRoles || []) {
        grid.append(btn('Block', `claim ${r}`, () => move({ kind: 'respond', response: { type: 'block', role: r } }),
          `as ${ROLE[r]}`, roleDot(r, 'ico')));
      }
      grid.append(btn('Allow', '', () => move({ kind: 'respond', response: { type: 'pass' } }), 'Let it happen'));
      panel.append(grid);
    } else if (losing) {
      panel.append(note('Tap one of your cards below to give it up.'));
    } else if (ph.kind === 'exchange' && ph.player === you && ph.options) {
      panel.append(note(`Keep ${ph.keep} card${ph.keep > 1 ? 's' : ''}:`));
      const row = document.createElement('div'); row.className = 'cards exchange-row';
      ph.options.forEach((r, i) => {
        const el = document.createElement('div');
        el.className = `card face pick ${r} ${exchangeSel.includes(i) ? 'sel' : ''}`;
        el.innerHTML = `<svg class="art"><use href="#art-${r}"/></svg><span class="cname">${ROLE[r]}</span>`;
        el.onclick = () => {
          if (exchangeSel.includes(i)) exchangeSel = exchangeSel.filter(x => x !== i);
          else if (exchangeSel.length < ph.keep) exchangeSel.push(i);
          else exchangeSel = [...exchangeSel.slice(1), i];
          render();
        };
        row.append(el);
      });
      panel.append(row);
      const ok = btn('Confirm', 'primary', () => move({ kind: 'exchange', keep: exchangeSel }));
      ok.disabled = exchangeSel.length !== ph.keep;
      panel.append(ok);
    }

    const mustAnswer = ph.kind === 'respond' && ph.waiting.includes(you);
    const myExchange = ph.kind === 'exchange' && ph.player === you;
    const title = ph.kind === 'over' ? 'Game over' : myTurn ? 'Your move' : mustAnswer ? 'Your call' : losing ? 'Lose a card'
      : myExchange ? 'Exchange' : me && !me.alive ? 'Spectating' : 'Watching';
    $('ctrlTitle').textContent = title;
    const active = myTurn || mustAnswer || losing || myExchange;
    $('ctrl').classList.toggle('active', active);
    document.body.classList.toggle('ctrl-active', active);
    if (!panel.children.length) {
      const idle = document.createElement('div');
      idle.className = 'idle';
      idle.innerHTML = me && !me.alive
        ? '<span class="idle-ico">👻</span><span>You\'re out, but you can still watch<small>Tap 😀 to heckle</small></span>'
        : '<span class="idle-ico">👀</span><span>Watch for bluffs<small>Your buttons appear here when it\'s your call</small></span>';
      panel.append(idle);
    }

    renderLog(g.log);
    renderTimer();
    renderStage(g, you);
    if ($('settingsDialog').open) syncSettings(room.settings, room.hostId === you, true);
  }

  /** While someone else picks a card to lose, show their face-down cards shuffling in the center. */
  function renderStage(g, you) {
    const ph = g.phase;
    if (ph.kind === 'lose' && ph.player !== you) {
      const mode = `choose:${ph.player}`;
      if (stage.dataset.mode === mode) return;
      const p = g.players.find(x => x.id === ph.player);
      const cards = p.cards.map((c, i) => (c.revealed ? '' : backCardHtml(i, 'stage-card'))).join('');
      stageOpen(mode, `${nm(ph.player)} must lose a card…`, cards, 'shuffling');
    } else if (stage.dataset.mode?.startsWith('choose:') && !playing) {
      stageClose();
    }
  }

  /** Ticker + log list. Only touches the DOM when a new entry arrives, so animations play once. */
  function renderLog(log) {
    const key = `${log.length}|${log[log.length - 1] ?? ''}`;
    if (key === seenLogKey) return;
    const prevLen = Number(seenLogKey.split('|')[0]) || 0;
    const fresh = seenLogKey ? Math.max(0, Math.min(log.length - prevLen, log.length)) || 1 : 0;
    seenLogKey = key;
    $('ticker').innerHTML = log.length ? `<span>${esc(log[log.length - 1])}</span>` : '';
    $('log').innerHTML = log.map((l, i) => `<li class="${i >= log.length - fresh ? 'fresh' : ''}">${esc(l)}</li>`).reverse().join('');
    const drawerClosed = !$('logPanel').classList.contains('open') && matchMedia('(max-width: 899px)').matches;
    if (drawerClosed && fresh) { unread += fresh; updateBadge(); }
  }

  /** Centre-of-table spotlight: who is acting and what they claim, drawn rather than written. */
  function spotlightHtml(g, you) {
    const ph = g.phase, pa = g.pending;
    const nm = id => (id === you ? 'You' : esc(nameOf(id)));
    const av = (id, cls = '') => avatarHtml(avatarOf(id), cls);
    const dots = '<span class="dots"><i></i><i></i><i></i></span>';
    const text = (title, sub = '') => `<div class="sp-text"><b>${title}</b>${sub ? `<small>${sub}</small>` : ''}</div>`;
    const hero = (id, badge, title, sub, cls = '') =>
      `<div class="sp sp-hero ${cls}"><span class="sp-av">${av(id, 'huge')}${badge ? `<span class="sp-badge">${badge}</span>` : ''}</span>${text(title, sub)}</div>`;
    switch (ph.kind) {
      case 'over':
        return hero(ph.winner, '👑', ph.winner === you ? 'You win!' : `${nm(ph.winner)} wins!`, 'Last one standing', 'sp-over');
      case 'action': {
        const mine = g.turnPlayer === you;
        return hero(g.turnPlayer, mine ? '⭐' : '🤔', mine ? 'Your turn!' : `${nm(g.turnPlayer)}'s turn`,
          mine ? 'Pick an action' : `Choosing a move${dots}`, mine ? 'mine' : '');
      }
      case 'lose':
        return hero(ph.player, '💀', ph.player === you ? 'Give up a card' : `${nm(ph.player)} loses a card`,
          ph.player === you ? 'Tap one of your cards' : `Picking which one${dots}`, 'sp-lose');
      case 'exchange':
        return hero(ph.player, '🔄', ph.player === you ? 'Exchange' : `${nm(ph.player)} is exchanging`,
          ph.player === you ? 'Choose the cards to keep' : `Looking at the court deck${dots}`);
      case 'respond': {
        const a = ACTION_BY[pa.type];
        const who = id => `<div class="sp-who">${av(id, 'big')}<span>${nm(id)}</span></div>`;
        const claim = `<div class="sp-claim ${ph.window === 'block' ? 'dim' : ''}">
          ${who(pa.actor)}
          <div class="sp-act"><span class="sp-act-ico">${actionIcon(a)}</span><b>${a.label}</b>${a.role ? `<small>claims ${roleChip(a.role)}</small>` : ''}</div>
          ${pa.target ? who(pa.target) : ''}
        </div>`;
        const block = ph.window === 'block'
          ? `<div class="sp-block">🛡️ ${av(ph.block.by, 'tiny')} <b>${nm(ph.block.by)}</b> blocks with ${roleChip(ph.block.role)}</div>` : '';
        const claimant = ph.window === 'block' ? ph.block.by : pa.actor;
        const voters = g.players.filter(p => p.alive && p.id !== claimant);
        const votes = voters.map(p => {
          const w = ph.waiting.includes(p.id);
          return `<span class="vote ${w ? 'wait' : 'ok'} ${p.id === you ? 'you' : ''}" title="${esc(nameOf(p.id))}: ${w ? 'deciding' : 'allows'}">${av(p.id, 'tiny')}<i>${w ? '⏳' : '✓'}</i></span>`;
        }).join('');
        const ask = ph.waiting.includes(you)
          ? `<div class="sp-ask">${ph.window === 'block' ? 'Challenge the block?' : ph.allowChallenge && ph.allowBlock ? 'Challenge, block or allow?' : ph.allowChallenge ? 'Challenge or allow?' : 'Block or allow?'}</div>` : '';
        return `<div class="sp sp-respond">${claim}${block}<div class="sp-votes">${votes}</div>${ask}</div>`;
      }
    }
    return '';
  }

  function renderTimer() {
    const show = !!deadline && !!state?.game && state.game.phase.kind !== 'over';
    $('timer').classList.toggle('hidden', !show);
    clearInterval(renderTimer.iv);
    if (!show) return;
    const { end, total } = deadline;
    const tick = () => {
      const left = Math.max(0, end - Date.now());
      $('timerBar').style.width = `${Math.min(100, (left / total) * 100)}%`;
      $('timerBar').classList.toggle('low', left < Math.min(5000, total / 4));
      const secs = Math.ceil(Math.min(left, total) / 1000);
      if (secs !== renderTimer.last && secs <= 5 && secs > 0 && state?.game) {
        const ph = state.game.phase;
        const mine = (ph.kind === 'action' && state.game.turnPlayer === state.you) || (ph.kind === 'respond' && ph.waiting.includes(state.you))
          || ((ph.kind === 'lose' || ph.kind === 'exchange') && ph.player === state.you);
        if (mine) sfx('tick');
      }
      renderTimer.last = secs;
      $('timerText').textContent = `${secs}s`;
      if (!left) clearInterval(renderTimer.iv);
    };
    tick(); renderTimer.iv = setInterval(tick, 200);
  }

  function btn(label, cls, onclick, sub, icon = '') {
    const b = document.createElement('button');
    b.className = cls || '';
    b.innerHTML = sub ? `${icon}<span class="txt"><span>${esc(label)}</span><small>${esc(sub)}</small></span>` : esc(label);
    b.onclick = onclick;
    return b;
  }
  function note(text) { const p = document.createElement('p'); p.className = 'muted'; p.style.margin = '0'; p.textContent = text; return p; }

  render();
})();
