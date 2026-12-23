import { ImpostorWordEngine } from "./impostor-word-engine.js";
import { RetroAudioEngine } from "./audio-engine.js";
import { impostorHints, uniqueByWord } from "./card-utils.js";

const $ = id => document.getElementById(id);

const DECKS = [
    { file: 'impostor_deck_200_v1_1_normalizado.json', domain: 'Psiquiatría' },
    { file: 'medicine_general.json', domain: 'Medicina general' },
    { file: 'psychology.json', domain: 'Psicología' }
];
const CATEGORY_IMAGES = new Set([
    'alimentacion_e_ingesta', 'ansiedad', 'bipolares', 'depresivos', 'disforia_de_genero', 'disfunciones_sexuales',
    'disociativos', 'disruptivos_e_impulsos', 'eliminacion', 'neuroanatomia', 'neurocognitivos', 'neurodesarrollo',
    'parafilicos', 'personalidad', 'psicofarmacologia', 'psicoticos', 'semiologia', 'somaticos_y_relacionados',
    'sueno_vigilia', 'sustancias_y_adictivos', 'toc_y_relacionados', 'trauma_y_estres', 'urgencias'
]);
const CLUE_ERRORS = {
    EMPTY: 'Escribe una pista.',
    NOT_ONE_WORD: 'La pista debe ser una sola palabra.',
    NO_LETTERS: 'La pista necesita letras o números.',
    REPEATED: 'Esa pista ya se usó. Busca otra.',
    // Same text for both: telling them apart would confirm the word to the impostor.
    SECRET_WORD: 'Esa palabra no está permitida. Prueba con otra.',
    FORBIDDEN: 'Esa palabra no está permitida. Prueba con otra.'
};
const MIN_PLAYERS = 3;
const MAX_PLAYERS = 20;
const MAX_ROUNDS = 3;
const FLIP_MS = 450;

// ---------- Storage (may be blocked in private browsing) ----------
const store = {
    get(key, fallback) {
        try {
            const value = JSON.parse(localStorage.getItem(`impostor-${key}`));
            return value ?? fallback;
        } catch { return fallback; }
    },
    set(key, value) {
        try { localStorage.setItem(`impostor-${key}`, JSON.stringify(value)); } catch { /* not persisted */ }
    }
};

// ---------- State ----------
const audio = new RetroAudioEngine();
const saved = store.get('settings', {});
const settings = {
    players: Array.isArray(saved.players) ? saved.players.filter(n => typeof n === 'string') : ['Ana', 'Luis', 'Carlos', 'Marta'],
    mode: saved.mode ?? 'free',
    impostors: saved.impostors ?? 1,
    difficulty: saved.difficulty ?? 1,
    hint: saved.hint ?? 'category',
    timer: saved.timer ?? 5
};
const excluded = new Set(store.get('excluded', []));
let scores = store.get('scores', {});
let allCards = [];
let engine = null;
let game = null; // per-game UI data: { mode, card, hint, clues, ... }
let gamesPlayed = 0;

const saveSettings = () => store.set('settings', settings);

// ---------- Helpers ----------
function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}
const show = (node, visible) => node.classList.toggle('hidden', !visible);
const slug = text => text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\w]+/g, '_').replace(/^_+|_+$/g, '');
const listNames = names => new Intl.ListFormat('es', { type: 'conjunction' }).format(names);
const pick = list => list[Math.floor(Math.random() * list.length)];
const breakable = text => text.replaceAll('/', '/\u200b'); // allow a line break after a slash
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function feedback(sound = 'click', vibration = 10) {
    audio.play(sound);
    navigator.vibrate?.(vibration);
}

function switchScreen(id) {
    document.querySelectorAll('.screen').forEach(s => s.classList.toggle('active', s.id === `${id}-screen`));
    document.body.dataset.screen = id;
    window.scrollTo(0, 0);
    focusHeading($(`${id}-screen`));
}

function focusHeading(root) {
    root.querySelector('[tabindex="-1"]')?.focus({ preventScroll: true });
}

function setBackground(category) {
    const overlay = document.querySelector('.bg-overlay');
    const name = category && slug(category);
    const known = CATEGORY_IMAGES.has(name);
    if (known) overlay.style.backgroundImage = `url('assets/categories/${name}.jpg')`;
    overlay.classList.toggle('visible', known);
}

/** Small modal. Resolves with the chosen option's value, or null if dismissed. */
function ask(title, text, options) {
    const dialog = $('dialog');
    $('dialog-title').textContent = title;
    $('dialog-text').textContent = text;
    show($('dialog-text'), Boolean(text));
    return new Promise(resolve => {
        let result = null;
        $('dialog-options').replaceChildren(...options.map(({ label, value, primary }) => {
            const btn = el('button', primary ? 'primary-btn' : 'ghost-btn', label);
            btn.type = 'button';
            btn.onclick = () => { result = value; feedback(); dialog.close(); };
            return btn;
        }));
        dialog.onclose = () => resolve(result);
        dialog.showModal();
    });
}
const confirmAction = (title, text, yes, no = 'Cancelar') =>
    ask(title, text, [{ label: yes, value: true, primary: true }, { label: no, value: null }]);

