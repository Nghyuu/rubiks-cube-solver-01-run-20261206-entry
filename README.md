[![Bounty](https://make.fun/badge/rubiks-cube-solver-01-run-20261206.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206)
[![Rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/Nghyuu/rubiks-cube-solver-01-run-20261206-entry/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206)
[![Reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/Nghyuu/rubiks-cube-solver-01-run-20261206-entry/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206)

# Rubik's Cube Solver

A two-phase (Kociemba) Rubik's Cube solver written from scratch in TypeScript,
running on Node 22 with no dependencies and no network.

## How it runs

```
MAKEFUN_INPUT_DIR=/input MAKEFUN_OUTPUT_DIR=/output node main.ts
```

It reads each instance at `$MAKEFUN_INPUT_DIR/<id>/cube.txt` (a 54-letter
facelet string, Kociemba order U, R, F, D, L, B) and writes
`$MAKEFUN_OUTPUT_DIR/<id>/solution.txt` with a move string (moves separated
by whitespace, half-turn metric). `$MAKEFUN_OUTPUT_DIR` must be set; there is
no fallback output directory.

## How it solves

- Phase 1 (IDA*) takes the cube into subgroup G1 (all corners and edges
  oriented, middle-slice edges in the middle slice), guided by combined
  pruning tables (corner-twist x slice, edge-flip x slice).
- Phase 2 (IDA*) solves inside G1 (U/D quarter turns, R/L/F/B half turns),
  guided by corner-permutation x slice and edge-permutation x slice tables,
  with a failed-state cache.
- Many phase-1 solutions are enumerated at several depths, ranked by
  (phase-1 depth + phase-2 lower bound), each probed with a fixed node
  budget; the shortest combined solution wins, and promising candidates are
  re-probed with larger budgets. The result is merged and cancelled.
- All move and pruning tables are generated at runtime from the six
  quarter-turns, so the repository ships no lookup data.
- Deterministic: every search is bounded by fixed node counts, never by
  wall-clock time, so two runs write identical bytes.

Practice set (kit): score 632,291 in ~3.3 s (all 10 cubes solved, 19-22 moves).
