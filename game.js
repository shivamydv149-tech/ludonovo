'use strict';
// LudoNova game engine: pure rules, no I/O.
//
// Token position model (per player):
//   -1        in the home base
//   0..50     on the shared 52-cell track (0 = this player's start cell)
//   51..55    in this player's private home column
//   56        finished (home centre)

const START = { red: 0, green: 13, yellow: 26, blue: 39 };
const SAFE = new Set([0, 8, 13, 21, 26, 34, 39, 47]); // start cells + star cells (absolute track index)
const FINAL = 56;

const absCell = (color, pos) => (START[color] + pos) % 52;

function legalMoves(tokens, dice) {
  const out = [];
  tokens.forEach((p, i) => {
    if (p === -1) { if (dice === 6) out.push(i); }
    else if (p + dice <= FINAL) out.push(i);
  });
  return out;
}

// Tokens at the same position are interchangeable: returns one representative per distinct position.
function distinctMoves(tokens, legal) {
  const seen = new Set();
  return legal.filter((i) => (seen.has(tokens[i]) ? false : (seen.add(tokens[i]), true)));
}

function wouldCapture(players, pi, to) {
  if (to < 0 || to > 50) return false;
  const abs = absCell(players[pi].color, to);
  if (SAFE.has(abs)) return false;
  return players.some((op, oi) => oi !== pi && op.tokens.some((q) => q >= 0 && q <= 50 && absCell(op.color, q) === abs));
}

function applyMove(players, pi, ti, dice) {
  const me = players[pi];
  const from = me.tokens[ti];
  const to = from === -1 ? 0 : from + dice;
  me.tokens[ti] = to;
  const captured = [];
  if (to >= 0 && to <= 50) {
    const abs = absCell(me.color, to);
    if (!SAFE.has(abs)) {
      players.forEach((op, oi) => {
        if (oi === pi) return;
        op.tokens.forEach((q, qi) => {
          if (q >= 0 && q <= 50 && absCell(op.color, q) === abs) {
            op.tokens[qi] = -1;
            captured.push({ player: oi, token: qi });
          }
        });
      });
    }
  }
  return { from, to, captured, reachedHome: to === FINAL };
}

const score = (tokens) => tokens.reduce((s, p) => (p < 0 ? s : s + p + 1 + (p === FINAL ? 10 : 0)), 0);
const finishedCount = (tokens) => tokens.filter((p) => p === FINAL).length;
const allHome = (tokens) => tokens.every((p) => p === FINAL);

// Simple heuristic used for the practice bot and for auto-play after a timeout.
function chooseMove(players, pi, legal, dice) {
  const color = players[pi].color;
  let best = legal[0];
  let bestScore = -Infinity;
  for (const ti of legal) {
    const from = players[pi].tokens[ti];
    const to = from === -1 ? 0 : from + dice;
    let s = from / 10;
    if (to === FINAL) s += 100;
    if (wouldCapture(players, pi, to)) s += 80;
    if (from === -1) s += 50;
    if (to > 50) s += 30;
    else if (SAFE.has(absCell(color, to))) s += 15;
    if (s > bestScore) { bestScore = s; best = ti; }
  }
  return best;
}

module.exports = { START, SAFE, FINAL, absCell, legalMoves, distinctMoves, wouldCapture, applyMove, score, finishedCount, allHome, chooseMove };