// Keep the screen on while a game is running.
let wakeLock = null;
async function updateWakeLock() {
    try {
        if (game && document.visibilityState === 'visible') wakeLock ??= await navigator.wakeLock?.request('screen');
        else { await wakeLock?.release(); wakeLock = null; }
    } catch { wakeLock = null; }
}

// ---------- Preferences ----------
function applyTheme(theme) {
    document.body.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]').content = getComputedStyle(document.body).getPropertyValue('--background').trim();
}

function renderSound() {
    $('sound-icon').setAttribute('href', audio.enabled ? '#i-volume-2' : '#i-volume-x');
    $('toggle-sound').setAttribute('aria-pressed', String(audio.enabled));
}

function loadPreferences() {
    const read = key => { try { return localStorage.getItem(key); } catch { return null; } };
    const select = $('theme-selector');
    select.value = read('impostor-theme') ?? 'default';
    if (!select.value) select.value = 'default';
    applyTheme(select.value);
    audio.enabled = read('impostor-sound-enabled') !== 'false';
    renderSound();

    for (const [name, key] of [['game-mode', 'mode'], ['difficulty', 'difficulty'], ['hint', 'hint'], ['timer', 'timer']]) {
        const radios = [...document.querySelectorAll(`input[name="${name}"]`)];
        const match = radios.find(r => r.value === String(settings[key]));
        if (match) match.checked = true;
        else settings[key] = radios.find(r => r.checked).value;
        radios.forEach(radio => radio.addEventListener('change', () => {
            settings[key] = key === 'difficulty' || key === 'timer' ? Number(radio.value) : radio.value;
            saveSettings();
            feedback();
            renderSetup();
        }));
    }
    settings.difficulty = Number(settings.difficulty);
    settings.timer = Number(settings.timer);
}

$('theme-selector').addEventListener('change', e => {
    applyTheme(e.target.value);
    try { localStorage.setItem('impostor-theme', e.target.value); } catch { /* not persisted */ }
    feedback();
});

$('toggle-sound').addEventListener('click', () => {
    audio.toggle();
    try { localStorage.setItem('impostor-sound-enabled', String(audio.enabled)); } catch { /* not persisted */ }
    renderSound();
    feedback();
});

// ---------- Setup: players ----------
// Keep impostors a strict minority, otherwise they would win by parity after one vote.
const maxImpostors = () => Math.max(1, Math.floor((settings.players.length - 1) / 2));

function renderPlayers() {
    $('player-list').replaceChildren(...settings.players.map((name, i) => {
        const li = el('li', '', name);
        const btn = el('button', '', '×');
        btn.type = 'button';
        btn.setAttribute('aria-label', `Quitar a ${name}`);
        btn.onclick = () => {
            settings.players.splice(i, 1);
            saveSettings();
            feedback();
            $('player-error').textContent = '';
            renderSetup();
            $('player-input').focus({ preventScroll: true });
        };
        li.append(btn);
        return li;
    }));
    $('player-count').textContent = plural(settings.players.length, 'jugador', 'jugadores');
}

/** Adds the typed names (commas allowed). Returns false if something was rejected. */
function addPlayers() {
    const input = $('player-input');
    const names = input.value.split(',').map(n => n.trim().replace(/\s+/g, ' ').slice(0, 20)).filter(Boolean);
    const rejected = [];
    let error = '';
    for (const name of names) {
        const key = name.toLocaleLowerCase('es');
        if (settings.players.length >= MAX_PLAYERS) { error = `Máximo ${MAX_PLAYERS} jugadores.`; rejected.push(name); }
        else if (settings.players.some(p => p.toLocaleLowerCase('es') === key)) { error = `Ya hay alguien llamado ${name}. Usa otro nombre.`; rejected.push(name); }
        else settings.players.push(name);
    }
    input.value = rejected.join(', ');
    $('player-error').textContent = error;
    saveSettings();
    renderSetup();
    return !error;
}

$('player-form').addEventListener('submit', e => {
    e.preventDefault();
    if (addPlayers()) feedback(); else feedback('error', 40);
});

for (const [id, step] of [['impostor-minus', -1], ['impostor-plus', 1]]) {
    $(id).addEventListener('click', () => {
        settings.impostors += step;
        saveSettings();
        feedback();
        renderSetup();
    });
}

