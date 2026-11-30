#!/usr/bin/env node
/*
 * Plays one puzzle many times and reports what the computer attacked and how often the player won.
 * By default the player's side passes every turn (buys nothing, moves nothing), so the numbers show
 * what the computer makes of the position on its own; --player-ai has the computer play the player's
 * side too (the self-play used by tools/ai_bench.js).
 *
 *   node tools/ai_scenario.js puzzles/preserve-egypt.json [games=200] [--show] [--player-ai]
 *
 * --show prints the log of the first game.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const E = require('../js/engine.js');
const AI = require('../js/ai.js');

const args = process.argv.slice(2);
const file = args.find((a) => a.endsWith('.json'));
const games = +(args.find((a) => /^\d+$/.test(a)) || 200);
const show = args.includes('--show');
const playerAI = args.includes('--player-ai');
if (!file) { console.error('usage: node tools/ai_scenario.js puzzles/<id>.json [games] [--show]'); process.exit(1); }
const root = path.join(__dirname, '..');
const sc = JSON.parse(fs.readFileSync(path.resolve(root, file), 'utf8'));
const map = JSON.parse(fs.readFileSync(path.join(root, 'maps', sc.map + '.json'), 'utf8'));

let playerWins = 0;
const targets = {};
for (let n = 0; n < games; n++) {
  let g;
  if (playerAI) g = AI.selfPlay(map, sc, { seed: 1000 + n }).game;
  else {
    g = E.Game.create(map, sc, { seed: 1000 + n });
    g.s.autoCasualties = true;
    const ai = new AI(g, AI.opponentOptions(sc));
    let guard = 0;
    while (g.phase !== 'gameOver' && guard++ < 400) {
    if (g.isHuman(g.current())) {
      if (g.s.battle) { g.autoResolve(); g.closeBattle(); continue; }
      if (g.phase === 'combat' && g.s.battles.length) { g.startBattle(g.readyBattles()[0]); continue; }
      if (g.phase === 'purchase') g.commitPurchase();
      const r = g.nextPhase();
      if (!r.ok && g.phase === 'place') { for (const t of g.placeableLeft()) g.place(t, g.placeTargets(t)[0]); }
      continue;
    }
    const a = ai.step();
    if (!a) {
      if (g.s.battle && !g.s.battle.over) { g.autoResolve(); continue; }
      break;
    }
    }
  }
  const won = !!(g.s.result && g.s.result.won);
  if (show && n === 0) { console.log(g.s.log.map((l) => `${l.p}: ${l.m}`).join('\n')); console.log('result', JSON.stringify(g.s.result)); }
  if (won) playerWins++;
  for (const l of g.s.log) { const k = /^Battle in (.+): (.+)$/.exec(l.m); if (k && !g.isHuman(l.p)) { const key = `${k[1]} (${k[2]})`; targets[key] = (targets[key] || 0) + 1; } }
}
console.log(`${file}: player won ${playerWins}/${games} (${Math.round(100 * playerWins / games)}%)`);
console.log('battles fought:', JSON.stringify(targets));
