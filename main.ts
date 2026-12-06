// Rubik's Cube solver: Kociemba two-phase search, written from scratch.
//
// Reads each instance at $MAKEFUN_INPUT_DIR/<id>/cube.txt (54 facelets,
// Kociemba order U,R,F,D,L,B) and writes $MAKEFUN_OUTPUT_DIR/<id>/solution.txt.
// Deterministic: every search is bounded by fixed node counts, never by time.
//
// Method
// ------
// Phase 1 searches (IDA*) for sequences taking the cube into subgroup G1
// (all corners and edges oriented, middle-slice edges in the middle slice),
// guided by two combined pruning tables (corner-twist x slice and
// edge-flip x slice) built by breadth-first search at startup.
// Phase 2 searches inside G1 (only U/D quarter turns and R/L/F/B half turns)
// guided by corner-permutation x slice and edge-permutation x slice tables,
// with a failed-state cache (a state + last face proven unsolvable within
// a remaining depth is never expanded again at that depth or less).
// Many phase-1 solutions are enumerated at several depths, ranked by
// (phase-1 depth + phase-2 lower bound), and each is probed with a small
// fixed node budget; the shortest combined solution wins, then promising
// candidates are re-probed with larger budgets. The result is merged/cancelled.
// All move and pruning tables are generated at runtime from the six
// quarter-turns, so the repository ships no lookup data.

import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- faces/moves
const FACES = 'URFDLB';
// The six clockwise quarter turns, as cubie permutations and orientation
// deltas. cp[to]/ep[to] says which cubie moves into position `to`;
// co[to]/eo[to] is the orientation added there. (Standard cube geometry.)
const QUARTER = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2],
    ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0],
    ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0],
    ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1],
    ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];
// Move numbering: face * 3 + power, power 0 = quarter, 1 = half, 2 = counter.
// Phase 2 moves only (U/D quarters, R/L/F/B halves), as 18-move numbers.
const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];
const P2_FACE = [0, 0, 0, 3, 3, 3, 1, 4, 2, 5];
const MOVE_NAME = [];
for (let f = 0; f < 6; f++) for (let p = 0; p < 3; p++) MOVE_NAME.push(FACES[f] + ['', '2', "'"][p]);

// Facelet positions (0-based, face order U,R,F,D,L,B) of each corner/edge.
// Corner order: URF UFL ULB UBR DFR DLF DBL DRB; edge order:
// UR UF UL UB DR DF DL DB FR FL BL BR.
const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

// ---------------------------------------------------------------- combinatorics
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const BINOM = [];
for (let n = 0; n <= 12; n++) {
  BINOM.push([]);
  for (let k = 0; k <= 12; k++) BINOM[n].push(k === 0 || k === n ? 1 : (k > n ? 0 : BINOM[n - 1][k - 1] + BINOM[n - 1][k]));
}
const POW3 = [1, 3, 9, 27, 81, 243, 729];

// ---------------------------------------------------------------- cubie cube
function solvedCube() {
  return { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
}
function cloneCube(c) {
  return { cp: c.cp.slice(), co: c.co.slice(), ep: c.ep.slice(), eo: c.eo.slice() };
}
// Apply one quarter turn of `face` to the arrays in place.
function quarterTurn(c, face) {
  const q = QUARTER[face];
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[i] = c.cp[q.cp[i]]; co[i] = (c.co[q.cp[i]] + q.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[i] = c.ep[q.ep[i]]; eo[i] = (c.eo[q.ep[i]] + q.eo[i]) % 2; }
  c.cp = cp; c.co = co; c.ep = ep; c.eo = eo;
}
function applyMove(c, m) {
  const face = (m / 3) | 0, reps = (m % 3) + 1;
  for (let k = 0; k < reps; k++) quarterTurn(c, face);
}
function applyMoves(c, moves) {
  const r = cloneCube(c);
  for (const m of moves) applyMove(r, m);
  return r;
}
function fromFacelets(s) {
  if (!/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const c = solvedCube();
  const seenC = new Set(), seenE = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const a = s[CORNER_FACELET[i][ori]], b = s[CORNER_FACELET[i][(ori + 1) % 3]], d = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === a && cc[1] === b && cc[2] === d);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j); c.cp[i] = j; c.co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]], b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) { j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a); o = 1; }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j); c.ep[i] = j; c.eo[i] = o;
  }
  return c;
}