// ---------- Setup: categories ----------
const availableCards = () => uniqueByWord(allCards.filter(c => c.dificultad <= settings.difficulty && !excluded.has(c.categoria)));

function buildDomainList() {
    $('domain-list').replaceChildren(...[...new Set(allCards.map(c => c.domain))].map((domain, i) => {
        const details = el('details', 'domain');
        const summary = el('summary');
        summary.append(el('span', 'domain-name', domain), el('span', 'domain-count'));
        const chips = el('div', 'chips');
        const cats = [...new Set(allCards.filter(c => c.domain === domain).map(c => c.categoria))].sort((a, b) => a.localeCompare(b, 'es'));

        const all = el('button', 'chip toggle-all');
        all.type = 'button';
        all.onclick = () => {
            const anyOff = cats.some(c => excluded.has(c));
            cats.forEach(c => anyOff ? excluded.delete(c) : excluded.add(c));
            categoriesChanged();
        };
        chips.append(all);

        for (const cat of cats) {
            const chip = el('button', 'chip');
            chip.type = 'button';
            chip.dataset.category = cat;
            if (CATEGORY_IMAGES.has(slug(cat))) {
                const img = el('img');
                Object.assign(img, { src: `assets/categories/thumbs/${slug(cat)}.jpg`, alt: '', width: 28, height: 28, loading: 'lazy' });
                chip.append(img);
            }
            chip.append(el('span', '', cat), el('span', 'chip-count'));
            chip.onclick = () => {
                if (!excluded.delete(cat)) excluded.add(cat);
                categoriesChanged();
            };
            chips.append(chip);
        }
        details.append(summary, chips);
        details.dataset.domain = domain;
        details.id = `domain-${i}`;
        return details;
    }));
}

function categoriesChanged() {
    store.set('excluded', [...excluded]);
    feedback();
    renderSetup();
}

$('select-all-cats').addEventListener('click', () => { excluded.clear(); categoriesChanged(); });
$('select-none-cats').addEventListener('click', () => { allCards.forEach(c => excluded.add(c.categoria)); categoriesChanged(); });

function renderCategories() {
    document.querySelectorAll('.domain').forEach(details => {
        const cards = allCards.filter(c => c.domain === details.dataset.domain && c.dificultad <= settings.difficulty);
        const active = cards.filter(c => !excluded.has(c.categoria)).length;
        details.querySelector('.domain-count').textContent = `${active} de ${plural(cards.length, 'carta', 'cartas')}`;
        const chips = [...details.querySelectorAll('.chip[data-category]')];
        chips.forEach(chip => {
            const count = cards.filter(c => c.categoria === chip.dataset.category).length;
            chip.querySelector('.chip-count').textContent = count;
            chip.setAttribute('aria-pressed', String(!excluded.has(chip.dataset.category)));
            chip.classList.toggle('empty', count === 0);
            chip.title = count ? '' : 'Sin cartas en esta dificultad';
        });
        const anyOff = chips.some(chip => excluded.has(chip.dataset.category));
        details.querySelector('.toggle-all').textContent = anyOff ? 'Marcar todas' : 'Quitar todas';
    });
}

function renderSetup() {
    settings.impostors = Math.min(maxImpostors(), Math.max(1, Math.trunc(Number(settings.impostors)) || 1));
    renderPlayers();
    renderCategories();
    $('impostor-count').textContent = settings.impostors;
    $('impostor-minus').disabled = settings.impostors <= 1;
    $('impostor-plus').disabled = settings.impostors >= maxImpostors();
    show($('timer-field'), settings.mode === 'free');

    const cards = availableCards().length;
    const missing = MIN_PLAYERS - settings.players.length;
    let note = `${plural(cards, 'carta', 'cartas')} en juego`;
    if (!allCards.length) note = 'Cargando cartas…';
    else if (missing > 0) note = `Falta${missing === 1 ? '' : 'n'} ${plural(missing, 'jugador', 'jugadores')} para empezar`;
    else if (!cards) note = 'Ninguna carta coincide. Sube la dificultad o marca más categorías.';
    $('start-note').textContent = note;
    $('start-game-btn').disabled = !cards || missing > 0;
}

// ---------- Loading decks ----------
async function loadDecks() {
    const results = await Promise.allSettled(DECKS.map(async ({ file, domain }) => {
        const res = await fetch(file);
        if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
        return (await res.json()).cards.map(card => ({ ...card, domain }));
    }));
    results.filter(r => r.status === 'rejected').forEach(r => console.warn('No se pudo cargar un mazo', r.reason));
    allCards = results.flatMap(r => r.value ?? []);

    if (!allCards.length) {
        const retry = el('button', 'ghost-btn', 'Reintentar');
        retry.type = 'button';
        retry.onclick = () => {
            $('domain-list').replaceChildren(el('p', 'loading-text', 'Cargando cartas…'));
            loadDecks();
        };
        $('domain-list').replaceChildren(el('p', 'error-text', 'No se pudieron cargar las cartas. Revisa tu conexión.'), retry);
        $('start-note').textContent = 'No se pudieron cargar las cartas';
        return;
    }
    buildDomainList();
    renderSetup();
}

