// impostor-word-engine.ts
// UI-agnostic engine for "secret word + impostor" (Among Us tabletop style).

export type Id = string;
export type RNG = () => number;

export function mulberry32(seed: number): RNG {
  let t = seed >>> 0;
  return () => {
    t += 0x6D2B79F5;
    let x = Math.imul(t ^ (t >>> 15), 1 | t);
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle<T>(arr: T[], rng: RNG): T[] {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const temp = a[i];
    a[i] = a[j]!;
    a[j] = temp!;
  }
  return a;
}

export function sampleOne<T>(arr: T[], rng: RNG): T {
  if (!arr.length) throw new Error("sampleOne: empty array");
  const res = arr[Math.floor(rng() * arr.length)];
  if (res === undefined) throw new Error("sampleOne: undefined result");
  return res;
}

export type Role = "CREWMATE" | "IMPOSTOR";

export type Player = {
  id: Id;
  name: string;
};

export type WordCard =
  | { kind: "secret"; word: string; category?: string }
  | { kind: "impostor" };

export type Phase = "SETUP" | "CLUE" | "VOTE" | "REVEAL" | "END";

export type ClueEntry = {
  playerId: Id;
  clue: string; // stored normalized
  rawClue: string; // as given
  atMs: number;
};

export type VoteEntry = {
  voterId: Id;
  targetId: Id | "SKIP";
  atMs: number;
};

export type WinSide = "CREWMATES" | "IMPOSTORS" | "NONE";

export type EngineConfig = {
  impostorCount: number;        // >=1
  maxRounds: number;            // >=1
  seed?: number;

  // Validation rules
  enforceOneWord: boolean;      // true => exactly one "word token"
  forbidRepeatedClues: boolean; // true => no clue word repeats globally in game
  normalizeClues: "lower" | "none"; // default lower

  // Voting rules
  allowSkipVote: boolean;
  tiePolicy: "NO_ELIMINATION" | "ELIMINATE_NONE_BUT_ADVANCE"; // both mean no one eliminated; kept for explicitness
  requireAllVotes: boolean;     // true => wait all alive votes before resolving

  // Win conditions
  // - CREWMATES win when all impostors eliminated.
  // - IMPOSTORS win if they survive to maxRounds OR (optional) reach parity.
  impostorsWinOnSurviveToEnd: boolean; // if true, survive to maxRounds => IMPOSTORS win
  impostorsWinOnParity: boolean;       // if true, if impostors >= crewmates (alive) => IMPOSTORS win immediately

  // Optional impostor guess mechanic (single attempt per impostor)
  allowImpostorGuess: boolean;
  impostorGuessTiming: "AFTER_CLUES_BEFORE_VOTE" | "AFTER_ELIMINATION_REVEAL";
  impostorGuessOutcomeOnWrong: "NOTHING" | "ELIMINATE_GUESSER"; // if wrong, optionally eliminate the guesser

  // Suggested Improvements
  onlyGuessIfEliminated?: boolean; // If true, only the player eliminated in the REVEAL phase can guess

  // If true, REVEAL always waits for finishReveal(), so the UI can show the
  // vote result before the next round starts or the game ends.
  pauseOnReveal?: boolean;
};

export type ClueRejection = "EMPTY" | "NOT_ONE_WORD" | "NO_LETTERS" | "REPEATED" | "SECRET_WORD" | "FORBIDDEN";

export type GameState = {
  phase: Phase;
  round: number; // 1..maxRounds
  ended: boolean;

  players: Array<{
    id: Id;
    name: string;
    role: Role;
    alive: boolean;
    hasGuessed?: boolean;
  }>;

  // For UI display
  secret: { word: string; category?: string };

  // Turn management
  turnOrder: Id[];
  currentTurnIndex: number;

  // Round data
  cluesThisRound: ClueEntry[];
  votesThisRound: VoteEntry[];

  // Global constraints
  usedClueSet: Record<string, true>;
  forbiddenWords: string[]; // List of keywords that cannot be used as clues

  // Outcome
  eliminatedThisRound: Id | null | undefined;
  winner: WinSide;
};

export type EngineEvent =
  | { type: "GAME_STARTED"; state: GameState }
  | { type: "PHASE_CHANGED"; phase: Phase; state: GameState }
  | { type: "TURN_CHANGED"; playerId: Id; state: GameState }
  | { type: "CLUE_ACCEPTED"; entry: ClueEntry; state: GameState }
  | { type: "CLUE_REJECTED"; code: ClueRejection; reason: string; state: GameState }
  | { type: "VOTE_CAST"; entry: VoteEntry; state: GameState }
  | { type: "VOTE_REJECTED"; reason: string; state: GameState }
  | { type: "VOTE_RESOLVED"; eliminated: Id | null; tally: Record<string, number>; state: GameState }
  | { type: "IMPOSTOR_GUESS"; playerId: Id; guess: string; correct: boolean; state: GameState }
  | { type: "GAME_ENDED"; winner: WinSide; state: GameState };

export type Listener = (ev: EngineEvent) => void;

export class ImpostorWordEngine {
  private rng: RNG;
  private cfg: EngineConfig;
  private listeners: Set<Listener> = new Set();

  private state!: GameState;
  private cardsByPlayer: Record<Id, WordCard> = {};

  constructor(cfg: EngineConfig) {
    if (!Number.isInteger(cfg.impostorCount) || cfg.impostorCount < 1) throw new Error("impostorCount must be >= 1");
    if (cfg.maxRounds < 1) throw new Error("maxRounds must be >= 1");

    this.cfg = cfg;
    this.rng = mulberry32((cfg.seed ?? Date.now()) | 0);
  }

  on(listener: Listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getState(): GameState {
    return JSON.parse(JSON.stringify(this.state));
  }

  /** Returns each player's private card (secret word or impostor). Use in UI per-user. */
  getPrivateCard(playerId: Id): WordCard {
    const card = this.cardsByPlayer[playerId];
    if (!card) throw new Error("Unknown playerId");
    return JSON.parse(JSON.stringify(card));
  }

  /** Start a new game with players + secret word or word bank. */
  start(params: {
    players: Player[];
    secretWord?: { word: string; category?: string; forbidden?: string[] };
    wordBank?: Array<{ word: string; category?: string; forbidden?: string[] }>;
    categories?: string[];
    impostorCount?: number;
  }) {
    const { players } = params;
    if (players.length < 3) throw new Error("Need at least 3 players");
    if (new Set(players.map(p => p.id)).size !== players.length) throw new Error("Player ids must be unique");
    const impostorCount = params.impostorCount ?? this.cfg.impostorCount;
    if (!Number.isInteger(impostorCount) || impostorCount < 1) throw new Error("impostorCount must be >= 1");
    if (impostorCount >= players.length) throw new Error("impostorCount must be < players.length");

    let wordBank = params.wordBank ?? [];
    if (params.categories?.length) {
      const categorySet = new Set(params.categories.map(category => this.normalizeCategory(category)));
      wordBank = wordBank.filter(card =>
        card.category ? categorySet.has(this.normalizeCategory(card.category)) : false,
      );
    }

    const secret =
      params.secretWord ??
      (wordBank.length ? sampleOne(wordBank, this.rng) : null);

    if (!secret) throw new Error("Provide secretWord or non-empty wordBank");

    // Assign roles
    const ids = players.map(p => p.id);
    const shuffled = shuffle(ids, this.rng);
    const impostorIds = new Set(shuffled.slice(0, impostorCount));

    // Normalize forbidden words
    const forbidden = (secret.forbidden ?? []).map(w => this.normalizeClue(w));

    // Init state
    this.state = {
      phase: "SETUP",
      round: 1,
      ended: false,
      players: players.map(p => ({
        id: p.id,
        name: p.name,
        role: impostorIds.has(p.id) ? "IMPOSTOR" : "CREWMATE",
        alive: true,
        hasGuessed: false,
      })),
      secret: { word: secret.word, category: secret.category ?? "" },
      turnOrder: shuffle(ids, this.rng),
      currentTurnIndex: 0,
      cluesThisRound: [],
      votesThisRound: [],
      usedClueSet: {},
      forbiddenWords: forbidden,
      eliminatedThisRound: null,
      winner: "NONE",
    };

    // Private cards
    this.cardsByPlayer = {};
    for (const pl of this.state.players) {
      this.cardsByPlayer[pl.id] =
        pl.role === "IMPOSTOR"
          ? { kind: "impostor" }
          : { kind: "secret", word: secret.word, category: secret.category ?? "" };
    }

    this.emit({ type: "GAME_STARTED", state: this.getState() });
    this.setPhase("CLUE");
    this.emitTurn();
  }

  /** Submit a one-word clue for the current turn player. */
  submitClue(playerId: Id, clueRaw: string) {
    this.ensurePhase("CLUE");
    this.ensureAlive(playerId);
    this.ensureTurn(playerId);

    const clue = this.normalizeClue(clueRaw);

    const validation = this.validateClue(clueRaw, clue);
    if (validation) {
      this.emit({ type: "CLUE_REJECTED", code: validation.code, reason: validation.reason, state: this.getState() });
      return;
    }

    const entry: ClueEntry = {
      playerId,
      clue,
      rawClue: clueRaw,
      atMs: Date.now(),
    };

    this.state.cluesThisRound.push(entry);
    if (this.cfg.forbidRepeatedClues) this.state.usedClueSet[clue] = true;

    this.emit({ type: "CLUE_ACCEPTED", entry, state: this.getState() });

    // Advance turn
    this.advanceTurnOrMoveToVote();
  }

  /** True if a guess matches the secret word, tolerating accents, filler words and small typos. */
  isGuessCorrect(guessRaw: string): boolean {
    const guess = this.guessTokens(guessRaw);
    const secret = this.guessTokens(this.state.secret.word);
    if (!guess.length || guess.length !== secret.length) return this.eqLoose(guessRaw, this.state.secret.word);
    return guess.every((token, i) => this.similarToken(token, secret[i]!));
  }

  /**
   * Optional: impostor attempts to guess the secret word (timing controlled by config).
   * `acceptedByGroup` lets the table validate an answer the automatic match misses.
   */
  impostorGuess(playerId: Id, guessRaw: string, acceptedByGroup: boolean = false) {
    if (!this.cfg.allowImpostorGuess) return;
    this.ensureAlive(playerId, true); // Allow eliminated players if it's their "last chance"

    const pl = this.state.players.find(x => x.id === playerId)!;
    if (pl.role !== "IMPOSTOR") throw new Error("Only impostors can guess");
    if (pl.hasGuessed) throw new Error("This impostor already guessed");

    const timingOK =
      (this.cfg.impostorGuessTiming === "AFTER_CLUES_BEFORE_VOTE" && this.state.phase === "CLUE") ||
      (this.cfg.impostorGuessTiming === "AFTER_ELIMINATION_REVEAL" && this.state.phase === "REVEAL");

    if (!timingOK) throw new Error("Guess not allowed in current phase");

    // Special check for onlyGuessIfEliminated
    if (this.cfg.onlyGuessIfEliminated && this.state.phase === "REVEAL") {
      if (this.state.eliminatedThisRound !== playerId) {
        throw new Error("Only the eliminated player can guess in this phase");
      }
    }

    pl.hasGuessed = true;

    const correct = acceptedByGroup || this.isGuessCorrect(guessRaw);

    // Announce the guess first so listeners never receive it after GAME_ENDED.
    this.emit({
      type: "IMPOSTOR_GUESS",
      playerId,
      guess: guessRaw,
      correct,
      state: this.getState(),
    });

    if (correct) {
      this.state.winner = "IMPOSTORS";
      this.endGame();
    } else if (this.cfg.impostorGuessOutcomeOnWrong === "ELIMINATE_GUESSER" && pl.alive) {
      pl.alive = false;
      // If that elimination causes crewmate win:
      this.checkWinConditions();
      if (!this.state.ended && this.state.phase === "CLUE" && !this.currentTurnId()) {
        this.advanceTurnOrMoveToVote();
      }
    }
  }

  /** Cast a vote (target playerId or SKIP). */
  castVote(voterId: Id, targetId: Id | "SKIP") {
    this.ensurePhase("VOTE");
    this.ensureAlive(voterId);

    if (targetId === "SKIP" && !this.cfg.allowSkipVote) {
      this.emit({ type: "VOTE_REJECTED", reason: "Skip vote not allowed", state: this.getState() });
      return;
    }
    if (targetId !== "SKIP") this.ensureAlive(targetId);

    const already = this.state.votesThisRound.find(v => v.voterId === voterId);
    if (already) {
      this.emit({ type: "VOTE_REJECTED", reason: "Voter already voted", state: this.getState() });
      return;
    }

    const entry: VoteEntry = { voterId, targetId, atMs: Date.now() };
    this.state.votesThisRound.push(entry);
    this.emit({ type: "VOTE_CAST", entry, state: this.getState() });

    if (this.cfg.requireAllVotes) {
      const aliveCount = this.alivePlayers().length;
      if (this.state.votesThisRound.length >= aliveCount) {
        this.resolveVote();
      }
    }
  }

  /** Resolve vote now (useful if requireAllVotes=false and UI decides when to resolve). */
  resolveVote() {
    this.ensurePhase("VOTE");

    const alive = this.alivePlayers().map(p => p.id);
    const tally: Record<string, number> = {};

    for (const v of this.state.votesThisRound) {
      // ignore votes from dead (shouldn't happen) or to dead
      if (!alive.includes(v.voterId)) continue;
      if (v.targetId !== "SKIP" && !alive.includes(v.targetId)) continue;
      tally[v.targetId] = (tally[v.targetId] ?? 0) + 1;
    }

    // Determine top
    const entries = Object.entries(tally);
    if (!entries.length) {
      // no votes => no elimination
      this.state.eliminatedThisRound = null;
      this.emit({ type: "VOTE_RESOLVED", eliminated: null, tally, state: this.getState() });
      this.setPhase("REVEAL");
      this.advanceUnlessPaused();
      return;
    }

    // Find max votes
    let max = -1;
    for (const [, c] of entries) max = Math.max(max, c);

    const top = entries.filter(([, c]) => c === max).map(([k]) => k);

    // tie -> no elimination
    if (top.length !== 1) {
      this.state.eliminatedThisRound = null;
      this.emit({ type: "VOTE_RESOLVED", eliminated: null, tally, state: this.getState() });
      this.setPhase("REVEAL");
      this.advanceUnlessPaused();
      return;
    }

    const eliminatedKey = top[0];
    const eliminatedId = eliminatedKey === "SKIP" ? null : (eliminatedKey as Id);

    if (eliminatedId) {
      const pl = this.state.players.find(p => p.id === eliminatedId)!;
      pl.alive = false;
      this.state.eliminatedThisRound = eliminatedId;
    } else {
      this.state.eliminatedThisRound = null;
    }

    this.emit({ type: "VOTE_RESOLVED", eliminated: eliminatedId, tally, state: this.getState() });

    this.setPhase("REVEAL");

    // Stay in REVEAL while an eliminated impostor still has a last guess.
    const elim = this.state.players.find(p => p.id === eliminatedId);
    const canGuess =
      this.cfg.allowImpostorGuess &&
      this.cfg.impostorGuessTiming === "AFTER_ELIMINATION_REVEAL" &&
      elim?.role === "IMPOSTOR" &&
      !elim.hasGuessed;
    if (!canGuess) this.advanceUnlessPaused();
  }

  /** Manually advance from REVEAL to next round/end if we were waiting for a guess. */
  finishReveal() {
    this.ensurePhase("REVEAL");
    this.afterRevealAdvance();
  }

  // --------------------
  // Internals
  // --------------------

  private advanceUnlessPaused() {
    if (!this.cfg.pauseOnReveal) this.afterRevealAdvance();
  }

  private afterRevealAdvance() {
    // Check wins after elimination
    this.checkWinConditions();
    if (this.state.ended) return;

    // Advance round
    if (this.state.round >= this.cfg.maxRounds) {
      // End by limit
      if (this.cfg.impostorsWinOnSurviveToEnd) {
        this.state.winner = "IMPOSTORS";
      } else {
        this.state.winner = "NONE";
      }
      this.endGame();
      return;
    }

    this.state.round += 1;
    this.state.cluesThisRound = [];
    this.state.votesThisRound = [];
    this.state.eliminatedThisRound = undefined;

    // New turn order each round among alive players
    this.state.turnOrder = shuffle(this.alivePlayers().map(p => p.id), this.rng);
    this.state.currentTurnIndex = 0;

    this.setPhase("CLUE");
    this.emitTurn();
  }

  private checkWinConditions() {
    const alive = this.alivePlayers();
    const impostors = alive.filter(p => p.role === "IMPOSTOR").length;
    const crewmates = alive.filter(p => p.role === "CREWMATE").length;

    if (impostors === 0) {
      this.state.winner = "CREWMATES";
      this.endGame();
      return;
    }

    if (this.cfg.impostorsWinOnParity && impostors >= crewmates) {
      this.state.winner = "IMPOSTORS";
      this.endGame();
      return;
    }
  }

  endGame() {
    if (this.state.ended) return;
    this.state.phase = "END";
    this.state.ended = true;
    this.emit({ type: "GAME_ENDED", winner: this.state.winner, state: this.getState() });
  }

  private advanceTurnOrMoveToVote() {
    // Next alive player without a clue; robust to eliminations mid-phase.
    const nextIndex = this.state.turnOrder.findIndex(
      id => this.isAlive(id) && !this.state.cluesThisRound.some(c => c.playerId === id),
    );

    if (nextIndex === -1) {
      // all alive gave clue
      this.setPhase("VOTE");
      return;
    }

    this.state.currentTurnIndex = nextIndex;
    this.emitTurn();
  }

  private currentTurnId(): Id | undefined {
    const id = this.state.turnOrder[this.state.currentTurnIndex];
    return id !== undefined && this.isAlive(id) ? id : undefined;
  }

  private emitTurn() {
    const pid = this.currentTurnId();
    if (!pid) return; // edge case: game ended
    this.emit({ type: "TURN_CHANGED", playerId: pid, state: this.getState() });
  }

  private alivePlayers() {
    return this.state.players.filter(p => p.alive);
  }

  private isAlive(playerId: Id) {
    const pl = this.state.players.find(p => p.id === playerId);
    return !!pl?.alive;
  }

  private ensureAlive(playerId: Id, allowEliminated: boolean = false) {
    const pl = this.state.players.find(p => p.id === playerId);
    if (!pl) throw new Error("Unknown playerId");
    if (!pl.alive && !allowEliminated) throw new Error("Player is eliminated");
  }

  private ensurePhase(phase: Phase) {
    if (this.state.phase !== phase) throw new Error(`Invalid phase; expected ${phase}, got ${this.state.phase}`);
  }

  private setPhase(phase: Phase) {
    this.state.phase = phase;
    this.emit({ type: "PHASE_CHANGED", phase, state: this.getState() });
  }

  private ensureTurn(playerId: Id) {
    if (playerId !== this.currentTurnId()) throw new Error("Not this player's turn");
  }

  private normalizeClue(clueRaw: string) {
    const t = clueRaw.trim()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
    if (this.cfg.normalizeClues === "lower") return t.toLowerCase();
    return t;
  }

  private normalizeCategory(category: string) {
    return category.trim().toLowerCase();
  }

  private validateClue(raw: string, normalized: string): { code: ClueRejection; reason: string } | null {
    if (!raw || !raw.trim()) return { code: "EMPTY", reason: "Empty clue" };

    // enforce one-word rule (token-based)
    if (this.cfg.enforceOneWord) {
      // Accept letters/numbers with accents, hyphens; reject spaces beyond one token.
      const trimmed = raw.trim();
      if (/\s/.test(trimmed)) return { code: "NOT_ONE_WORD", reason: "Clue must be a single word (no spaces)" };
      if (!/[\p{L}\p{N}]/u.test(trimmed)) return { code: "NO_LETTERS", reason: "Clue must contain letters or numbers" };
    }

    // no repeat rule (own keys only: a clue like "constructor" is legitimate)
    if (this.cfg.forbidRepeatedClues && Object.hasOwn(this.state.usedClueSet, normalized)) {
      return { code: "REPEATED", reason: "Clue already used" };
    }

    // forbid the secret word, and any significant word inside a multi-word secret
    if (
      this.eqLoose(normalized, this.state.secret.word) ||
      this.tokens(this.state.secret.word).some(t => t.length >= 4 && this.eqLoose(normalized, t))
    ) {
      return { code: "SECRET_WORD", reason: "Cannot say the secret word" };
    }

    // forbid words in the forbidden list
    if (this.state.forbiddenWords.some(fw => this.eqLoose(normalized, fw))) {
      return { code: "FORBIDDEN", reason: "That clue is a forbidden word for this card" };
    }

    return null;
  }

  private tokens(text: string): string[] {
    return text
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean);
  }

  /** Words that matter in a guess: drops parentheticals, articles and "trastorno". */
  private guessTokens(text: string): string[] {
    const filler = new Set(["trastorno", "trastornos", "sindrome", "enfermedad", "de", "del", "la", "el", "los", "las", "por", "a", "al", "y", "en"]);
    return this.tokens(text.replace(/\([^)]*\)/g, " ")).filter(t => !filler.has(t));
  }

  /** Same token, or one typo apart when the word is long enough for that to be safe. */
  private similarToken(a: string, b: string): boolean {
    if (a === b) return true;
    if (Math.min(a.length, b.length) < 6 || Math.abs(a.length - b.length) > 1) return false;
    let start = 0;
    while (start < a.length && a[start] === b[start]) start++;
    let end = 0;
    while (end < Math.min(a.length, b.length) - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
    const restA = a.length - start - end;
    const restB = b.length - start - end;
    if (Math.max(restA, restB) <= 1) return true;
    // adjacent letters swapped
    return restA === 2 && restB === 2 && a[start] === b[start + 1] && a[start + 1] === b[start];
  }

  private eqLoose(a: string, b: string) {
    const na = a.trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    const nb = b.trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    return na === nb;
  }

  private emit(ev: EngineEvent) {
    for (const l of this.listeners) l(ev);
  }
}