// ---------------------------------------------------------------- coordinates
function twistOf(co) { let t = 0; for (let i = 0; i < 7; i++) t += co[i] * POW3[i]; return t; }
function flipOf(eo) { let f = 0; for (let i = 0; i < 11; i++) f += eo[i] << i; return f; }
// Slice coordinate: which 4 of the 12 edge positions hold the middle-slice
// edges (FR, FL, BL, BR), ranked so the home positions {8,9,10,11} are 0.
// Positions p0<p1<p2<p3 rank as C(11-p3,1)+C(11-p2,2)+C(11-p1,3)+C(11-p0,4).
function sliceOf(ep) {
  const pos = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) pos.push(i);
  return BINOM[11 - pos[3]][1] + BINOM[11 - pos[2]][2] + BINOM[11 - pos[1]][3] + BINOM[11 - pos[0]][4];
}
function permIndex(p, n) {
  let idx = 0;
  for (let i = 0; i < n; i++) {
    let smaller = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) smaller++;
    idx += smaller * FACT[n - 1 - i];
  }
  return idx;
}
function decodePerm(idx, n) {
  const avail = [];
  for (let i = 0; i < n; i++) avail.push(i);
  const p = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i], q = (idx / f) | 0;
    idx -= q * f;
    p[i] = avail[q];
    avail.splice(q, 1);
  }
  return p;
}
function decodeTwist(t) {
  const co = new Array(8);
  let sum = 0;
  for (let i = 0; i < 7; i++) { co[i] = ((t / POW3[i]) | 0) % 3; sum += co[i]; }
  co[7] = (3 - (sum % 3)) % 3;
  return co;
}
function decodeFlip(f) {
  const eo = new Array(12);
  let sum = 0;
  for (let i = 0; i < 11; i++) { eo[i] = (f >> i) & 1; sum += eo[i]; }
  eo[11] = sum % 2;
  return eo;
}
// Inverse of sliceOf: returns the bit mask of the middle-edge positions.
function decodeSlice(idx) {
  const r = new Array(4);
  for (let k = 3; k >= 0; k--) {
    let p = k;
    while (p + 1 <= 11 && BINOM[p + 1][k + 1] <= idx) p++;
    idx -= BINOM[p][k + 1];
    r[k] = p;
  }
  const pos0 = 11 - r[3], pos1 = 11 - r[2], pos2 = 11 - r[1], pos3 = 11 - r[0];
  return (1 << pos0) | (1 << pos1) | (1 << pos2) | (1 << pos3);
}

