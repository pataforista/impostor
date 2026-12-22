const normalize = text => text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
const words = text => normalize(text).split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 2);

/**
 * Clues that can be shown to the impostor: the easiest level with any clue that
 * shares no word with the secret or the forbidden list. Otherwise the impostor
 * would repeat it and the game would reject it.
 */
export function impostorHints(card) {
    const banned = new Set([card.palabra_secreta, ...card.prohibidas].flatMap(words));
    const levels = [card.cercanos_facil, card.cercanos_medio, card.cercanos_dificil];
    const usable = levels.map(level => level.filter(clue => !words(clue).some(w => banned.has(w))));
    return usable.find(level => level.length) ?? card.cercanos_facil;
}

/** One card per secret word: some words appear in two decks and would come up twice as often. */
export function uniqueByWord(cards) {
    return [...new Map(cards.map(card => [normalize(card.palabra_secreta), card])).values()];
}
