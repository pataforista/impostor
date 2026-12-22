import test from "node:test";
import assert from "node:assert/strict";
import { ImpostorWordEngine } from "../impostor-word-engine.js";

const base = {
    impostorCount: 1, maxRounds: 3, seed: 7,
    enforceOneWord: true, forbidRepeatedClues: true, normalizeClues: "lower",
    allowSkipVote: true, tiePolicy: "NO_ELIMINATION", requireAllVotes: false,
    impostorsWinOnSurviveToEnd: true, impostorsWinOnParity: true,
    allowImpostorGuess: true, impostorGuessTiming: "AFTER_ELIMINATION_REVEAL",
    impostorGuessOutcomeOnWrong: "NOTHING", onlyGuessIfEliminated: true, pauseOnReveal: true
};

function game({ n = 5, cfg = {}, word = "Trastorno bipolar I", forbidden = ["manía"] } = {}) {
    const engine = new ImpostorWordEngine({ ...base, ...cfg });
    const events = [];
    engine.on(ev => events.push(ev));
    const players = Array.from({ length: n }, (_, i) => ({ id: `${i}`, name: `J${i}` }));
    engine.start({ players, secretWord: { word, category: "Bipolares", forbidden } });
    const role = r => engine.getState().players.filter(p => p.role === r && p.alive);
    return { engine, events, role };
}
let n = 0;
function giveClues(engine) {
    while (engine.getState().phase === "CLUE") {
        const s = engine.getState();
        engine.submitClue(s.turnOrder[s.currentTurnIndex], `pista${n++}`);
    }
}
function voteOut(engine, target) {
    engine.getState().players.filter(p => p.alive).forEach(p => engine.castVote(p.id, target));
    engine.resolveVote();
}

test("REVEAL waits for finishReveal when an innocent is eliminated", () => {
    const { engine, role } = game();
    giveClues(engine);
    voteOut(engine, role("CREWMATE")[0].id);
    assert.equal(engine.getState().phase, "REVEAL");
    engine.finishReveal();
    assert.equal(engine.getState().phase, "CLUE");
    assert.equal(engine.getState().round, 2);
    assert.equal(engine.getState().turnOrder.length, 4);
});

test("a tie eliminates nobody and also pauses", () => {
    const { engine } = game({ n: 4 });
    giveClues(engine);
    [["0", "1"], ["1", "0"], ["2", "1"], ["3", "0"]].forEach(([a, b]) => engine.castVote(a, b));
    engine.resolveVote();
    assert.equal(engine.getState().phase, "REVEAL");
    assert.ok(engine.getState().players.every(p => p.alive));
});

test("without pauseOnReveal the engine still auto-advances", () => {
    const { engine, role } = game({ cfg: { pauseOnReveal: false } });
    giveClues(engine);
    voteOut(engine, role("CREWMATE")[0].id);
    assert.equal(engine.getState().round, 2);
});

test("impostors win by parity and by surviving all rounds", () => {
    const parity = game({ n: 3 });
    giveClues(parity.engine);
    voteOut(parity.engine, parity.role("CREWMATE")[0].id);
    parity.engine.finishReveal();
    assert.equal(parity.engine.getState().winner, "IMPOSTORS");

    const { engine } = game();
    for (let i = 0; i < 3; i++) { giveClues(engine); voteOut(engine, "SKIP"); engine.finishReveal(); }
    assert.equal(engine.getState().winner, "IMPOSTORS");
});

test("last guess: wrong loses, right wins, and the guess is announced before the end", () => {
    const lose = game();
    giveClues(lose.engine);
    const id = lose.role("IMPOSTOR")[0].id;
    voteOut(lose.engine, id);
    lose.engine.impostorGuess(id, "Esquizofrenia");
    assert.throws(() => lose.engine.impostorGuess(id, "otra"));
    lose.engine.finishReveal();
    assert.equal(lose.engine.getState().winner, "CREWMATES");

    for (const args of [["bipolar i"], ["algo parecido", true]]) {
        const win = game();
        giveClues(win.engine);
        const imp = win.role("IMPOSTOR")[0].id;
        voteOut(win.engine, imp);
        win.engine.impostorGuess(imp, ...args);
        assert.equal(win.engine.getState().winner, "IMPOSTORS");
        assert.deepEqual(win.events.slice(-2).map(e => e.type), ["IMPOSTOR_GUESS", "GAME_ENDED"]);
    }
});

test("guess matching tolerates typos but keeps distinct diagnoses apart", () => {
    const ok = (word, guess) => game({ word }).engine.isGuessCorrect(guess);
    assert.ok(ok("Esquizofrenia", "esquisofrenia"));
    assert.ok(ok("Trastorno depresivo persistente (distimia)", "depresivo persistente"));
    assert.ok(ok("Camión", "camion"));
    assert.ok(!ok("Trastorno bipolar I", "Trastorno bipolar II"));
    assert.ok(!ok("Despersonalización", "desrealización"));
    assert.ok(!ok("Trastorno de pánico", "trastorno"));
    assert.ok(!ok("Trastorno de pánico", ""));
});

test("clue validation codes", () => {
    const { engine, events } = game();
    const tryClue = clue => {
        const s = engine.getState();
        engine.submitClue(s.turnOrder[s.currentTurnIndex], clue);
        return events.findLast(e => e.type.startsWith("CLUE_")).code ?? "OK";
    };
    assert.equal(tryClue("  "), "EMPTY");
    assert.equal(tryClue("dos palabras"), "NOT_ONE_WORD");
    assert.equal(tryClue("¿?"), "NO_LETTERS");
    assert.equal(tryClue("MANIA"), "FORBIDDEN");
    assert.equal(tryClue("Bipolár"), "SECRET_WORD");
    assert.equal(tryClue("constructor"), "OK");
    assert.equal(tryClue("Constructor"), "REPEATED");
});

test("eliminating a guesser mid-phase skips nobody's turn", () => {
    const { engine, role } = game({
        cfg: { impostorGuessTiming: "AFTER_CLUES_BEFORE_VOTE", impostorGuessOutcomeOnWrong: "ELIMINATE_GUESSER", impostorCount: 2 }, n: 7
    });
    const imp = role("IMPOSTOR")[0].id;
    const s = engine.getState();
    engine.submitClue(s.turnOrder[0], "alfa");
    engine.impostorGuess(imp, "nada");
    giveClues(engine);
    const spoke = new Set(engine.getState().cluesThisRound.map(c => c.playerId));
    assert.ok(engine.getState().players.filter(p => p.alive).every(p => spoke.has(p.id)));
});

test("invalid setups are rejected", () => {
    assert.throws(() => game({ n: 2 }));
    assert.throws(() => game({ cfg: { impostorCount: NaN } }));
    assert.throws(() => game({ n: 3, cfg: { impostorCount: 3 } }));
});