// ---------------------------------------------------------------- move tables
function buildMoveTables() {
  const twistMove = new Uint16Array(2187 * 18);
  const flipMove = new Uint16Array(2048 * 18);
  const sliceMove = new Uint16Array(495 * 18);
  const cpMove = new Uint16Array(40320 * 10);
  const epMove = new Uint16Array(40320 * 10);
  const spMove = new Uint8Array(24 * 10);
  // Quarter-turn helpers on plain arrays.
  const turnCo = (co, face) => {
    const q = QUARTER[face], out = new Array(8);
    for (let i = 0; i < 8; i++) out[i] = (co[q.cp[i]] + q.co[i]) % 3;
    return out;
  };
  const turnEo = (eo, face) => {
    const q = QUARTER[face], out = new Array(12);
    for (let i = 0; i < 12; i++) out[i] = (eo[q.ep[i]] + q.eo[i]) % 2;
    return out;
  };
  const turnCp = (cp, face) => {
    const q = QUARTER[face], out = new Array(8);
    for (let i = 0; i < 8; i++) out[i] = cp[q.cp[i]];
    return out;
  };
  const turnEp = (ep, face) => {
    const q = QUARTER[face], out = new Array(12);
    for (let i = 0; i < 12; i++) out[i] = ep[q.ep[i]];
    return out;
  };
  const applyFaceTimes = (arr, face, reps, turn) => {
    let a = arr;
    for (let k = 0; k < reps; k++) a = turn(a, face);
    return a;
  };
  for (let t = 0; t < 2187; t++) {
    const co = decodeTwist(t);
    for (let f = 0; f < 6; f++) for (let p = 0; p < 3; p++) {
      twistMove[t * 18 + f * 3 + p] = twistOf(applyFaceTimes(co, f, p + 1, turnCo));
    }
  }
  for (let f0 = 0; f0 < 2048; f0++) {
    const eo = decodeFlip(f0);
    for (let f = 0; f < 6; f++) for (let p = 0; p < 3; p++) {
      flipMove[f0 * 18 + f * 3 + p] = flipOf(applyFaceTimes(eo, f, p + 1, turnEo));
    }
  }
  for (let s = 0; s < 495; s++) {
    const mask = decodeSlice(s);
    // A representative edge permutation with middle edges exactly on `mask`:
    // masked positions get 8..11 in order, the rest get 0..7 in order.
    const ep = new Array(12);
    let mi = 0, ui = 0;
    for (let i = 0; i < 12; i++) ep[i] = (mask >> i) & 1 ? 8 + mi++ : ui++;
    for (let f = 0; f < 6; f++) for (let p = 0; p < 3; p++) {
      const moved = applyFaceTimes(ep, f, p + 1, turnEp);
      sliceMove[s * 18 + f * 3 + p] = sliceOf(moved);
    }
  }
  for (let i = 0; i < 40320; i++) {
    const cp = decodePerm(i, 8);
    for (let k = 0; k < 10; k++) {
      const m = P2_MOVES[k], face = (m / 3) | 0;
      cpMove[i * 10 + k] = permIndex(applyFaceTimes(cp, face, (m % 3) + 1, turnCp), 8);
    }
  }
  for (let i = 0; i < 40320; i++) {
    const ep8 = decodePerm(i, 8);
    const ep = ep8.concat([8, 9, 10, 11]);
    for (let k = 0; k < 10; k++) {
      const m = P2_MOVES[k], face = (m / 3) | 0;
      const moved = applyFaceTimes(ep, face, (m % 3) + 1, turnEp);
      epMove[i * 10 + k] = permIndex(moved.slice(0, 8), 8);
    }
  }
  for (let i = 0; i < 24; i++) {
    const sp = decodePerm(i, 4);
    const ep = [0, 1, 2, 3, 4, 5, 6, 7, 8 + sp[0], 8 + sp[1], 8 + sp[2], 8 + sp[3]];
    for (let k = 0; k < 10; k++) {
      const m = P2_MOVES[k], face = (m / 3) | 0;
      const moved = applyFaceTimes(ep, face, (m % 3) + 1, turnEp);
      spMove[i * 10 + k] = permIndex([moved[8] - 8, moved[9] - 8, moved[10] - 8, moved[11] - 8], 4);
    }
  }
  return { twistMove, flipMove, sliceMove, cpMove, epMove, spMove };
}

// ---------------------------------------------------------------- pruning tables (BFS)
function buildPrune1a(T) {
  const N = 2187 * 495, tab = new Uint8Array(N).fill(255);
  const q = new Int32Array(N);
  tab[0] = 0; q[0] = 0;
  let head = 0, tail = 1;
  while (head < tail) {
    const s = q[head++], d = tab[s], tw = (s / 495) | 0, sl = s % 495;
    const baseT = tw * 18, baseS = sl * 18;
    for (let m = 0; m < 18; m++) {
      const ns = T.twistMove[baseT + m] * 495 + T.sliceMove[baseS + m];
      if (tab[ns] === 255) { tab[ns] = d + 1; q[tail++] = ns; }
    }
  }
  return tab;
}
function buildPrune1b(T) {
  const N = 2048 * 495, tab = new Uint8Array(N).fill(255);
  const q = new Int32Array(N);
  tab[0] = 0; q[0] = 0;
  let head = 0, tail = 1;
  while (head < tail) {
    const s = q[head++], d = tab[s], fl = (s / 495) | 0, sl = s % 495;
    const baseF = fl * 18, baseS = sl * 18;
    for (let m = 0; m < 18; m++) {
      const ns = T.flipMove[baseF + m] * 495 + T.sliceMove[baseS + m];
      if (tab[ns] === 255) { tab[ns] = d + 1; q[tail++] = ns; }
    }
  }
  return tab;
}
function buildPrune2a(T) {
  const N = 40320 * 24, tab = new Uint8Array(N).fill(255);
  const q = new Int32Array(N);
  tab[0] = 0; q[0] = 0;
  let head = 0, tail = 1;
  while (head < tail) {
    const s = q[head++], d = tab[s], cp = (s / 24) | 0, sp = s % 24;
    const baseC = cp * 10, baseS = sp * 10;
    for (let m = 0; m < 10; m++) {
      const ns = T.cpMove[baseC + m] * 24 + T.spMove[baseS + m];
      if (tab[ns] === 255) { tab[ns] = d + 1; q[tail++] = ns; }
    }
  }
  return tab;
}
function buildPrune2b(T) {
  const N = 40320 * 24, tab = new Uint8Array(N).fill(255);
  const q = new Int32Array(N);
  tab[0] = 0; q[0] = 0;
  let head = 0, tail = 1;
  while (head < tail) {
    const s = q[head++], d = tab[s], ep = (s / 24) | 0, sp = s % 24;
    const baseE = ep * 10, baseS = sp * 10;
    for (let m = 0; m < 10; m++) {
      const ns = T.epMove[baseE + m] * 24 + T.spMove[baseS + m];
      if (tab[ns] === 255) { tab[ns] = d + 1; q[tail++] = ns; }
    }
  }
  return tab;
}