// ---------- Start ----------
/** Chooses a card not seen recently; starts over once the selection is exhausted. */
function drawCard() {
    const pool = availableCards();
    const seen = store.get('seen', []);
    let fresh = pool.filter(c => !seen.includes(c.palabra_secreta));
    let history = seen;
    if (!fresh.length) {
        const words = new Set(pool.map(c => c.palabra_secreta));
        history = seen.filter(w => !words.has(w));
        const last = seen.at(-1);
        fresh = pool.length > 1 ? pool.filter(c => c.palabra_secreta !== last) : pool;
    }
    const card = pick(fresh);
    store.set('seen', [...history, card.palabra_secreta]);
    return card;
}

function startGame() {
    if ($('player-input').value.trim() && !addPlayers()) {
        feedback('error', 40);
        $('player-input').focus();
        return;
    }
    if (settings.players.length < MIN_PLAYERS || !availableCards().length) {
        renderSetup();
        switchScreen('setup');
        return;
    }
    const card = drawCard();
    engine = new ImpostorWordEngine({
        impostorCount: settings.impostors,
        maxRounds: MAX_ROUNDS,
        seed: Math.floor(Math.random() * 2 ** 32),
        enforceOneWord: true,
        forbidRepeatedClues: true,
        normalizeClues: 'lower',
        allowSkipVote: true,
        tiePolicy: 'NO_ELIMINATION',
        requireAllVotes: false,
        impostorsWinOnSurviveToEnd: true,
        impostorsWinOnParity: true,
        allowImpostorGuess: true,
        impostorGuessTiming: 'AFTER_ELIMINATION_REVEAL',
        impostorGuessOutcomeOnWrong: 'NOTHING',
        onlyGuessIfEliminated: true,
        pauseOnReveal: true
    });
    game = { mode: settings.mode, card, hintLevel: settings.hint, hint: pick(impostorHints(card)), clues: {}, scored: false };
    engine.on(onEngineEvent);
    engine.start({
        players: settings.players.map((name, i) => ({ id: String(i), name })),
        secretWord: { word: card.palabra_secreta, category: card.categoria, forbidden: card.prohibidas }
    });

    $('shift-text').textContent = `Guardia, caso ${gamesPlayed + 1}`;
    show($('shift-status'), true);
    $('game-category-name').textContent = game.hintLevel === 'none' ? 'Categoría oculta' : card.categoria;
    setBackground(null);
    updateWakeLock();
    feedback('transition', 30);

    if (game.mode === 'moderator') startModerator();
    else startDistribution(engine.getState().players, afterDistribution);
}

$('go-to-setup-btn').addEventListener('click', () => { feedback(); switchScreen('setup'); });
$('start-game-btn').addEventListener('click', startGame);
$('again-btn').addEventListener('click', startGame);
$('settings-btn').addEventListener('click', () => { feedback(); leaveGame(); });

function leaveGame() {
    stopTimer();
    game = null;
    engine = null;
    clearCard();
    setBackground(null);
    show($('shift-status'), false);
    updateWakeLock();
    renderSetup();
    switchScreen('setup');
    applyUpdate();
}

$('quit-btn').addEventListener('click', async () => {
    feedback();
    if (game && !game.over && !await confirmAction('¿Abandonar la partida?', 'Se perderán los roles y la palabra de esta partida.', 'Abandonar', 'Seguir jugando')) return;
    leaveGame();
});

window.addEventListener('beforeunload', e => { if (game && !game.over) e.preventDefault(); });

// ---------- Distribution ----------
const deal = { queue: [], index: 0, done: null, busy: false };
const holo = $('holo-card-wrapper');

function startDistribution(queue, done) {
    Object.assign(deal, { queue, index: 0, done, busy: false });
    switchScreen('distribution');
    showDealPrompt();
}

function showDealPrompt() {
    clearCard();
    const player = deal.queue[deal.index];
    if (!player) return deal.done();
    const many = deal.queue.length > 1;
    $('distribution-progress').textContent = many ? `Carta ${deal.index + 1} de ${deal.queue.length}` : 'Repasar carta';
    $('distribution-dots').replaceChildren(...(many ? deal.queue.map((_, i) => el('span', i < deal.index ? 'done' : i === deal.index ? 'now' : '')) : []));
    $('target-player-name').textContent = player.name;
    $('target-player-name').classList.toggle('long', player.name.split(' ').some(w => w.length > 9));
    show($('distribution-prompt'), true);
    show($('reveal-card-area'), false);
    focusHeading($('distribution-screen'));
}

