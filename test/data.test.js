import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { currentVersion, expectedVersion } from "../scripts/update-sw.js";
import { impostorHints, uniqueByWord } from "../card-utils.js";

const root = new URL("../", import.meta.url);
const read = f => readFileSync(new URL(f, root), "utf8");

for (const file of ["impostor_deck_200_v1_1_normalizado.json", "medicine_general.json", "psychology.json"]) {
    test(`deck ${file} is well formed`, () => {
        const { cards, meta } = JSON.parse(read(file));
        assert.equal(cards.length, meta.n_cards);
        assert.equal(new Set(cards.map(c => c.id)).size, cards.length);
        for (const c of cards) {
            assert.ok(c.palabra_secreta.trim() && c.categoria.trim(), c.id);
            assert.ok([1, 2, 3].includes(c.dificultad), c.id);
            for (const key of ["prohibidas", "cercanos_facil", "cercanos_dificil"]) assert.ok(c[key].length, `${c.id} ${key}`);
            // The impostor must never be handed a clue the engine would reject.
            const banned = new Set([c.palabra_secreta, ...c.prohibidas].map(w => w.toLowerCase()));
            assert.ok(impostorHints(c).every(h => !banned.has(h.toLowerCase())), `${c.id} hint`);
        }
    });
}

test("every asset precached by the service worker exists", () => {
    const list = read("sw.js").match(/const ASSETS = \[([\s\S]*?)\];/)[1];
    for (const [, path] of list.matchAll(/'\.\/([^']+)'/g)) assert.ok(existsSync(new URL(path, root)), path);
});

test("every element id used by app.js exists in index.html", () => {
    const ids = new Set([...read("index.html").matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
    for (const [, id] of read("app.js").matchAll(/\$\('([^']+)'\)/g)) assert.ok(ids.has(id), id);
});

test("a word present in two decks counts once", () => {
    const cards = [{ palabra_secreta: "Esquizofrenia" }, { palabra_secreta: "esquizofrenia " }, { palabra_secreta: "Gota" }];
    assert.equal(uniqueByWord(cards).length, 2);
});

test("sw.js is stamped with the current files (if this fails, run: npm run release)", () => {
    assert.equal(currentVersion(), expectedVersion());
});