// ---------------------------------------------------------------- search budgets (node counts, deterministic)
const GLOBAL_NODES_PER_CUBE = 20000000;
const ENUM_NODES_PER_DEPTH = 6000000;
const ENUM_SOLUTIONS_PER_DEPTH = 600;
const PROBE_NODES = 150000;
const REPROBE_NODES = 800000;
const RESCUE_NODES = 2000000;
const P2_CACHE_CAP = 800000;

class Solver {
  constructor() {
    this.T = buildMoveTables();
    this.p1a = buildPrune1a(this.T);
    this.p1b = buildPrune1b(this.T);
    this.p2a = buildPrune2a(this.T);
    this.p2b = buildPrune2b(this.T);
    this.nodes = 0;
    this.nodeLimit = 0;
    this.globalLimit = 0;
    this.outOfNodes = false;
    this.globalOut = false;
    this.p1Path = new Array(16);
    this.p2Path = new Array(20);
    this.p1Solutions = [];
    this.p2Found = null;
    this.p2Cache = new Map();
  }

  // Run fn with the node budget temporarily capped at `cap` more nodes.
  // Returns { result, capped }: capped is true when the (sub-)budget ran out.
  runCapped(cap, fn) {
    this.nodeLimit = Math.min(this.globalLimit, this.nodes + cap);
    this.outOfNodes = false;
    const result = fn();
    const capped = this.outOfNodes;
    if (this.nodes >= this.globalLimit) this.globalOut = true;
    this.nodeLimit = this.globalLimit;
    this.outOfNodes = false;
    return { result, capped };
  }

  // Record that (cp, ep, sp, lastFace) has no solution within `remaining`
  // moves. Only called on proven failures, never on budget cut-offs.
  p2CachePut(cp, ep, sp, lastFace, remaining) {
    if (this.p2Cache.size >= P2_CACHE_CAP) return;
    const key = (((cp * 40320 + ep) * 24 + sp) * 7) + (lastFace + 1);
    const old = this.p2Cache.get(key);
    if (old === undefined || old < remaining) this.p2Cache.set(key, remaining);
  }

  // Phase 1 IDA*: collect up to `cap` sequences of exactly `limit` moves
  // reaching G1. `lastFace` -1 at the root.
  dfs1(depth, limit, tw, fl, sl, lastFace, cap) {
    if (this.outOfNodes) return;
    this.nodes++;
    if (this.nodes > this.nodeLimit) { this.outOfNodes = true; return; }
    if (depth === limit) {
      if (tw === 0 && fl === 0 && sl === 0) this.p1Solutions.push(this.p1Path.slice(0, depth));
      return;
    }
    const h1 = this.p1a[tw * 495 + sl];
    const h2 = this.p1b[fl * 495 + sl];
    const h = h1 > h2 ? h1 : h2;
    if (depth + h > limit) return;
    const T = this.T;
    for (let m = 0; m < 18; m++) {
      const face = (m / 3) | 0;
      if (face === lastFace) continue;
      if (lastFace >= 0 && face === (lastFace + 3) % 6 && face < lastFace) continue;
      this.p1Path[depth] = m;
      this.dfs1(depth + 1, limit, T.twistMove[tw * 18 + m], T.flipMove[fl * 18 + m], T.sliceMove[sl * 18 + m], face, cap);
      if (this.p1Solutions.length >= cap || this.outOfNodes) return;
    }
  }