function clearCard() {
    holo.classList.add('flipped');
    $('card-content').replaceChildren();
}

function fillCard(player) {
    const card = engine.getPrivateCard(player.id);
    const parts = [];
    if (card.kind === 'impostor') {
        parts.push(el('p', 'card-role impostor-text', 'Eres el impostor'));
        parts.push(el('p', 'card-note', 'Escucha, imita su lógica y no te delates.'));
        if (game.hintLevel !== 'none') parts.push(el('p', 'card-label', 'Categoría'), el('p', 'card-area', game.card.categoria));
        if (game.hintLevel === 'clue') parts.push(el('p', 'card-label', 'Se relaciona con'), el('p', 'card-area', game.hint));
    } else {
        const long = card.word.length > 26 || card.word.split(/[\s/]+/).some(w => w.length > 13);
        parts.push(el('p', 'card-role', 'Especialista'));
        parts.push(el('p', `card-word${long ? ' long' : ''}`, breakable(card.word)));
        parts.push(el('p', 'card-area', card.category));
        if (game.mode === 'guided') {
            // Accent/hyphen variants look repeated to a person, so show each once.
            const forbidden = new Map(game.card.prohibidas.map(w => [slug(w).replace(/_/g, ''), w]));
            forbidden.delete(slug(card.word).replace(/_/g, ''));
            parts.push(el('p', 'card-label', 'No puedes decir'), el('p', 'card-note', [...forbidden.values()].join(', ')));
        }
    }
    $('card-content').replaceChildren(...parts);
}

$('ready-to-see-btn').addEventListener('click', () => {
    feedback('flip', 30);
    fillCard(deal.queue[deal.index]);
    show($('distribution-prompt'), false);
    show($('reveal-card-area'), true);
    void holo.offsetWidth; // start the flip from the face-down position
    holo.classList.remove('flipped');
    $('confirm-seen-btn').focus({ preventScroll: true });
});

function toggleCard() {
    if (deal.busy) return;
    holo.classList.toggle('flipped');
    feedback('flip');
}
holo.addEventListener('click', toggleCard);
holo.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleCard(); }
});

$('confirm-seen-btn').addEventListener('click', () => {
    if (deal.busy) return; // a double tap must not skip the next player
    deal.busy = true;
    const current = game;
    feedback();
    holo.classList.add('flipped');
    setTimeout(() => {
        deal.busy = false;
        if (game !== current || !game) return; // game abandoned meanwhile
        deal.index++;
        showDealPrompt();
    }, FLIP_MS);
});

holo.addEventListener('pointermove', e => {
    const rect = holo.getBoundingClientRect();
    const px = Math.min(100, Math.max(0, (e.clientX - rect.left) / rect.width * 100));
    const py = Math.min(100, Math.max(0, (e.clientY - rect.top) / rect.height * 100));
    holo.style.setProperty('--pointer-x', `${px}%`);
    holo.style.setProperty('--pointer-y', `${py}%`);
    holo.style.setProperty('--rotate-x', `${(px - 50) / 5}deg`);
    holo.style.setProperty('--rotate-y', `${(50 - py) / 5}deg`);
});
holo.addEventListener('pointerleave', () => {
    holo.style.setProperty('--rotate-x', '0deg');
    holo.style.setProperty('--rotate-y', '0deg');
});

document.addEventListener('visibilitychange', () => {
    // Leaving the app hides the card, so nobody sees it when the phone is unlocked again.
    if (document.visibilityState === 'hidden') holo.classList.add('flipped');
    else tickTimer();
    updateWakeLock();
});

function afterDistribution() {
    switchScreen('game');
    if (game.mode === 'free') startFree();
    else renderPhase(engine.getState());
}

$('recheck-btn').addEventListener('click', async () => {
    feedback();
    const players = engine.getState().players.filter(p => p.alive);
    const id = await ask('¿Quién quiere ver su carta?', 'Los demás, sin mirar.', [
        ...players.map(p => ({ label: p.name, value: p.id })),
        { label: 'Cancelar', value: null }
    ]);
    if (id === null || !game) return;
    startDistribution(players.filter(p => p.id === id), () => switchScreen('game'));
});

// ---------- Free mode ----------
const timer = { total: 0, left: 0, endsAt: null, handle: null };

function startFree() {
    const state = engine.getState();
    showPhasePanel('free-mode-section');
    $('game-phase-tag').textContent = 'Debate';
    show($('game-round-tag'), false);
    $('starter-name').textContent = state.players.find(p => p.id === state.turnOrder[0]).name;
    show($('timer-box'), settings.timer > 0);
    stopTimer();
    if (settings.timer > 0) {
        timer.total = timer.left = settings.timer * 60000;
        runTimer();
    }
}

