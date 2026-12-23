// Written by `npm run release`; a new value makes every installed app update itself.
const VERSION = 'a4460abe71';
const CACHE_NAME = `impostor-cache-${VERSION}`;
const NETWORK_TIMEOUT_MS = 3000;

const ASSETS = [
    './',
    './style.css',
    './app.js',
    './impostor-word-engine.js',
    './audio-engine.js',
    './card-utils.js',
    './favicon.svg',
    './manifest.json',
    './assets/fonts/outfit.woff2',
    './assets/fonts/press-start-2p.woff2',
    './impostor_deck_200_v1_1_normalizado.json',
    './medicine_general.json',
    './psychology.json'
];

self.addEventListener('install', event => {
    self.skipWaiting();
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then(cache => cache.addAll(ASSETS.map(url => new Request(url, { cache: 'reload' }))))
    );
});

self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys()
            // The origin may host other apps (GitHub Pages), so only drop our own caches.
            .then(keys => Promise.all(
                keys.filter(key => key.startsWith('impostor-cache-') && key !== CACHE_NAME)
                    .map(key => caches.delete(key))
            ))
            .then(() => self.clients.claim())
    );
});

async function store(key, response) {
    if (response.ok && !response.redirected) {
        const cache = await caches.open(CACHE_NAME);
        await cache.put(key, response);
    }
}

// Images and fonts rarely change: serve from cache, fill it on first use.
async function cacheFirst(event) {
    const cached = await caches.match(event.request);
    if (cached) return cached;
    const response = await fetch(event.request, { cache: 'no-cache' });
    event.waitUntil(store(event.request, response.clone()));
    return response;
}

// Code and decks: latest version when online, cached copy when offline or slow.
async function networkFirst(event, key) {
    // no-cache: ask the server every time; the HTTP cache may hold old files for minutes.
    const network = fetch(event.request, { cache: 'no-cache' }).then(response => {
        event.waitUntil(store(key, response.clone()));
        return response;
    });
    network.catch(() => { }); // handled below; avoids an unhandled rejection after the timeout
    const cached = await caches.match(key);
    if (!cached) return network;
    const timeout = new Promise(resolve => setTimeout(resolve, NETWORK_TIMEOUT_MS, cached));
    return Promise.race([network.catch(() => cached), timeout]);
}

self.addEventListener('fetch', event => {
    const { request } = event;
    if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;

    if (/\.(jpg|png|svg|woff2)$/.test(new URL(request.url).pathname)) {
        event.respondWith(cacheFirst(event));
    } else {
        event.respondWith(networkFirst(event, request.mode === 'navigate' ? './' : request));
    }
});