  // Phase 2 IDA*: first sequence of exactly `limit` moves solving the G1 cube.
  dfs2(depth, limit, cp, ep, sp, lastFace) {
    if (this.outOfNodes) return false;
    this.nodes++;
    if (this.nodes > this.nodeLimit) { this.outOfNodes = true; return false; }
    if (depth === limit) {
      if (cp === 0 && ep === 0 && sp === 0) { this.p2Found = this.p2Path.slice(0, depth); return true; }
      return false;
    }
    const remaining = limit - depth;
    const key = (((cp * 40320 + ep) * 24 + sp) * 7) + (lastFace + 1);
    const cached = this.p2Cache.get(key);
    if (cached !== undefined && cached >= remaining) return false;
    const h1 = this.p2a[cp * 24 + sp];
    const h2 = this.p2b[ep * 24 + sp];
    const h = h1 > h2 ? h1 : h2;
    if (depth + h > limit) {
      this.p2CachePut(cp, ep, sp, lastFace, remaining);
      return false;
    }
    const T = this.T;
    for (let k = 0; k < 10; k++) {
      const face = P2_FACE[k];
      if (face === lastFace) continue;
      if (lastFace >= 0 && face === (lastFace + 3) % 6 && face < lastFace) continue;
      this.p2Path[depth] = P2_MOVES[k];
      if (this.dfs2(depth + 1, limit, T.cpMove[cp * 10 + k], T.epMove[ep * 10 + k], T.spMove[sp * 10 + k], face)) return true;
      if (this.outOfNodes) return false;
    }
    this.p2CachePut(cp, ep, sp, lastFace, remaining);
    return false;
  }

  // Try to solve one phase-1 candidate's G1 cube within `maxD2` moves,
  // spending at most `cap` nodes over all depths tried. Returns the phase-2
  // move list, or null.
  probePhase2(cand, maxD2, cap) {
    let remaining = cap;
    for (let d2 = cand.lb2; d2 <= maxD2; d2++) {
      if (this.globalOut || remaining <= 0) return null;
      const before = this.nodes;
      const { result, capped } = this.runCapped(remaining, () => {
        this.p2Found = null;
        return this.dfs2(0, d2, cand.cpI, cand.epI, cand.spI, -1);
      });
      remaining -= (this.nodes - before);
      if (result) return this.p2Found;
      if (capped) return null;
    }
    return null;
  }

  // Phase-2 coordinates of the cube reached by a phase-1 solution.
  candidateFor(cube, sol1, d1) {
    const mid = applyMoves(cube, sol1);
    const cpI = permIndex(mid.cp, 8);
    const epI = permIndex(mid.ep.slice(0, 8), 8);
    const spI = permIndex([mid.ep[8] - 8, mid.ep[9] - 8, mid.ep[10] - 8, mid.ep[11] - 8], 4);
    const lb2 = Math.max(this.p2a[cpI * 24 + spI], this.p2b[epI * 24 + spI]);
    return { sol1, d1, cpI, epI, spI, lb2 };
  }

  enumerateDepth(cube, tw0, fl0, sl0, d1) {
    this.p1Solutions = [];
    this.runCapped(ENUM_NODES_PER_DEPTH, () => this.dfs1(0, d1, tw0, fl0, sl0, -1, ENUM_SOLUTIONS_PER_DEPTH));
    return this.p1Solutions.map((s1) => this.candidateFor(cube, s1, d1));
  }