function runTimer() {
    timer.endsAt = Date.now() + timer.left;
    clearInterval(timer.handle);
    timer.handle = setInterval(tickTimer, 250);
    renderTimer();
}
function stopTimer() {
    clearInterval(timer.handle);
    timer.handle = timer.endsAt = null;
}
function tickTimer() {
    if (timer.endsAt === null) return;
    timer.left = Math.max(0, timer.endsAt - Date.now());
    if (timer.left === 0) {
        stopTimer();
        feedback('alarm', [200, 100, 200]);
    }
    renderTimer();
}
function renderTimer() {
    const seconds = Math.ceil(timer.left / 1000);
    $('timer-display').textContent = seconds ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : '¡A votar!';
    $('timer-fill').style.transform = `scaleX(${timer.left / timer.total})`;
    $('timer-box').classList.toggle('urgent', seconds <= 30);
    $('timer-toggle').textContent = timer.endsAt === null ? 'Reanudar' : 'Pausar';
    show($('timer-toggle'), seconds > 0);
}
$('timer-toggle').addEventListener('click', () => {
    feedback();
    if (timer.endsAt === null) return runTimer();
    tickTimer();
    stopTimer();
    renderTimer();
});
$('timer-add').addEventListener('click', () => {
    feedback();
    const running = timer.endsAt !== null || timer.left === 0;
    timer.left += 60000;
    timer.total = Math.max(timer.total, timer.left);
    if (running) runTimer(); else renderTimer();
});

$('free-mode-reveal-btn').addEventListener('click', async () => {
    feedback();
    if (await confirmAction('¿Ya acusaron a alguien?', 'Si el acusado es el impostor, déjenlo adivinar la palabra antes de revelar.', 'Revelar', 'Seguir debatiendo')) engine?.endGame();
});

// ---------- Moderator ----------
function roleRow(player) {
    const li = el('li');
    const impostor = player.role === 'IMPOSTOR';
    li.append(el('span', 'player-name', player.name), el('span', impostor ? 'impostor-text' : '', impostor ? 'Impostor' : 'Especialista'));
    return li;
}

function startModerator() {
    const state = engine.getState();
    $('moderator-category').textContent = state.secret.category;
    $('moderator-word').textContent = breakable(state.secret.word);
    $('moderator-roles').replaceChildren(...state.players.map(roleRow));
    const starter = state.players.find(p => p.id === state.turnOrder[0]).name;
    const hints = { none: '', category: ' El impostor puede saber la categoría.', clue: ` Dile al impostor la categoría y esta pista: ${game.hint}.` };
    $('moderator-extra').textContent = `Empieza dando pista ${starter}.${hints[game.hintLevel]}`;
    switchScreen('moderator');
}

$('moderator-reveal-btn').addEventListener('click', async () => {
    feedback();
    if (await confirmAction('¿Terminar la partida?', 'Se mostrarán la palabra y los impostores.', 'Revelar')) engine?.endGame();
});

// ---------- Guided mode ----------
function onEngineEvent(ev) {
    if (ev.type === 'GAME_ENDED') return showEnd(ev.state);
    if (game.mode !== 'guided') return;
    switch (ev.type) {
        case 'PHASE_CHANGED':
            if (document.body.dataset.screen === 'game') renderPhase(ev.state);
            break;
        case 'TURN_CHANGED':
            renderClues(ev.state);
            break;
        case 'CLUE_ACCEPTED':
            (game.clues[ev.entry.playerId] ??= []).push(ev.entry.rawClue.trim());
            feedback();
            break;
        case 'CLUE_REJECTED':
            $('clue-error').textContent = CLUE_ERRORS[ev.code];
            feedback('error', [50, 30, 50]);
            break;
        case 'VOTE_CAST':
            renderVote(ev.state);
            break;
        case 'VOTE_RESOLVED':
            renderReveal(ev);
            break;
    }
}

function showPhasePanel(id) {
    document.querySelectorAll('.phase').forEach(panel => show(panel, panel.id === id));
    show($('recheck-btn'), id !== 'reveal-section');
}

function renderPhase(state) {
    const labels = { CLUE: 'Pistas', VOTE: 'Votación', REVEAL: 'Resultado' };
    $('game-phase-tag').textContent = labels[state.phase];
    show($('game-round-tag'), true);
    $('game-round-tag').textContent = `Ronda ${state.round} de ${MAX_ROUNDS}`;
    showPhasePanel({ CLUE: 'clue-section', VOTE: 'vote-section', REVEAL: 'reveal-section' }[state.phase]);
    if (state.phase === 'CLUE') renderClues(state);
    if (state.phase === 'VOTE') renderVote(state);
    window.scrollTo(0, 0);
}

function renderClues(state) {
    const order = state.turnOrder.map(id => state.players.find(p => p.id === id));
    $('current-turn-player').textContent = order[state.currentTurnIndex].name;
    $('clue-progress').textContent = `Turno ${state.currentTurnIndex + 1} de ${order.length}`;
    $('clue-input').value = '';
    $('clue-error').textContent = '';
    $('clue-list').replaceChildren(...order.map((p, i) => {
        const clues = game.clues[p.id] ?? [];
        const li = el('li', i === state.currentTurnIndex ? 'current' : '');
        li.append(el('span', 'player-name', p.name), el('span', 'player-clue', clues.join(', ') || '…'));
        return li;
    }));
}

$('clue-form').addEventListener('submit', e => {
    e.preventDefault();
    const state = engine.getState();
    if (state.phase === 'CLUE') engine.submitClue(state.turnOrder[state.currentTurnIndex], $('clue-input').value);
});

function renderVote(state) {
    const alive = state.players.filter(p => p.alive);
    const voter = alive.find(p => !state.votesThisRound.some(v => v.voterId === p.id));
    const confirm = $('confirm-vote-btn');
    show($('vote-buttons'), Boolean(voter));

    if (!voter) {
        $('vote-progress').textContent = 'Votación cerrada';
        $('vote-lead').textContent = 'Todos han votado';
        $('vote-player').textContent = '¿Quién cae?';
        confirm.textContent = 'Ver el resultado';
        confirm.disabled = false;
        confirm.onclick = () => { feedback('transition', 30); engine.resolveVote(); };
        return;
    }

    let choice = null;
    $('vote-progress').textContent = `Voto ${state.votesThisRound.length + 1} de ${alive.length}`;
    $('vote-lead').textContent = 'Vota en secreto';
    $('vote-player').textContent = voter.name;
    confirm.textContent = 'Confirmar voto';
    confirm.disabled = true;

    const options = [...alive.filter(p => p.id !== voter.id), { id: 'SKIP', name: 'Nadie todavía' }];
    $('vote-buttons').replaceChildren(...options.map(option => {
        const btn = el('button', `vote-btn${option.id === 'SKIP' ? ' skip' : ''}`);
        btn.type = 'button';
        btn.setAttribute('aria-pressed', 'false');
        btn.append(el('span', 'player-name', option.name));
        if (option.id !== 'SKIP') btn.append(el('span', 'vote-clues', (game.clues[option.id] ?? []).join(', ')));
        btn.onclick = () => {
            choice = option.id;
            $('vote-buttons').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
            confirm.disabled = false;
            feedback();
        };
        return btn;
    }));
    confirm.onclick = () => {
        if (choice === null) return;
        feedback('click', 20);
        engine.castVote(voter.id, choice);
        window.scrollTo(0, 0);
    };
}

function renderReveal({ state, eliminated, tally }) {
    const player = state.players.find(p => p.id === eliminated);
    const impostor = player?.role === 'IMPOSTOR';
    const name = id => id === 'SKIP' ? 'Nadie todavía' : state.players.find(p => p.id === id).name;

    $('reveal-result-title').textContent = player ? player.name : 'Nadie cae';
    $('reveal-result-title').classList.toggle('impostor-text', impostor);
    $('reveal-result-desc').textContent = !player ? 'La votación no señaló a una sola persona.'
        : impostor ? 'Era impostor.' : 'Era especialista. Han eliminado a un inocente.';
    $('tally-list').replaceChildren(...Object.entries(tally).sort((a, b) => b[1] - a[1]).map(([id, votes]) => {
        const li = el('li');
        li.append(el('span', '', name(id)), el('strong', '', plural(votes, 'voto', 'votos')));
        return li;
    }));

    show($('judge-area'), false);
    show($('impostor-guess-area'), impostor);
    show($('next-round-btn'), !impostor);
    if (impostor) {
        // The secret can only be shown to the table when no other impostor is still playing.
        const last = !state.players.some(p => p.alive && p.role === 'IMPOSTOR');
        $('guess-help').textContent = `${player.name} gana la partida si acierta la palabra secreta.`;
        $('impostor-guess-input').value = '';
        $('guess-form').onsubmit = e => {
            e.preventDefault();
            const guess = $('impostor-guess-input').value.trim();
            if (!guess) return $('impostor-guess-input').focus();
            if (engine.isGuessCorrect(guess)) return engine.impostorGuess(player.id, guess);
            if (last) return showJudge(player, guess, state.secret.word);
            engine.impostorGuess(player.id, guess);
            wrongGuess(player);
        };
        $('skip-guess-btn').onclick = () => { feedback(); engine.finishReveal(); };
    }
    $('next-round-btn').onclick = () => { feedback(); engine.finishReveal(); };
    feedback(impostor ? 'success' : 'error', 60);
}