  solveCube(cube) {
    const tw0 = twistOf(cube.co), fl0 = flipOf(cube.eo), sl0 = sliceOf(cube.ep);
    if (tw0 === 0 && fl0 === 0 && sl0 === 0 && permIndex(cube.cp, 8) === 0 && permIndex(cube.ep.slice(0, 8), 8) === 0) return [];
    const lb1 = Math.max(this.p1a[tw0 * 495 + sl0], this.p1b[fl0 * 495 + sl0]);
    this.nodes = 0;
    this.globalLimit = GLOBAL_NODES_PER_CUBE;
    this.nodeLimit = this.globalLimit;
    this.outOfNodes = false;
    this.globalOut = false;
    this.p2Cache = new Map();
    let best = Infinity, bestMoves = null;
    const byPromise = (a, b) => (a.d1 + a.lb2) - (b.d1 + b.lb2) || a.d1 - b.d1;
    // Pass A: enumerate phase-1 solutions at several depths, probe cheaply.
    let candidates = [];
    for (let d1 = lb1; d1 <= lb1 + 5 && !this.globalOut; d1++) {
      candidates = candidates.concat(this.enumerateDepth(cube, tw0, fl0, sl0, d1));
    }
    candidates.sort(byPromise);
    for (const cand of candidates) {
      if (this.globalOut) break;
      if (cand.d1 + cand.lb2 >= best) continue;
      const maxD2 = best === Infinity ? 18 : best - 1 - cand.d1;
      if (maxD2 < cand.lb2) continue;
      const found = this.probePhase2(cand, maxD2, PROBE_NODES);
      if (found !== null) {
        const total = cand.d1 + found.length;
        if (total < best) { best = total; bestMoves = cand.sol1.concat(found); }
      }
    }
    // Pass B: if still above 18, enumerate one depth deeper and re-probe the
    // most promising candidates with a larger budget.
    if (best > 18 && !this.globalOut) {
      const extra = this.enumerateDepth(cube, tw0, fl0, sl0, lb1 + 6);
      extra.sort(byPromise);
      for (const cand of extra) {
        if (this.globalOut) break;
        if (cand.d1 + cand.lb2 >= best) continue;
        const maxD2 = best - 1 - cand.d1;
        if (maxD2 < cand.lb2) continue;
        const found = this.probePhase2(cand, maxD2, PROBE_NODES);
        if (found !== null) {
          const total = cand.d1 + found.length;
          if (total < best) { best = total; bestMoves = cand.sol1.concat(found); }
        }
      }
      candidates = candidates.concat(extra);
      const promising = candidates.filter((c) => c.d1 + c.lb2 < best).sort(byPromise).slice(0, 120);
      for (const cand of promising) {
        if (this.globalOut) break;
        const maxD2 = best - 1 - cand.d1;
        if (maxD2 < cand.lb2) continue;
        const found = this.probePhase2(cand, maxD2, REPROBE_NODES);
        if (found !== null) {
          const total = cand.d1 + found.length;
          if (total < best) { best = total; bestMoves = cand.sol1.concat(found); }
        }
      }
    }
    // Rescue: still nothing at all — spend big budgets on the best few.
    if (bestMoves === null && !this.globalOut) {
      const top = candidates.sort(byPromise).slice(0, 20);
      for (const cand of top) {
        if (this.globalOut) break;
        const found = this.probePhase2(cand, 18, RESCUE_NODES);
        if (found !== null) { bestMoves = cand.sol1.concat(found); break; }
      }
    }
    if (bestMoves === null) return null;
    return simplify(bestMoves);
  }
}

// Merge consecutive same-face turns (U U -> U2, U U' -> nothing, ...).
function simplify(moves) {
  const out = [];
  for (const m of moves) {
    const face = (m / 3) | 0;
    const q = m % 3 === 0 ? 1 : m % 3 === 1 ? 2 : 3;
    if (out.length > 0 && ((out[out.length - 1] / 3) | 0) === face) {
      const prev = out[out.length - 1];
      const pq = prev % 3 === 0 ? 1 : prev % 3 === 1 ? 2 : 3;
      const total = (pq + q) % 4;
      out.pop();
      if (total === 1) out.push(face * 3);
      else if (total === 2) out.push(face * 3 + 1);
      else if (total === 3) out.push(face * 3 + 2);
    } else {
      out.push(m);
    }
  }
  return out;
}

// ---------------------------------------------------------------- main
function main() {
  const outDir = process.env.MAKEFUN_OUTPUT_DIR;
  if (!outDir) throw new Error('MAKEFUN_OUTPUT_DIR is not set');
  const inDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const solver = new Solver();
  const ids = readdirSync(inDir).sort();
  for (const id of ids) {
    const facelets = readFileSync(join(inDir, id, 'cube.txt'), 'utf8').trim();
    const cube = fromFacelets(facelets);
    let moves = [];
    if (cube) {
      const solved = solver.solveCube(cube);
      if (solved !== null) moves = solved;
    }
    const dir = join(outDir, id);
    mkdirSync(dir, { recursive: true });
    try { chmodSync(dir, 0o755); } catch {}
    const file = join(dir, 'solution.txt');
    writeFileSync(file, moves.map((m) => MOVE_NAME[m]).join(' ') + '\n');
    try { chmodSync(file, 0o644); } catch {}
  }
}
main();