function showJudge(player, guess, secret) {
    show($('impostor-guess-area'), false);
    show($('judge-area'), true);
    $('judge-guess').textContent = guess;
    $('judge-secret').textContent = breakable(secret);
    $('judge-yes').onclick = () => engine.impostorGuess(player.id, guess, true);
    $('judge-no').onclick = () => { engine.impostorGuess(player.id, guess); engine.finishReveal(); };
}

function wrongGuess(player) {
    feedback('error', 60);
    $('reveal-result-desc').textContent = `${player.name} falló. Todavía queda algún impostor entre ustedes.`;
    show($('impostor-guess-area'), false);
    show($('next-round-btn'), true);
}

// ---------- End ----------
function showEnd(state) {
    stopTimer();
    game.over = true;
    gamesPlayed++;
    updateWakeLock();
    const impostors = state.players.filter(p => p.role === 'IMPOSTOR').map(p => p.name);
    const guided = game.mode === 'guided';
    const names = listNames(impostors);

    $('end-result-label').textContent = `Caso ${gamesPlayed} cerrado`;
    if (guided) {
        const crew = state.winner === 'CREWMATES';
        $('winner-display').textContent = crew ? 'Ganan los especialistas' : impostors.length > 1 ? 'Ganan los impostores' : 'Gana el impostor';
        $('impostor-names-display').textContent = `${impostors.length > 1 ? 'Los impostores eran' : 'El impostor era'} ${names}.`;
        award(state, state.winner);
    } else {
        $('winner-display').textContent = names;
        $('impostor-names-display').textContent = impostors.length > 1 ? 'Eran los impostores.' : 'Era el impostor.';
        $('won-crew').onclick = () => { feedback(); award(state, 'CREWMATES'); };
        $('won-impostor').onclick = () => { feedback(); award(state, 'IMPOSTORS'); };
        renderScores();
    }
    show($('who-won'), !guided);
    $('secret-word-display').textContent = breakable(state.secret.word);
    $('secret-category').textContent = state.secret.category;
    $('secret-related').textContent = `Para repasar: ${game.card.cercanos_dificil.join(', ')}.`;
    setBackground(state.secret.category);
    feedback('success', [50, 30, 50]);
    switchScreen('end');
}

function award(state, winner) {
    if (game.scored) return;
    game.scored = true;
    for (const p of state.players) {
        const won = (p.role === 'IMPOSTOR') === (winner === 'IMPOSTORS');
        scores[p.name] = (scores[p.name] ?? 0) + (won ? (p.role === 'IMPOSTOR' ? 2 : 1) : 0);
    }
    store.set('scores', scores);
    show($('who-won'), false);
    renderScores();
}

function renderScores() {
    const rows = settings.players.filter(n => Object.hasOwn(scores, n)).sort((a, b) => scores[b] - scores[a]);
    show($('score-area'), rows.length > 0);
    $('score-list').replaceChildren(...rows.map(name => {
        const li = el('li');
        li.append(el('span', 'player-name', name), el('strong', '', String(scores[name])));
        return li;
    }));
}

$('reset-scores').addEventListener('click', async () => {
    feedback();
    if (!await confirmAction('¿Reiniciar el marcador?', 'Todos vuelven a cero.', 'Reiniciar')) return;
    scores = {};
    store.set('scores', scores);
    renderScores();
});

// ---------- Boot ----------
loadPreferences();
renderSetup();
loadDecks();

// ---------- Updates ----------
let updateReady = false;

/** Reloads into the new version, but never in the middle of a game or while typing a name. */
function applyUpdate() {
    if (!updateReady || game || $('player-input').value.trim() || $('dialog').open) return;
    updateReady = false;
    try { sessionStorage.setItem('impostor-screen', document.body.dataset.screen); } catch { /* opens on the intro */ }
    window.location.reload();
}

try {
    if (sessionStorage.getItem('impostor-screen') === 'setup') switchScreen('setup');
    sessionStorage.removeItem('impostor-screen');
} catch { /* storage blocked */ }

if ('serviceWorker' in navigator) {
    let controlled = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener('controllerchange', () => {
        updateReady = controlled; // the first install is not an update
        controlled = true;
        applyUpdate();
    });
    window.addEventListener('load', async () => {
        try {
            const registration = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
            // An installed app can stay open for days: look for updates on return and every hour.
            const check = () => {
                if (document.visibilityState !== 'visible') return;
                applyUpdate();
                registration.update().catch(() => { /* offline */ });
            };
            document.addEventListener('visibilitychange', check);
            setInterval(check, 60 * 60 * 1000);
        } catch (err) {
            console.warn('Service worker no disponible', err);
        }
    });
}
