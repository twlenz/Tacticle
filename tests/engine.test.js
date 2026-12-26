const test = require('node:test');
const assert = require('node:assert');
const E = require('../js/engine.js');
const AI = require('../js/ai.js');
const { map, scenario } = require('./fixture.js');

function newGame(over, seed) {
  return E.Game.create(map, scenario(over), { seed: seed == null ? 7 : seed });
}
const ids = (g, at, type, owner) => g.units(at).filter((u) => u.t === type && (!owner || u.o === owner)).map((u) => u.id);

test('setup: owners, units, turn order', () => {
  const g = newGame();
  assert.equal(g.current(), 'Germany');
  assert.equal(g.phase, 'purchase');
  assert.equal(g.s.terr.A1.o, 'Germany');
  assert.equal(g.s.terr.N.o, null);
  assert.equal(ids(g, 'A1', 'infantry').length, 2);
  assert.equal(g.s.powers.Germany.capital, 'A1');
  assert.equal(g.s.powers['Soviet Union'].capital, 'B2');
});

test('walking into an empty enemy territory captures it', () => {
  const g = newGame();
  g.nextPhase();
  const r = g.move('A1', ids(g, 'A1', 'infantry').slice(0, 1), 'B1');
  assert.ok(r.ok, r.error);
  assert.equal(r.kind, 'capture');
  assert.equal(g.s.terr.B1.o, 'Germany');
  assert.ok(g.s.terr.B1.conq);
});

test('tanks blitz through empty enemy land; infantry cannot pass', () => {
  const g = newGame();
  g.nextPhase();
  const tank = ids(g, 'A1', 'tank');
  const chk = g.checkMove('A1', tank, 'B2');
  assert.ok(chk.ok, chk.error);
  assert.deepEqual(chk.plan[0].blitz, ['B1']);
  // a tank with a friendly route does not blitz
  assert.deepEqual(g.checkMove('A2', ids(g, 'A2', 'tank'), 'B2').plan[0].blitz, []);
  g.move('A1', tank, 'B2');
  assert.equal(g.s.terr.B1.o, 'Germany', 'blitzed territory captured');
  const inf = ids(g, 'A1', 'infantry');
  assert.ok(!g.checkMove('A1', inf, 'B2').ok, 'infantry has 1 move');
});

test('tanks cannot blitz through occupied land; a move reports the route it took', () => {
  const g = newGame({ setup: Object.assign(scenario().setup, { B1: { owner: 'Soviet Union', units: { 'Soviet Union': { infantry: 1 } } } }) });
  g.nextPhase();
  const tank = ids(g, 'A1', 'tank');
  assert.equal(g.checkMove('A1', tank, 'B2').ok, false, 'B1 holds an infantry');
  const g2 = newGame();
  g2.nextPhase();
  const r = g2.move('A1', ids(g2, 'A1', 'tank'), 'B2');
  assert.deepEqual(r.path, ['A1', 'B1', 'B2']);
  assert.match(g2.s.log[g2.s.log.length - 1].m, /A1 → B1 → B2/);
});

test('neutral territory is impassable and noncombat cannot enter enemy land', () => {
  const g = newGame();
  g.nextPhase();
  assert.ok(!g.checkMove('A2', ids(g, 'A2', 'infantry'), 'N').ok);
  g.nextPhase(); // -> noncombat (no battles)
  assert.equal(g.phase, 'noncombatMove');
  assert.ok(!g.checkMove('A1', ids(g, 'A1', 'infantry'), 'B1').ok);
  assert.ok(g.checkMove('A1', ids(g, 'A1', 'infantry'), 'A2').ok);
});

test('battle: capture after defenders die, casualties and dice stats recorded', () => {
  const g = newGame({ setup: Object.assign(scenario().setup, { B1: { owner: 'Soviet Union', units: { 'Soviet Union': { infantry: 1 } } } }) }, 3);
  g.nextPhase();
  g.move('A1', ids(g, 'A1', 'tank'), 'B1');
  g.move('A2', ids(g, 'A2', 'tank'), 'B1');
  g.nextPhase();
  assert.equal(g.phase, 'combat');
  assert.deepEqual(g.s.battles, ['B1']);
  assert.ok(g.startBattle('B1').ok);
  g.autoResolve();
  assert.ok(g.s.battle.over);
  const res = g.s.battle.result;
  g.closeBattle();
  if (res === 'attacker') assert.equal(g.s.terr.B1.o, 'Germany');
  assert.ok(g.s.stats.Axis.n > 0);
  assert.ok(g.s.stats.Allies.n > 0);
  assert.equal(g.nextPhase().ok, true);
  assert.equal(g.phase, 'noncombatMove');
});

test('human casualty choice is validated', () => {
  const g = newGame({ setup: Object.assign(scenario().setup, { B1: { owner: 'Soviet Union', units: { 'Soviet Union': { infantry: 3 } } } }) }, 11);
  g.nextPhase();
  g.move('A1', ids(g, 'A1', 'infantry').concat(ids(g, 'A1', 'tank')), 'B1');
  g.nextPhase();
  g.startBattle('B1');
  let guard = 0;
  while (!g.s.battle.over && guard++ < 50) {
    const b = g.s.battle;
    if (b.need === 'roll') g.battleRoll();
    else if (b.need === 'casualties') {
      const ch = g.casualtyChoice('A');
      assert.ok(ch, 'attacker (human) must choose');
      if (ch.need > 0 && ch.units.length > ch.need) {
        assert.equal(g.battleAssign('A', []).ok, false, 'empty pick rejected');
      }
      assert.ok(g.battleAssign('A', ch.auto).ok);
    } else if (b.need === 'decision') g.battleContinue();
  }
  assert.ok(g.s.battle.over);
});

test('AA guns (1942) fire at most 3 shots each, only at aircraft', () => {
  const R = require('../js/rulesets.js').get('1942');
  const units = [{ id: 1, t: 'fighter', h: 0 }, { id: 2, t: 'tank', h: 0 }];
  assert.equal(E.maxAssignable(R, units, { any: 0, notAir: 0, notSub: 0, airOnly: 2 }), 1);
  assert.equal(E.validatePicks(R, units, { any: 0, notAir: 0, notSub: 0, airOnly: 1 }, [2]) !== null, true);
  assert.equal(E.validatePicks(R, units, { any: 0, notAir: 0, notSub: 0, airOnly: 1 }, [1]), null);
});

test('subs cannot hit aircraft; aircraft need a destroyer to hit subs', () => {
  const R = require('../js/rulesets.js').get('1942');
  const sea = [{ id: 1, t: 'fighter', h: 0 }, { id: 2, t: 'submarine', h: 0 }, { id: 3, t: 'destroyer', h: 0 }];
  assert.equal(E.maxAssignable(R, sea, { any: 0, notAir: 3, notSub: 0 }), 2, 'sub hits skip the fighter');
  assert.equal(E.maxAssignable(R, sea, { any: 0, notAir: 0, notSub: 3 }), 2, 'air hits skip the sub');
  assert.ok(E.validatePicks(R, sea, { any: 0, notAir: 1, notSub: 0 }, [1]));
});

test('in battle, aircraft facing only subs (no destroyer) and subs facing only aircraft do not roll', () => {
  // a sea battle on a two-zone board, like the odds simulator's
  const map = { id: 'm', powers: [{ id: 'A', team: 'Axis' }, { id: 'D', team: 'Allies' }],
    territories: [{ id: 'L', type: 'land', ipc: 0, adj: ['S'] }, { id: 'S', type: 'sea', adj: ['L', 'S0'] }, { id: 'S0', type: 'sea', adj: ['S'] }] };
  const battle = (att, def) => {
    const sc = { ruleset: '1942', playable: ['L', 'S', 'S0'], maxTurns: 3, objectives: [{ type: 'destroy', territories: ['S'] }],
      powers: { A: { team: 'Axis', controller: 'human', money: 0 }, D: { team: 'Allies', controller: 'ai', money: 0 } },
      setup: { L: { owner: 'A', units: {} } }, turnOrder: ['A', 'D'] };
    const g = E.Game.create(map, sc, { seed: 3, force: true });
    let id = g.s.nextId;
    for (const [t, n] of Object.entries(def)) for (let j = 0; j < n; j++) g.s.terr.S.u.push({ id: id++, t, o: 'D', ml: 0, h: 0 });
    for (const [t, n] of Object.entries(att)) for (let j = 0; j < n; j++) g.s.terr.S.u.push({ id: id++, t, o: 'A', ml: 0, h: 0, cm: true, prev: 'S0' });
    g.s.nextId = id; g.s.phase = 'combat'; g.s.battles = ['S'];
    g.startBattle('S');
    let guard = 0;
    while (g.s.battle && g.s.battle.need === 'roll' && guard++ < 6) g.battleRoll();
    return g.s.battle || g.s.lastBattle;
  };
  const b1 = battle({ fighter: 2 }, { submarine: 1 });
  assert.ok(!(b1.dice && b1.dice.A || []).some((d) => d.t === 'fighter'), 'fighters roll no dice at a lone sub');
  const b2 = battle({ submarine: 2 }, { fighter: 1 });
  assert.ok(!(b2.dice && b2.dice.A || []).some((d) => d.t === 'submarine'), 'subs roll no dice at a lone fighter');
  const b3 = battle({ fighter: 1, destroyer: 1 }, { submarine: 1 });
  assert.ok((b3.dice && b3.dice.A || []).some((d) => d.t === 'fighter'), 'with a destroyer, fighters roll');
});

test('battleship takes two hits; first hit is free by default', () => {
  const R = require('../js/rulesets.js').get('1942');
  const u = [{ id: 1, t: 'battleship', h: 0 }, { id: 2, t: 'destroyer', h: 0 }];
  assert.deepEqual(E.autoPicks(R, u, { any: 1, notAir: 0, notSub: 0 }, 'D'), [1]);
  assert.equal(E.maxAssignable(R, u, { any: 5, notAir: 0, notSub: 0 }), 3);
});

test('a battleship\'s second hit sinks it, so it costs the battleship and cheaper units go first', () => {
  const R = require('../js/rulesets.js').get('1942');
  const u = [{ id: 1, t: 'battleship', h: 0 }, { id: 2, t: 'destroyer', h: 0 }, { id: 3, t: 'cruiser', h: 0 }];
  assert.deepEqual(E.autoPicks(R, u, { any: 2, notAir: 0, notSub: 0 }, 'A'), [1, 2]);
  assert.deepEqual(E.autoPicks(R, u, { any: 3, notAir: 0, notSub: 0 }, 'A'), [1, 2, 3]);
  // already damaged: no free hit left
  const d = [{ id: 1, t: 'battleship', h: 1 }, { id: 2, t: 'destroyer', h: 0 }];
  assert.deepEqual(E.autoPicks(R, d, { any: 1, notAir: 0, notSub: 0 }, 'A'), [2]);
});

test('keepLand: an attacker pressing on keeps its strongest land unit while aircraft can take the hits', () => {
  const R = require('../js/rulesets.js').get('1942');
  const u = [{ id: 1, t: 'infantry' }, { id: 2, t: 'tank' }, { id: 3, t: 'fighter' }, { id: 4, t: 'fighter' }, { id: 5, t: 'fighter' }];
  const hits = { any: 4, notAir: 0, notSub: 0 };
  assert.deepEqual(E.autoPicks(R, u, hits, 'A', {}).sort(), [1, 2, 3, 4], 'cheapest first without it');
  assert.deepEqual(E.autoPicks(R, u, hits, 'A', { keepLand: true }).sort(), [1, 3, 4, 5], 'the tank stays');
  // a land unit survives anyway, or every unit is lost: nothing changes
  assert.deepEqual(E.autoPicks(R, u, { any: 1, notAir: 0, notSub: 0 }, 'A', { keepLand: true }), [1]);
  assert.deepEqual(E.autoPicks(R, u, { any: 5, notAir: 0, notSub: 0 }, 'A', { keepLand: true }).sort(), [1, 2, 3, 4, 5]);
  // hits aircraft cannot take still fall on land units
  assert.deepEqual(E.autoPicks(R, u, { any: 0, notAir: 2, notSub: 0 }, 'A', { keepLand: true }).sort(), [1, 2]);
  // defenders are not affected
  assert.deepEqual(E.autoPicks(R, u, hits, 'D', { keepLand: true }).sort(), [1, 2, 3, 4]);
});

test('transports are defenceless and taken last (1942)', () => {
  const R = require('../js/rulesets.js').get('1942');
  const u = [{ id: 1, t: 'transport', h: 0 }, { id: 2, t: 'destroyer', h: 0 }];
  const opts = { defenseless: true };
  assert.equal(E.validatePicks(R, u, { any: 1, notAir: 0, notSub: 0 }, [1], opts), 'Transports are taken last');
  assert.equal(E.validatePicks(R, u, { any: 1, notAir: 0, notSub: 0 }, [2], opts), null);
  assert.equal(E.maxAssignable(R, u, { any: 2, notAir: 0, notSub: 0 }, opts), 2);
});

test('transport: load, sail, amphibious landing captures empty island', () => {
  const g = newGame({ setup: Object.assign(scenario().setup, { I: { owner: 'United Kingdom', units: {} } }) });
  g.nextPhase();
  const inf = ids(g, 'A1', 'infantry');
  const r1 = g.move('A1', inf, 'S1');
  assert.ok(r1.ok, r1.error);
  assert.equal(r1.kind, 'load');
  const tr = ids(g, 'S1', 'transport');
  assert.ok(g.move('S1', tr, 'S2').ok);
  assert.equal(g.units('S2').filter((u) => u.tr).length, 2, 'cargo sails along');
  const cargo = g.units('S2').filter((u) => u.tr).map((u) => u.id);
  const r2 = g.move('S2', cargo, 'I');
  assert.ok(r2.ok, r2.error);
  assert.equal(r2.kind, 'amphibious');
  assert.equal(g.s.terr.I.o, 'Germany');
  const t = g.unit(tr[0]);
  assert.ok(t.unl);
  assert.ok(!g.canUnitMove(t, 'S2'), 'unloaded transport stops');
});

test('aircraft that cannot land are lost at the end of noncombat', () => {
  const g = newGame();
  g.nextPhase();
  g.nextPhase(); // straight to noncombat (no battles)
  // a fighter stranded at sea with no moves left (e.g. after a sea battle)
  const f = g.units('A1').find((u) => u.t === 'fighter');
  g._moveUnit(f, 'A1', 'S3');
  f.ml = 0;
  assert.equal(g.strandedAir().length, 1);
  const res = g.nextPhase();
  assert.equal(res.lost.length, 1);
  assert.equal(ids(g, 'S3', 'fighter').length, 0);
  assert.equal(g.s.losses.Axis, 10, 'counted in the IPC losses');
});

test('aircraft may only move where they can still return to friendly territory', () => {
  // I (enemy island) is 3 spaces from A1; a fighter (move 4) would have 1 left and no landing spot
  let g = newGame();
  g.nextPhase();
  const f = ids(g, 'A1', 'fighter');
  let r = g.checkMove('A1', f, 'I');
  assert.equal(r.ok, false);
  assert.match(r.error, /return/);
  assert.ok(!('I' in g.destinations('A1', f)), 'not highlighted');
  // attacking B2 leaves 2 moves and A3 (held all turn) in reach
  assert.ok(g.checkMove('A1', f, 'B2').ok);
  // a friendly carrier next to the island makes the attack legal
  g = newGame({ setup: Object.assign(scenario().setup, { S2: { units: { Germany: { carrier: 1 } } } }) });
  g.nextPhase();
  assert.ok(g.checkMove('A1', ids(g, 'A1', 'fighter'), 'I').ok, 'carrier in S2');
  // so does one of your own carriers that can still sail there this turn
  g = newGame({ setup: Object.assign(scenario().setup, { S1: { units: { Germany: { carrier: 1, destroyer: 1 } } } }) });
  g.nextPhase();
  assert.ok(g.checkMove('A1', ids(g, 'A1', 'fighter'), 'I').ok, 'carrier in S1 can reach S2');
  // ...but not once it has moved and used its movement
  const carrier = g.units('S1').find((u) => u.t === 'carrier');
  carrier.ml = 0;
  assert.equal(g.checkMove('A1', ids(g, 'A1', 'fighter'), 'I').ok, false);
  // noncombat: no flying off to empty sea
  g = newGame();
  g.nextPhase(); g.nextPhase();
  assert.equal(g.phase, 'noncombatMove');
  assert.equal(g.checkMove('A1', ids(g, 'A1', 'fighter'), 'S3').ok, false);
  assert.ok(g.checkMove('A1', ids(g, 'A1', 'fighter'), 'A3').ok);
});

test('aircraft cannot land in territory captured this turn', () => {
  const g = newGame();
  g.nextPhase();
  g.move('A1', ids(g, 'A1', 'infantry').slice(0, 1), 'B1'); // capture empty B1
  assert.equal(g.s.terr.B1.o, 'Germany');
  g.nextPhase(); // no battles -> noncombat
  const f = g.units('A1').find((u) => u.t === 'fighter');
  // with moves to spare it may pass through, but it cannot end its move there
  assert.ok(g.checkMove('A1', [f.id], 'B1').ok);
  f.ml = 1;
  const r = g.checkMove('A1', [f.id], 'B1');
  assert.equal(r.ok, false, 'B1 was captured this turn, so it is not a landing spot');
  assert.match(r.error, /return/);
});

test('no factory in play: noncombat moves end the turn, with no placement phase', () => {
  const g = newGame();
  g.s.terr.A1.u = g.s.terr.A1.u.filter((u) => u.t !== 'factory');
  g.commitPurchase();
  g.nextPhase(); g.nextPhase();
  assert.equal(g.phase, 'noncombatMove');
  g.nextPhase();
  assert.notEqual(g.current(), 'Germany', 'the turn passed without a placement phase');
});

test('purchase, placement at factory with capacity, income', () => {
  const g = newGame();
  assert.ok(g.buy('infantry', 4).ok);
  assert.equal(g.buy('tank', 2).ok, false, 'not enough money (12 + 12 > 20)');
  g.commitPurchase();
  assert.equal(g.s.powers.Germany.money, 8);
  g.nextPhase(); g.nextPhase(); g.nextPhase();
  assert.equal(g.phase, 'place');
  assert.ok(g.place('infantry', 'A1').ok);
  assert.ok(g.place('infantry', 'A1').ok);
  assert.ok(g.place('infantry', 'A1').ok);
  assert.equal(g.place('infantry', 'A1').ok, false, 'A1 produces up to 3');
  assert.equal(g.place('infantry', 'A2').ok, false, 'no factory');
  assert.ok(g.nextPhase().ok);
  assert.equal(g.current(), 'Soviet Union');
  assert.deepEqual(g.s.powers.Germany.unplaced, {}, 'nothing carries over');
  assert.equal(g.s.powers.Germany.money, 8 + 3 + 6, 'the infantry that did not fit is refunded; income from A1, A2, A3');
});

test('placement cannot end while a bought unit still fits; the player chooses which units fill the factory', () => {
  const g = newGame();
  assert.ok(g.buy('infantry', 2).ok);
  assert.ok(g.buy('artillery', 2).ok);
  g.commitPurchase();
  const money = g.s.powers.Germany.money;
  g.nextPhase(); g.nextPhase(); g.nextPhase();
  assert.equal(g.phase, 'place');
  assert.deepEqual(g.placeableLeft().sort(), ['artillery', 'infantry']);
  assert.ok(g.place('artillery', 'A1').ok);
  assert.ok(g.place('artillery', 'A1').ok);
  const r = g.nextPhase();
  assert.equal(r.ok, false, 'one more fits in A1');
  assert.match(r.error, /Infantry/);
  assert.ok(g.place('infantry', 'A1').ok);
  assert.deepEqual(g.refundDue(), { units: { infantry: 1 }, ipc: 3 });
  assert.ok(g.nextPhase().ok);
  assert.equal(g.s.powers.Germany.money, money + 3 + 6);
});

test('IPCs per turn: a set amount, changed by captures unless fixed', () => {
  const run = (pw, capture) => {
    const sc = scenario();
    Object.assign(sc.powers.Germany, pw);
    const g = E.Game.create(map, Object.assign(sc, { purchase: false }), { seed: 7 });
    if (capture) assert.ok(g.move('A1', ids(g, 'A1', 'infantry').slice(0, 1), 'B1').ok);
    const before = g.s.powers.Germany.money;
    let n = 0;
    while (g.current() === 'Germany' && n++ < 10) g.nextPhase();
    return g.s.powers.Germany.money - before;
  };
  assert.equal(run({}, false), 6, 'by default, the land held (3 + 2 + 1)');
  assert.equal(run({ income: 10 }, false), 10, 'the set amount');
  assert.equal(run({ income: 10 }, true), 10 + 2, 'plus what was captured (B1 is worth 2)');
  assert.equal(run({ income: 10, incomeFixed: true }, true), 10, 'fixed: captures change nothing');
  assert.equal(run({ income: 0 }, false), 0, 'none at all');
  const errs = E.Game.validate(map, Object.assign(scenario(), { powers: Object.assign(scenario().powers, { Germany: Object.assign({}, scenario().powers.Germany, { income: -2 }) }) }));
  assert.ok(errs.some((e) => e.level === 'error' && /per turn/.test(e.msg)));
});

test('without buying, a turn starts at combat moves and skips unit placement', () => {
  const g = newGame({ purchase: false });
  assert.equal(g.phase, 'combatMove');
  g.nextPhase(); // no battles: straight to noncombat moves
  assert.equal(g.phase, 'noncombatMove');
  g.nextPhase();
  assert.equal(g.current(), 'Soviet Union', 'the turn ended without a placement phase');
  assert.equal(g.phase, 'combatMove');
  assert.equal(E.PHASE_NAMES.combat, 'Battling');
});

test('capturing a capital takes the treasury', () => {
  const g = newGame({ setup: Object.assign(scenario().setup, { B2: { owner: 'Soviet Union', units: {} } }) });
  g.nextPhase();
  g.move('A2', ids(g, 'A2', 'tank'), 'B2');
  assert.equal(g.s.terr.B2.o, 'Germany');
  assert.equal(g.s.powers.Germany.money, 30);
  assert.equal(g.s.powers['Soviet Union'].money, 0);
});

test('capture objective at end of the player turn wins and records turns', () => {
  const g = newGame({ setup: Object.assign(scenario().setup, { B2: { owner: 'Soviet Union', units: {} } }) });
  g.nextPhase();
  g.move('A2', ids(g, 'A2', 'tank'), 'B2');
  g.nextPhase(); g.nextPhase(); g.nextPhase();
  assert.equal(g.phase, 'gameOver');
  assert.equal(g.s.result.won, true);
  assert.equal(g.s.result.turns, 1);
  assert.equal(g.s.history.length, 1);
  assert.equal(g.s.history[0].progress, 1);
});

test('running out of turns loses', () => {
  const g = newGame({ maxTurns: 1 });
  g.nextPhase(); g.nextPhase(); g.nextPhase(); g.nextPhase();
  assert.equal(g.phase, 'gameOver');
  assert.equal(g.s.result.won, false);
});

test('hold objective: losing the territory at any turn end loses', () => {
  const g = newGame({ objectives: [{ type: 'hold', territories: ['A3'] }], maxTurns: 2 });
  for (let i = 0; i < 4; i++) g.nextPhase();
  assert.equal(g.current(), 'Soviet Union');
  g.s.terr.A3.o = 'Soviet Union';
  for (let i = 0; i < 5; i++) g.nextPhase();
  assert.equal(g.phase, 'gameOver');
  assert.equal(g.s.result.won, false);
});

test('state survives a JSON round trip (save/restore)', () => {
  const g = newGame(null, 99);
  g.nextPhase();
  g.move('A2', ids(g, 'A2', 'tank'), 'B2');
  const saved = JSON.stringify(g.s);
  const h = new E.Game(map, scenario(), JSON.parse(saved));
  g.nextPhase(); h.nextPhase();
  g.startBattle('B2'); h.startBattle('B2');
  g.autoResolve(); h.autoResolve();
  assert.deepEqual(g.s.battle.result, h.s.battle.result);
  assert.deepEqual(g.s.stats, h.s.stats);
});

test('luck: z-score sign follows actual vs expected hits', () => {
  const g = newGame();
  g.s.stats.Axis = { exp: 3, act: 5, v: 2, n: 10 };
  const l = g.luck('Axis');
  assert.ok(l.diff > 0 && l.pct > 0.5);
});

test('rule sets load with their unit lists', () => {
  const Rules = require('../js/rulesets.js');
  assert.equal(Rules.get().id, '1942');
  assert.ok(!Rules.get('classic').units.artillery);
  assert.ok(!Rules.get('1941').units.aaa);
  assert.equal(Rules.get('revised').units.tank.cost, 5);
  assert.equal(Rules.get('classic').units.battleship.hp, 1);
});

test('losses: IPC value of destroyed units is tallied per team', () => {
  const g = newGame({ setup: Object.assign(scenario().setup, { B1: { owner: 'Soviet Union', units: { 'Soviet Union': { infantry: 2 } } } }) }, 5);
  g.nextPhase();
  g.move('A1', ids(g, 'A1', 'infantry').concat(ids(g, 'A1', 'tank')), 'B1');
  g.nextPhase();
  g.startBattle('B1');
  g.autoResolve();
  const lost = g.s.battle.lost || { A: {}, D: {} };
  const R = require('../js/rulesets.js').get('1942');
  const value = (m) => Object.keys(m).reduce((a, k) => a + m[k] * R.units[k].cost, 0);
  assert.equal(g.s.losses.Axis || 0, value(lost.A));
  assert.equal(g.s.losses.Allies || 0, value(lost.D));
  assert.ok((g.s.losses.Axis || 0) + (g.s.losses.Allies || 0) > 0);
});

test('objectives needed: any N of M capture targets wins; targets report each territory', () => {
  const sc = { objectives: [{ type: 'capture', territories: ['B1', 'B2', 'I'] }], objectivesNeeded: 1 };
  const g = newGame(sc);
  g.nextPhase();
  g.move('A1', ids(g, 'A1', 'infantry').slice(0, 1), 'B1');
  assert.deepEqual(g.objectiveTargets().map((t) => t.met), [true, false, false]);
  assert.equal(g.objectivesNeeded(), 1);
  g.nextPhase(); g.nextPhase(); g.nextPhase();
  assert.equal(g.phase, 'gameOver');
  assert.equal(g.s.result.won, true);
  // without the setting every target is needed
  const h = newGame({ objectives: [{ type: 'capture', territories: ['B1', 'B2'] }] });
  assert.equal(h.objectivesNeeded(), 2);
});

test('IPC line: destroying an infantry and a tank without losses reads Me 0 IPC / Them -9 IPC', () => {
  const D = require('../js/daily.js');
  const setup = Object.assign(scenario().setup, { B1: { owner: 'Soviet Union', units: { 'Soviet Union': { infantry: 1, tank: 1 } } } });
  let checked = 0;
  for (let seed = 1; seed < 200 && checked < 3; seed++) {
    const g = newGame({ setup }, seed);
    g.nextPhase();
    g.move('A1', ids(g, 'A1', 'infantry').concat(ids(g, 'A1', 'tank'), ids(g, 'A1', 'fighter')), 'B1');
    g.move('A2', ids(g, 'A2', 'infantry').concat(ids(g, 'A2', 'tank')), 'B1');
    g.nextPhase();
    g.startBattle('B1');
    g.autoResolve();
    const lost = g.s.battle.lost || { A: {}, D: {} };
    if (Object.keys(lost.A).length || g.s.battle.result !== 'attacker') continue; // want a flawless win
    checked++;
    assert.equal(g.s.losses.Axis || 0, 0);
    assert.equal(g.s.losses.Allies, 9, 'infantry 3 + tank 6');
    const line = D.shareText({ number: 1, title: 'T', won: true, turns: 1, maxTurns: 3, targets: [], luckYou: { dice: 1, diff: 0 }, luckFoe: { dice: 1, diff: 0 },
      lossYou: g.s.losses.Axis || 0, lossFoe: g.s.losses.Allies || 0 }).split('\n').find((l) => l.startsWith('Me '));
    assert.equal(line, 'Me 0 IPC / Them -9 IPC');
  }
  assert.ok(checked > 0, 'found flawless wins to check');
});

test('IPC losses always equal starting value + units placed - units left, per team', () => {
  const AI = require('../js/ai.js');
  const G = require('../js/generator.js');
  const tuv = (g) => {
    const out = {};
    for (const id of Object.keys(g.s.terr)) for (const u of g.s.terr[id].u) {
      if (g.def(u).infrastructure) continue;
      out[g.team(u.o)] = (out[g.team(u.o)] || 0) + g.def(u).cost;
    }
    return out;
  };
  const twMap = require('../maps/total_world_war.json');
  const cases = [];
  for (let i = 0; i < 4; i++) cases.push([map, scenario({ maxTurns: 4 }), i]);
  for (let i = 0; i < 4; i++) cases.push([twMap, G.generate(twMap, { seed: 50 + i, theater: ['eastern', 'pacific', 'mediterranean', 'china'][i], naval: i % 2 === 1, tune: 0, mapUnits: i % 2 === 0 }), i]);
  for (const [m, sc, seed] of cases) {
    const g = E.Game.create(m, sc, { seed: seed + 1 });
    const humans = Object.keys(g.s.powers).filter((p) => !g.s.powers[p].ai);
    for (const p of humans) g.s.powers[p].ai = true;
    g.humanTeam = () => g.s.powers[humans[0]].team;
    g.isHuman = (p) => humans.includes(p);
    const placed = {};
    const place = g.place.bind(g);
    g.place = (t, at) => {
      const r = place(t, at);
      if (r.ok && !g.R.units[t].infrastructure) placed[g.team(g.current())] = (placed[g.team(g.current())] || 0) + g.R.units[t].cost;
      return r;
    };
    const start = tuv(g);
    const ai = new AI(g);
    let n = 0;
    while (g.phase !== 'gameOver' && n++ < 20000) if (!ai.step()) break;
    const end = tuv(g);
    for (const t of new Set([...Object.keys(start), ...Object.keys(end)])) {
      assert.equal((g.s.losses || {})[t] || 0, (start[t] || 0) + (placed[t] || 0) - (end[t] || 0), `${m.id} ${sc.id || ''} ${t}`);
    }
  }
});

// ---- battles a person is in (uiHold): one roll at a time, casualties on show until the next action
function heldBattle(seed, sovietInf) {
  const g = newGame({ setup: Object.assign(scenario().setup, { B1: { owner: 'Soviet Union', units: { 'Soviet Union': { infantry: sovietInf } } } }) }, seed);
  g.s.uiHold = true;
  g.nextPhase();
  g.move('A1', ids(g, 'A1', 'infantry').concat(ids(g, 'A1', 'tank')), 'B1');
  g.move('A2', ids(g, 'A2', 'tank'), 'B1');
  g.nextPhase();
  assert.ok(g.startBattle('B1').ok);
  assert.ok(g.s.battle.hold);
  return g;
}
const soviets = (g) => g.units('B1').filter((u) => u.o === 'Soviet Union').length;
const germans = (g) => g.units('B1').filter((u) => u.o === 'Germany').length;

test('held battle: attacker rolls, defender casualties stay and fire back, attacker decides with casualties on show', () => {
  let sawDefHits = 0, sawAttHits = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const g = heldBattle(seed, 3);
    const b = g.s.battle;
    // 1. the attacker's roll only
    assert.ok(g.battleRoll().ok);
    assert.equal(b.need, 'roll');
    assert.equal(b.step, 'fireD', 'the defender rolls next');
    assert.equal(b.dice.A.length, 4);
    assert.equal(b.dice.D.length, 0);
    const defHits = (b.picks.D || []).length;
    assert.equal(soviets(g), 3, 'defender casualties are marked, not removed');
    if (defHits) {
      sawDefHits++;
      assert.deepEqual(g.casualtyChoice('D').picks, b.picks.D, 'default picks are on show');
    }
    // 2. the defender's roll: every defender fires, including the ones marked as casualties
    assert.ok(g.battleRoll().ok);
    assert.equal(b.dice.D.length, 3, 'casualties still fire back');
    assert.equal(b.dice.A.length, 4, 'the round keeps both sides\' dice');
    assert.equal(b.need, 'decision');
    assert.equal(b.doomed.length, defHits, 'defender picks were locked in by the defender roll');
    assert.equal(soviets(g), 3, 'still on the board until the attacker decides');
    const attHits = (b.picks.A || []).length;
    assert.equal(germans(g), 4);
    assert.equal(g.survivors('A').length, 4 - attHits);
    assert.equal(g.survivors('D').length, 3 - defHits);
    if (attHits) {
      sawAttHits++;
      // the attacker can still change its casualties: take tanks instead of infantry, or the other way round
      const ch = g.casualtyChoice('A');
      const alt = ch.units.filter((u) => !b.picks.A.includes(u.id)).slice(0, attHits).map((u) => u.id);
      if (alt.length === attHits) {
        assert.ok(g.battleAssign('A', alt).ok);
        assert.deepEqual(b.picks.A, alt);
      }
    }
    assert.equal(b.ending, 3 - defHits === 0 || 4 - attHits === 0);
    // 3. press the attack: only now do the round's casualties go
    const picksA = (b.picks.A || []).slice();
    assert.ok(g.battleContinue().ok);
    assert.equal(soviets(g), 3 - defHits);
    for (const id of picksA) assert.ok(!g.unit(id), 'attacker casualty removed');
    if (!g.s.battle.over) {
      assert.equal(g.s.battle.need, 'roll', 'the page rolls the next round itself (subs may dive first)');
      g.battleRoll();
      assert.equal(g.s.battle.round, 2);
      assert.equal(g.s.battle.step, 'fireD', 'the next round\'s attack is rolled');
      assert.equal(g.s.battle.dice.D.length, 0, 'last round\'s dice are cleared');
    }
  }
  assert.ok(sawDefHits && sawAttHits, 'some seeds score hits on both sides');
});

test('held and unheld battles play out the same (same dice, same default casualties)', () => {
  for (let seed = 1; seed <= 10; seed++) {
    const a = heldBattle(seed, 4);
    const c = heldBattle(seed, 4);
    c.s.uiHold = false;
    c.s.battle.hold = false;
    a.autoResolve();
    c.autoResolve();
    assert.equal(a.s.battle.result, c.s.battle.result, 'seed ' + seed);
    assert.deepEqual(a.units('B1').map((u) => u.id), c.units('B1').map((u) => u.id), 'seed ' + seed);
    assert.deepEqual(a.s.stats, c.s.stats, 'seed ' + seed);
  }
});

test('held battle: retreat removes the round\'s casualties first, then moves the survivors', () => {
  let retreated = 0;
  for (let seed = 1; seed <= 8; seed++) {
    const g = heldBattle(seed, 8);
    const b = g.s.battle;
    g.battleRoll();
    g.battleRoll();
    if (b.need !== 'decision' || b.ending) continue;
    const opts = g.retreatOptions();
    assert.ok(opts.length && opts.every((id) => id === 'A1' || id === 'A2'), 'back where they came from');
    const live = g.survivors('A').map((u) => u.id);
    const sovietsLeft = g.survivors('D').length;
    assert.ok(g.battleRetreat(opts[0]).ok);
    assert.ok(b.over && b.retreated);
    assert.equal(soviets(g), sovietsLeft);
    for (const id of live) assert.equal(g.whereIs(id), opts[0]);
    assert.equal(germans(g), 0);
    retreated++;
  }
  assert.ok(retreated > 0);
});

test('a battle saved mid-round by the earlier page still loads', () => {
  const g = heldBattle(3, 3);
  const st = JSON.parse(JSON.stringify(g.s));
  Object.assign(st.battle, { step: 'fire', held: true, need: 'casualties' });
  const h = new E.Game(map, scenario({ setup: Object.assign(scenario().setup, { B1: { owner: 'Soviet Union', units: { 'Soviet Union': { infantry: 3 } } } }) }), st);
  assert.equal(h.s.battle.step, 'fireA');
  assert.equal(h.s.battle.need, 'roll');
  assert.ok(!('held' in h.s.battle));
  h.autoResolve();
  assert.ok(h.s.battle.over);
});

// ---- units that cannot fight back (transports, AA guns) are destroyed rather than rolled at
function attackB1(seed, b1Units, movers) {
  const g = newGame({ setup: Object.assign(scenario().setup, { B1: { owner: 'Soviet Union', units: { 'Soviet Union': b1Units } } }) }, seed);
  g.s.uiHold = true;
  g.nextPhase();
  for (const [from, type] of movers) g.move(from, ids(g, from, type), 'B1');
  g.nextPhase();
  assert.ok(g.startBattle('B1').ok);
  return g;
}

test('AA guns alone are destroyed without a roll; the attacker takes the territory', () => {
  const g = attackB1(5, { aaa: 2 }, [['A1', 'tank']]);
  const b = g.s.battle;
  assert.ok(b.over, 'decided before any dice');
  assert.equal(b.result, 'attacker');
  assert.equal(g.s.stats.Axis.n, 0, 'nobody rolled');
  assert.equal(g.units('B1').filter((u) => u.t === 'aaa').length, 0);
  assert.equal(g.s.terr.B1.o, 'Germany');
  assert.equal(g.s.losses.Allies, 2 * g.R.units.aaa.cost, 'their value counts in the IPC exchange');
});

test('AA guns alone are destroyed without combat even when aircraft attack (rulebook pp. 16, 25: no AA shot)', () => {
  const g = attackB1(5, { aaa: 1 }, [['A1', 'tank'], ['A1', 'fighter']]);
  const b = g.s.battle;
  assert.ok(b.over);
  assert.equal(b.result, 'attacker');
  assert.equal(g.s.stats.Allies.n + g.s.stats.Axis.n, 0, 'no dice at all');
  assert.equal(ids(g, 'A1', 'fighter').length + g.units('B1').filter((u) => u.t === 'fighter').length, 1, 'the fighter is safe');
});

test('defenders left with only AA guns are destroyed at the end of the round, not rolled at round after round', () => {
  let checked = 0;
  for (let seed = 1; seed <= 30 && checked < 3; seed++) {
    const g = attackB1(seed, { infantry: 1, aaa: 1 }, [['A1', 'tank'], ['A2', 'tank']]);
    const b = g.s.battle;
    g.battleRoll();
    if (!b.picks.D || b.picks.D.length !== 1) continue; // want exactly one hit...
    assert.ok(g.battleAssign('D', ids(g, 'B1', 'infantry')).ok); // ...taken by the infantry, leaving the gun
    g.battleRoll();
    assert.ok(b.ending, 'the gun alone cannot fight back, so the battle is decided');
    assert.equal(b.autoLost.length, 1, 'shown as lost before the round is settled');
    const gun = b.autoLost[0];
    g.battleContinue();
    assert.ok(b.over && b.result === 'attacker');
    assert.ok(!g.unit(gun));
    assert.equal(b.round, 1);
    checked++;
  }
  assert.ok(checked > 0);
});

test('transports alone are sunk without a roll', () => {
  const g = newGame({ setup: Object.assign(scenario().setup, { S1: { units: { Germany: { destroyer: 1 } } }, S2: { units: { 'Soviet Union': { transport: 2 } } } }) }, 4);
  g.s.uiHold = true;
  g.nextPhase();
  assert.ok(g.move('S1', ids(g, 'S1', 'destroyer'), 'S2').ok);
  g.nextPhase();
  assert.ok(g.startBattle('S2').ok);
  const b = g.s.battle;
  assert.ok(b.over);
  assert.equal(b.result, 'attacker');
  assert.equal(g.units('S2').filter((u) => u.t === 'transport').length, 0);
  assert.equal(g.s.stats.Axis.n, 0);
});


// ---- 1942 Second Edition rulebook checks: placement in hostile seas, submarines, destroyers, defenceless transports
function seaGame(over, seed, ruleset) {
  const setup = Object.assign(scenario().setup, over);
  const g = newGame(Object.assign({ setup }, ruleset ? { ruleset } : {}), seed == null ? 3 : seed);
  g.s.uiHold = true;
  return g;
}
const toPhase = (g, ph) => { let n = 0; while (g.phase !== ph && n++ < 20) g.nextPhase(); assert.equal(g.phase, ph); };

test('new ships may be placed in a sea zone with enemy warships; no combat then, and the enemy must fight or leave on its turn', () => {
  const g = seaGame({ S1: { units: { 'Soviet Union': { destroyer: 1 } } } });
  g.buy('destroyer', 1);
  toPhase(g, 'place');
  const r = g.place('destroyer', 'S1');
  assert.ok(r.ok, r.error);
  assert.ok(!g.s.battle && !g.s.battles.length, 'no combat at placement');
  // the Soviet turn: its destroyer shares S1 with a German warship
  let n = 0;
  while (g.current() !== 'Soviet Union' && n++ < 20) g.nextPhase();
  toPhase(g, 'combatMove');
  g.nextPhase();
  assert.equal(g.phase, 'combat');
  assert.ok(g.s.battles.includes('S1'), 'staying means fighting');
});

test('leaving the shared sea zone avoids the battle', () => {
  const g = seaGame({ S1: { units: { 'Soviet Union': { destroyer: 1 } } } });
  g.buy('destroyer', 1);
  toPhase(g, 'place');
  g.place('destroyer', 'S1');
  let n = 0;
  while (g.current() !== 'Soviet Union' && n++ < 20) g.nextPhase();
  toPhase(g, 'combatMove');
  const r = g.move('S1', ids(g, 'S1', 'destroyer', 'Soviet Union'), 'S2');
  assert.ok(r.ok, r.error);
  g.nextPhase();
  assert.ok(!g.s.battles.includes('S1'));
});

test('Revised rules keep blocking placement among enemy warships', () => {
  const g = seaGame({ S1: { units: { 'Soviet Union': { destroyer: 1 } } } }, 3, 'revised');
  g.buy('destroyer', 1);
  toPhase(g, 'place');
  assert.equal(g.place('destroyer', 'S1').ok, false);
});

test('a submarine may end a noncombat move among enemy warships (no destroyer)', () => {
  const g = seaGame({ S1: { units: { Germany: { submarine: 1 } } }, S2: { units: { 'Soviet Union': { cruiser: 1 } } } });
  toPhase(g, 'noncombatMove');
  const r = g.move('S1', ids(g, 'S1', 'submarine'), 'S2');
  assert.ok(r.ok, r.error);
});

function subBattle(att, def, seed) {
  const g = seaGame({ S1: { units: { Germany: att } }, S2: { units: { 'Soviet Union': def } } }, seed);
  toPhase(g, 'combatMove');
  const r = g.move('S1', g.units('S1').filter((u) => u.o === 'Germany').map((u) => u.id), 'S2');
  assert.ok(r.ok, r.error);
  g.nextPhase();
  assert.ok(g.startBattle('S2').ok);
  return g;
}

test('defending submarines may submerge before a round when the attacker has no destroyer', () => {
  const g = subBattle({ cruiser: 1 }, { submarine: 1, transport: 1 });
  assert.ok(g.canSubmerge('D'));
  assert.ok(g.subChoicePending('D'));
  assert.ok(g.battleSubmerge('D').ok);
  const b = g.s.battle;
  // with the sub gone the transport is defenceless and is destroyed: the battle is over
  assert.ok(b.over);
  assert.equal(g.units('S2').filter((u) => u.t === 'submarine').length, 1, 'the submerged sub is still on the map');
  assert.equal(g.units('S2').filter((u) => u.t === 'transport').length, 0);
});

test('an enemy destroyer stops submerging and the surprise strike', () => {
  const g = subBattle({ destroyer: 1 }, { submarine: 1, cruiser: 1 });
  assert.ok(!g.canSubmerge('D'));
  assert.equal(g.battleSubmerge('D').ok, false);
  g.battleRoll();
  const b = g.s.battle;
  assert.ok(!b.dice.D.some((d) => d.k === 'subs'), 'no surprise strike against a destroyer');
});

test('submarines strike first when the enemy has no destroyer, and their hits cannot fall on aircraft', () => {
  for (let seed = 1; seed <= 6; seed++) {
    const g = subBattle({ submarine: 2, fighter: 0 }, { cruiser: 1, fighter: 0 }, seed);
    g.battleRoll();
    const b = g.s.battle;
    assert.equal(b.dice.A.filter((d) => d.k === 'subs').length, 2, 'surprise strike');
    assert.equal(b.dice.D.length, 0, 'before any defender dice');
  }
});

test('transports with subs against aircraft only: the transports are defenceless (rulebook p. 17)', () => {
  const g = seaGame({ S1: { units: { 'Soviet Union': { submarine: 1, transport: 2 } } } });
  toPhase(g, 'combatMove');
  const r = g.move('A1', ids(g, 'A1', 'fighter'), 'S1');
  assert.ok(r.ok, r.error);
  g.nextPhase();
  assert.ok(g.startBattle('S1').ok);
  const b = g.s.battle;
  assert.equal(g.units('S1').filter((u) => u.t === 'transport').length, 0, 'transports destroyed without a roll');
  assert.ok(b.over, 'fighter and sub cannot hit each other');
});

test('attacking transports that can retreat are not destroyed as defenceless', () => {
  const g = seaGame({ S1: { units: { Germany: { transport: 1, destroyer: 1 } } }, S2: { units: { 'Soviet Union': { cruiser: 1, destroyer: 2 } } } });
  toPhase(g, 'combatMove');
  g.move('S1', g.units('S1').filter((u) => u.o === 'Germany').map((u) => u.id), 'S2');
  g.nextPhase();
  g.startBattle('S2');
  const b = g.s.battle;
  assert.ok(!b.over);
  assert.equal(g._helplessVictims(g._side('A').filter((u) => u.t === 'transport'), g._side('D'), 'A').length, 0, 'it can retreat to S1');
});

// ---- objectives: the computer's own, IPC goals, and a check on one turn
test('opponent objectives: the computer wins by holding its target at the end of its turn', () => {
  const g = newGame({ objectives: [{ type: 'capture', territories: ['B2'] }, { side: 'opponent', type: 'capture', territories: ['A3'] }] });
  assert.equal(g.objectiveStatus().length, 1, 'the player\'s list leaves the computer\'s out');
  assert.equal(g.opponentTargets()[0].id, 'A3');
  assert.equal(g.opponentStatus()[0].met, false);
  g.s.terr.A3.o = 'Soviet Union';
  assert.equal(g.opponentStatus()[0].met, true);
  // end the German turn, then the Soviet turn: the Soviets hold A3 at the end of theirs
  let n = 0;
  while (g.current() === 'Germany' && n++ < 10) g.nextPhase();
  assert.notEqual(g.phase, 'gameOver', 'not checked at the end of the player\'s turn');
  while (g.current() === 'Soviet Union' && g.phase !== 'gameOver' && n++ < 20) g.nextPhase();
  assert.equal(g.phase, 'gameOver');
  assert.equal(g.s.result.won, false);
  assert.match(g.s.result.reason, /enemy/);
});

test('bank objective: met when the side has that much money at the check', () => {
  const g = newGame({ objectives: [{ type: 'bank', ipc: 25 }], purchase: false });
  assert.equal(g.objectiveStatus()[0].met, false, '20 IPC to start');
  assert.deepEqual(g.objectiveTargets(), [{ id: null, type: 'bank', met: false }]);
  assert.equal(g.objectivesNeeded(), 1);
  let n = 0;
  while (g.current() === 'Germany' && g.phase !== 'gameOver' && n++ < 10) g.nextPhase();
  // income (3 + 2 + 1 IPC of German land) takes the bank to 26 at the end of the turn
  assert.equal(g.phase, 'gameOver');
  assert.ok(g.s.result.won, g.s.result.reason);
});

test('damage objective: enough enemy value destroyed, own losses within the limit', () => {
  const g = newGame({ objectives: [{ type: 'damage', inflict: 6, maxLoss: 3 }] });
  g.s.losses = { Allies: 6, Axis: 4 };
  let st = g.objectiveStatus()[0];
  assert.equal(st.inflicted, 6);
  assert.equal(st.taken, 4);
  assert.equal(st.met, false, 'lost too much');
  g.s.losses.Axis = 3;
  st = g.objectiveStatus()[0];
  assert.equal(st.met, true);
});

test('winCheck "turn": objectives count only at the end of that turn, and missing them there ends the game', () => {
  const g = newGame({ objectives: [{ type: 'bank', ipc: 1 }], winCheck: 'turn', checkTurn: 2, maxTurns: 3, purchase: false });
  let n = 0;
  while (g.s.round === 1 && g.phase !== 'gameOver' && n++ < 30) g.nextPhase();
  assert.notEqual(g.phase, 'gameOver', 'met in turn 1, but only turn 2 counts');
  while (g.phase !== 'gameOver' && n++ < 60) g.nextPhase();
  assert.ok(g.s.result.won);
  assert.equal(g.s.result.turns, 2);
  const h = newGame({ objectives: [{ type: 'bank', ipc: 999 }], winCheck: 'turn', checkTurn: 2, maxTurns: 3, purchase: false });
  n = 0;
  while (h.phase !== 'gameOver' && n++ < 60) h.nextPhase();
  assert.equal(h.s.result.won, false);
  assert.equal(h.s.result.turns, 2, 'the game ends at the check');
});

test('validation of the new objectives', () => {
  const { map: m, scenario: S } = require('./fixture.js');
  const v = (o) => E.Game.validate(m, S(o)).filter((x) => x.level === 'error').map((x) => x.msg);
  assert.ok(v({ objectives: [{ side: 'opponent', type: 'capture', territories: ['A1'] }] }).some((x) => /for the player/.test(x)));
  assert.ok(v({ objectives: [{ type: 'bank' }] }).some((x) => /bank/.test(x)));
  assert.ok(v({ objectives: [{ type: 'damage', inflict: 0 }] }).some((x) => /damage/.test(x)));
  assert.ok(v({ winCheck: 'turn', checkTurn: 9 }).some((x) => /checked on/.test(x)));
  assert.deepEqual(v({ objectives: [{ type: 'bank', ipc: 30 }, { side: 'opponent', type: 'damage', inflict: 10 }] }), []);
});

// ---- unloading from a sea zone with a battle still to fight: the landing waits on that battle
function landingGame(s2Enemy, iOwner, fleet) {
  const g = seaGame({
    S1: { units: { Germany: Object.assign({ transport: 1 }, fleet || { destroyer: 1 }) } },
    S2: { units: { 'United Kingdom': s2Enemy } },
    I: { owner: iOwner, units: {} },
  }, 5);
  g.nextPhase(); // combat move
  assert.ok(g.move('A1', ids(g, 'A1', 'infantry'), 'S1').ok);
  const fleetIds = g.units('S1').filter((u) => u.o === 'Germany' && !u.tr).map((u) => u.id);
  const r = g.move('S1', fleetIds, 'S2');
  assert.ok(r.ok, r.error);
  const cargo = g.units('S2').filter((u) => u.tr).map((u) => u.id);
  const u = g.move('S2', cargo, 'I');
  assert.ok(u.ok, u.error);
  g.nextPhase(); // combat
  assert.equal(g.phase, 'combat');
  return { g, cargo };
}
const fightTo = (g, id, decide) => { assert.ok(g.startBattle(id).ok); g.autoResolve(decide); const res = g.s.battle.result; g.closeBattle(); return res; };

test('amphibious assault: the sea battle comes first, and a lost one destroys the troops waiting to land', () => {
  const { g, cargo } = landingGame({ battleship: 3 }, 'United Kingdom');
  assert.ok(g.s.battles.includes('I'), 'the landing is declared');
  assert.ok(!g.readyBattles().includes('I'), 'it waits on the sea battle');
  assert.equal(g.startBattle('I').ok, false);
  const res = fightTo(g, 'S2');
  assert.notEqual(res, 'attacker');
  for (const id of cargo) assert.equal(g.unit(id), null, 'troops do not land');
  assert.ok(!g.s.battles.includes('I'), 'the landing is called off');
  assert.equal(g.s.terr.I.o, 'United Kingdom');
});

test('a sea battle that is won lets the declared landing go ahead', () => {
  const { g, cargo } = landingGame({ destroyer: 1 }, 'United Kingdom', { battleship: 3 });
  assert.equal(fightTo(g, 'S2'), 'attacker');
  for (const id of cargo) assert.equal(g.whereIs(id), 'I');
  assert.ok(g.readyBattles().includes('I'));
  fightTo(g, 'I');
  assert.equal(g.s.terr.I.o, 'Germany');
  assert.ok(g.units('I').every((u) => !u.seaWait));
});

test('unloading into friendly territory from a contested sea zone also depends on the sea battle', () => {
  const { g, cargo } = landingGame({ battleship: 3 }, 'Germany');
  assert.ok(!g.s.battles.includes('I'));
  for (const id of cargo) assert.equal(g.whereIs(id), 'I', 'declared');
  assert.notEqual(fightTo(g, 'S2'), 'attacker');
  for (const id of cargo) assert.equal(g.unit(id), null, 'lost with the failed sea battle');
});

test('troops waiting to land sink with their transport even if the sea battle is won', () => {
  const { g, cargo } = landingGame({ destroyer: 1 }, 'Germany', { battleship: 1 });
  const tr = g.units('S2').find((u) => u.t === 'transport');
  g._kill(tr);
  for (const id of cargo) assert.equal(g.unit(id), null);
});

test('a battleship that survives a battle is repaired when the battle ends, on either side', () => {
  const g = seaGame({ S1: { units: { Germany: { battleship: 1 } } }, S2: { units: { 'United Kingdom': { battleship: 1, destroyer: 1 } } } }, 5);
  g.nextPhase();
  assert.ok(g.move('S1', ids(g, 'S1', 'battleship'), 'S2').ok);
  g.nextPhase();
  assert.ok(g.startBattle('S2').ok);
  let sawDamage = false;
  let n = 0;
  while (!g.s.battle.over && n++ < 200) {
    const b = g.s.battle;
    if (b.need === 'roll') g.battleRoll();
    else if (b.need === 'casualties') { for (const side of ['A', 'D']) if (b.pend[side] && !b.picks[side]) g.battleAssign(side, g.casualtyChoice(side).auto); }
    else if (b.need === 'decision') g.battleContinue();
    if (g.units('S2').some((u) => u.t === 'battleship' && u.h)) sawDamage = true;
  }
  assert.ok(sawDamage, 'a battleship took a hit during the battle');
  assert.ok(g.units('S2').filter((u) => u.t === 'battleship').every((u) => !u.h), 'survivors are repaired at once');
});

// ---- fighters landing on a carrier bought this turn (rulebook: even in a hostile sea zone)
function newCarrierGame(over, buyCarrier) {
  const g = seaGame(Object.assign({ S1: { units: { 'United Kingdom': { destroyer: 1 } } } }, over || {}));
  if (buyCarrier !== false) assert.ok(g.buy('carrier', 1).ok !== false);
  toPhase(g, 'noncombatMove');
  return g;
}
test('noncombat: a fighter may end in a hostile sea zone next to its factory to land on a carrier bought this turn', () => {
  const g = newCarrierGame();
  const f = ids(g, 'A1', 'fighter');
  const r = g.move('A1', f, 'S1');
  assert.ok(r.ok, r.error);
  assert.equal(g.strandedAir().length, 0, 'not lost at the end of noncombat');
  toPhase(g, 'place');
  assert.equal(g.unit(f[0]) && g.whereIs(f[0]), 'S1');
  assert.equal(g.strandedAir().length, 1, 'lost unless the carrier is placed there');
  assert.ok(g.place('carrier', 'S1').ok);
  assert.equal(g.strandedAir().length, 0);
  g.nextPhase();
  assert.equal(g.whereIs(f[0]), 'S1', 'landed on the new carrier');
});
test('a fighter waiting for a new carrier that is not placed there is lost when placement ends', () => {
  const g = newCarrierGame();
  const f = ids(g, 'A1', 'fighter');
  assert.ok(g.move('A1', f, 'S1').ok);
  toPhase(g, 'place');
  assert.equal(g.nextPhase().ok, false, 'the carrier still fits, so it must be placed');
  delete g.s.buy.carrier; // say it could not be placed after all
  const r = g.nextPhase();
  assert.equal(r.lost.length, 1);
  assert.equal(g.unit(f[0]), null);
});
test('no new carrier or no factory next to the zone: the fighter cannot end there', () => {
  let g = newCarrierGame({}, false);
  assert.equal(g.checkMove('A1', ids(g, 'A1', 'fighter'), 'S1').ok, false, 'no carrier bought');
  g = newCarrierGame({ S2: { units: { 'United Kingdom': { destroyer: 1 } } } });
  assert.equal(g.checkMove('A1', ids(g, 'A1', 'fighter'), 'S2').ok, false, 'S2 is not next to a German factory');
});

test('combat in the zone this turn does not stop a fighter waiting there for a new carrier (rules pp. 21, 26)', () => {
  const g = seaGame({ S1: { units: { 'United Kingdom': { battleship: 3 } } }, S2: { units: { Germany: { destroyer: 1 } } } });
  g.buy('carrier', 1);
  toPhase(g, 'combatMove');
  assert.ok(g.move('S2', ids(g, 'S2', 'destroyer', 'Germany'), 'S1').ok);
  g.nextPhase();
  assert.ok(g.startBattle('S1').ok); g.autoResolve(); g.closeBattle();
  toPhase(g, 'noncombatMove');
  assert.equal(g.checkMove('A1', ids(g, 'A1', 'fighter'), 'S1').ok, true, 'combat happened there, but a carrier can still be placed');
});

test('combat move: a fighter with no moves left after a sea attack can count on a carrier bought this turn (rulebook p. 26)', () => {
  const setup = {
    A1: { owner: 'Germany', units: { Germany: { infantry: 2, factory: 1 } } },
    A3: { owner: 'Germany', units: { Germany: { fighter: 1 } } },
    S1: { units: { 'United Kingdom': { destroyer: 1 } } },
    S2: { units: { Germany: { battleship: 1 } } },
  };
  const g = seaGame(setup, 2);
  const f = ids(g, 'A3', 'fighter');
  toPhase(g, 'combatMove');
  assert.equal(g.canLandFrom(g.unit(f[0]), 'S1', 0), false, 'no carrier bought');
  const g2 = seaGame(setup, 2);
  assert.ok(g2.buy('carrier', 1).ok !== false);
  toPhase(g2, 'combatMove');
  assert.ok(g2.canLandFrom(g2.unit(f[0]), 'S1', 0), 'the new carrier can be placed in S1');
  g2.s.autoCasualties = true;
  const r = g2.move('A3', f, 'S1');
  assert.ok(r.ok, r.error);
  assert.ok(g2.move('S2', ids(g2, 'S2', 'battleship'), 'S1').ok);
  g2.nextPhase();
  assert.ok(g2.startBattle('S1').ok); g2.autoResolve(); g2.closeBattle();
  assert.ok(g2.unit(f[0]), 'the battleship soaks the hit');
  toPhase(g2, 'place');
  assert.ok(g2.place('carrier', 'S1').ok);
  assert.ok(g2.nextPhase().ok);
  assert.equal(g2.whereIs(f[0]), 'S1', 'the fighter lands on the new carrier in the zone where it fought');
});

// ---- carrier space for every fighter that has to land at sea (rulebook p. 26)
// A3 is three spaces from S1 by way of A1; with S1 four away from the start nothing but a carrier can take them,
// so the tests set the movement left by hand
function tired(g, at, left) { for (const u of g.units(at)) if (u.t === 'fighter') u.ml = left; }
test('combat move: no more fighters may attack than the carriers bought could take in', () => {
  const setup = {
    A1: { owner: 'Germany', units: { Germany: { factory: 1, fighter: 3 } } },
    S1: { units: { 'United Kingdom': { destroyer: 1 } } },
  };
  const g = seaGame(setup);
  g.s.powers.Germany.money = 40;
  g.buy('carrier', 1);
  toPhase(g, 'combatMove');
  tired(g, 'A1', 1); // enough to reach S1, not to fly back
  const f = ids(g, 'A1', 'fighter');
  assert.match(g.checkMove('A1', f, 'S1').error, /carrier space/);
  assert.ok(g.move('A1', f.slice(0, 2), 'S1').ok, 'a new carrier holds two');
  assert.equal(g.checkMove('A1', f.slice(2), 'S1').ok, false, 'the third has nowhere to land');
  const g2 = seaGame(setup);
  g2.s.powers.Germany.money = 40;
  g2.buy('carrier', 2);
  toPhase(g2, 'combatMove');
  tired(g2, 'A1', 1);
  assert.ok(g2.checkMove('A1', f, 'S1').ok, 'two carriers have room for all three');
  g2.unit(f[0]).ml = 4;
  g2.s.buy.carrier = 1;
  assert.ok(g2.checkMove('A1', f, 'S1').ok, 'one that can fly home needs no space');
});
test('combat move: new carriers count only as far as the factory can build them', () => {
  const g = seaGame({
    A1: { owner: 'Germany', units: { Germany: { factory: 1, fighter: 4 } } },
    S1: { units: { 'United Kingdom': { destroyer: 1 } } },
  });
  g.s.powers.Germany.money = 60;
  g.buy('carrier', 2);
  g.factories = () => ({ A1: 1 }); // room for one unit
  toPhase(g, 'combatMove');
  tired(g, 'A1', 1);
  const f = ids(g, 'A1', 'fighter');
  assert.equal(g.checkMove('A1', f, 'S1').ok, false);
  assert.ok(g.checkMove('A1', f.slice(0, 2), 'S1').ok);
});
test('combat move: a carrier that could follow into the attacked zone counts, once, and must not sail off', () => {
  const g = seaGame({
    A1: { owner: 'Germany', units: { Germany: { fighter: 3 } } },
    S1: { units: { 'United Kingdom': { destroyer: 1 } } },
    S2: { units: { Germany: { carrier: 1, cruiser: 1 } } },
  });
  toPhase(g, 'combatMove');
  tired(g, 'A1', 1);
  const f = ids(g, 'A1', 'fighter');
  assert.equal(g.checkMove('A1', f, 'S1').ok, false, 'one carrier, three fighters');
  assert.ok(g.move('A1', f.slice(0, 2), 'S1').ok, 'the carrier in S2 can sail in once S1 is won');
  assert.equal(g.checkMove('A1', f.slice(2), 'S1').ok, false, 'its spaces are taken');
  assert.deepEqual(g.combatMoveProblems(), []);
  assert.ok(g.move('S2', ids(g, 'S2', 'carrier'), 'S3').ok);
  assert.ok(g.combatMoveProblems().some((m) => /could not land/.test(m)), 'the carrier left');
});
test('noncombat: a carrier takes two fighters, and only as many wait for a new one as it holds', () => {
  const g = seaGame({
    A1: { owner: 'Germany', units: { Germany: { factory: 1, fighter: 3 } } },
    S1: { units: { Germany: { carrier: 1 } } },
  });
  toPhase(g, 'noncombatMove');
  tired(g, 'A1', 1);
  for (const u of g.units('S1')) u.ml = 0;
  const f = ids(g, 'A1', 'fighter');
  assert.ok(g.move('A1', f.slice(0, 2), 'S1').ok);
  assert.equal(g.checkMove('A1', f.slice(2), 'S1').ok, false, 'full');
  // three fighters left over a sea zone after a battle, one carrier bought: one is lost now, not after placement
  const g2 = newCarrierGame({ A1: { owner: 'Germany', units: { Germany: { factory: 1 } } }, S1: { units: { Germany: { fighter: 3 } } } });
  assert.equal(g2.strandedAir().length, 1);
});

// ---- defending fighters on a carrier
function carrierSunk(over) {
  const g = seaGame(Object.assign({ S1: { units: { Germany: { battleship: 3 } } }, S2: { units: { 'United Kingdom': { carrier: 1, fighter: 2 } } } }, over), 5);
  g.nextPhase();
  assert.ok(g.move('S1', ids(g, 'S1', 'battleship'), 'S2').ok);
  g.nextPhase();
  assert.ok(g.startBattle('S2').ok);
  g._kill(g.units('S2').find((u) => u.t === 'carrier'));
  g._endBattle();
  return g;
}
test('defending fighters whose carrier sinks get one move to friendly land or a carrier with room', () => {
  // I is UK land next to S2; S3 has a UK carrier with room for one fighter
  const g = carrierSunk({ B2: { owner: 'Germany', units: {} }, I: { owner: 'United Kingdom', units: {} }, S3: { units: { 'United Kingdom': { carrier: 1, fighter: 1 } } } });
  const b = g.s.battle;
  assert.equal(b.airOut.length, 2);
  for (const a of b.airOut) assert.deepEqual(a.options.slice().sort(), ['I', 'S3']);
  const [f1, f2] = b.airOut.map((a) => a.uid);
  g.closeBattle({ [f1]: 'S3', [f2]: 'S3' }); // only one fits: the other takes the default
  assert.equal(g.whereIs(f1), 'S3');
  assert.equal(g.whereIs(f2), 'I');
});
test('defending fighters stay on a carrier that survives, and are lost with nowhere to land', () => {
  const g = carrierSunk({ B2: { owner: 'Germany', units: {} }, I: { owner: 'Germany', units: {} } });
  assert.equal(g.s.battle.airOut.length, 0);
  assert.equal(g.units('S2').filter((u) => u.t === 'fighter').length, 0, 'no friendly land or carrier within one move');
  const g2 = seaGame({ S1: { units: { Germany: { destroyer: 1 } } }, S2: { units: { 'United Kingdom': { carrier: 1, fighter: 2 } } } }, 5);
  g2.nextPhase();
  g2.move('S1', ids(g2, 'S1', 'destroyer', 'Germany'), 'S2');
  g2.nextPhase();
  g2.startBattle('S2');
  g2._kill(g2.units('S2').find((u) => u.t === 'destroyer'));
  g2._endBattle();
  assert.equal(g2.s.battle.airOut.length, 0);
  assert.equal(g2.units('S2').filter((u) => u.t === 'fighter').length, 2);
});

test('a new carrier must be placed where a fighter is waiting for it', () => {
  // a second sea zone, S4, next to Germany's factory in A1
  const m = JSON.parse(JSON.stringify(require('./fixture.js').map));
  m.territories.push({ id: 'S4', name: 'S4', type: 'sea', adj: ['A1'] });
  m.territories.find((t) => t.id === 'A1').adj.push('S4');
  const sc = scenario({ playable: scenario().playable.concat(['S4']), setup: Object.assign(scenario().setup, { S1: { units: { 'United Kingdom': { destroyer: 1 } } } }) });
  const g = E.Game.create(m, sc, { seed: 3 });
  g.buy('carrier', 1);
  toPhase(g, 'noncombatMove');
  assert.ok(g.move('A1', ids(g, 'A1', 'fighter'), 'S1').ok);
  toPhase(g, 'place');
  const r = g.place('carrier', 'S4');
  assert.equal(r.ok, false);
  assert.match(r.error, /waiting/);
  assert.ok(g.place('carrier', 'S1').ok);
});

test('default casualties take the infantry that artillery does not support first', () => {
  const R = require('../js/rulesets.js').get('1942');
  const units = [{ id: 1, t: 'infantry' }, { id: 2, t: 'infantry' }, { id: 3, t: 'infantry' }, { id: 4, t: 'artillery' }];
  // one artillery supports infantry 1 (the lowest id); hits fall on 2 and 3 first
  assert.deepEqual(E.autoPicks(R, units, { any: 2, notAir: 0, notSub: 0 }, 'A', {}).sort(), [2, 3]);
  assert.deepEqual(E.autoPicks(R, units, { any: 3, notAir: 0, notSub: 0 }, 'A', {}).sort(), [1, 2, 3]);
});

test('objectives on a sea zone: hold means keeping a unit there, capture means having units there and the enemy none', () => {
  const g = newGame({ objectives: [{ type: 'hold', territories: ['S1'] }, { type: 'destroy', side: 'opponent', territories: ['S1'] }] });
  // Germany has a transport and a destroyer in S1
  assert.ok(g.objectiveStatus()[0].met, 'held while Germany has units there');
  assert.equal(g.opponentStatus()[0].met, false, 'not cleared');
  g.nextPhase(); g.nextPhase(); g.nextPhase(); g.nextPhase(); // Germany ends its turn
  assert.notEqual(g.phase, 'gameOver', 'the player does not lose for holding a sea zone');
  g.s.terr.S1.u = [];
  assert.equal(g.objectiveStatus()[0].met, false);
  assert.ok(g.opponentStatus()[0].met);
  const c = newGame({ objectives: [{ type: 'capture', territories: ['S2'] }] });
  assert.equal(c.objectiveStatus()[0].met, false, 'no German units in S2');
  c.s.terr.S2.u.push({ id: 999, t: 'destroyer', o: 'Germany', ml: 2, h: 0 });
  assert.ok(c.objectiveStatus()[0].met);
  c.s.terr.S2.u.push({ id: 998, t: 'destroyer', o: 'United Kingdom', ml: 2, h: 0 });
  assert.equal(c.objectiveStatus()[0].met, false, 'contested');
});

// ---- shore bombardment (rulebook: amphibious assaults, step 2)
// Two German transports in S2 each carry a tank (setup cargo), with a battleship and a cruiser; S2 touches B2 and I.
function bombardGame(s2Extra, seed) {
  const g = newGame({ setup: Object.assign(scenario().setup, {
    S2: { units: Object.assign({ Germany: { transport: 2, tank: 2, battleship: 1, cruiser: 1 } }, s2Extra || {}) },
  }) }, seed == null ? 5 : seed);
  g.s.autoCasualties = true;
  toPhase(g, 'combatMove');
  return g;
}
const tanksAboard = (g) => g.units('S2').filter((u) => u.tr && u.t === 'tank').map((u) => u.id);

test('bombardment: each ship supports one assault, at most one per seaborne unit, battleships first', () => {
  const g = bombardGame();
  const [t1, t2] = tanksAboard(g);
  assert.ok(g.move('S2', [t1], 'B2').ok);
  assert.ok(g.move('S2', [t2], 'I').ok);
  g.nextPhase();
  const o = g.bombardOptions('B2');
  const bb = ids(g, 'S2', 'battleship')[0], ca = ids(g, 'S2', 'cruiser')[0];
  assert.deepEqual(o.ships, [bb, ca], 'battleship listed first');
  assert.equal(o.max, 1, 'one seaborne tank: one ship');
  assert.deepEqual(o.others, ['I'], 'the landing on I could use the same ships');
  assert.ok(g.startBattle('B2').ok);
  assert.deepEqual(g.s.battle.bombard, [bb]);
  g.autoResolve(); g.closeBattle();
  assert.ok(g.unit(bb).f, 'a ship that bombarded took part in combat');
  assert.deepEqual(g.bombardOptions('I').ships, [ca], 'the battleship cannot bombard a second territory');
  assert.ok(g.startBattle('I').ok);
  assert.deepEqual(g.s.battle.bombard, [ca]);
  g.autoResolve(); g.closeBattle();
  toPhase(g, 'noncombatMove');
  assert.ok(!g.canUnitMove(g.unit(bb), 'S2'), 'no noncombat move after bombarding');
});

test('bombardment: the attacker may pick which ships support an assault', () => {
  const g = bombardGame();
  const [t1, t2] = tanksAboard(g);
  g.move('S2', [t1], 'B2'); g.move('S2', [t2], 'I');
  g.nextPhase();
  const ca = ids(g, 'S2', 'cruiser')[0], bb = ids(g, 'S2', 'battleship')[0];
  assert.ok(g.startBattle('B2', { bombard: [ca] }).ok);
  assert.deepEqual(g.s.battle.bombard, [ca]);
  g.autoResolve(); g.closeBattle();
  assert.deepEqual(g.bombardOptions('I').ships, [bb], 'the battleship is kept for the other landing');
});

test('bombardment: no ships fire after a sea combat in the zone; ignoring lone submarines keeps it', () => {
  const sub = { 'Soviet Union': { submarine: 1 } };
  for (const ignore of [false, true]) {
    const g = bombardGame(sub, 9);
    // a destroyer sails in from S1, so a sea battle with the submarine is declared
    assert.ok(g.move('S1', ids(g, 'S1', 'destroyer'), 'S2').ok);
    g.move('S2', [tanksAboard(g)[0]], 'B2');
    g.nextPhase();
    assert.ok(g.s.battles.includes('S2'));
    assert.ok(g.canIgnore('S2'), 'only a submarine: the attacker may leave it alone');
    assert.ok(!g.readyBattles().includes('B2'), 'the landing waits for the decision');
    if (ignore) assert.ok(g.ignoreBattle('S2').ok);
    else { assert.ok(g.startBattle('S2').ok); g.autoResolve(); g.closeBattle(); }
    assert.ok(g.readyBattles().includes('B2'));
    const o = g.bombardOptions('B2');
    assert.equal(o.ships.length, ignore ? 2 : 0, ignore ? 'no combat there: bombardment' : 'combat there: no bombardment');
  }
});

test('enemy transports alone are sunk unless ignored to support a landing from that zone', () => {
  const g = bombardGame({ 'Soviet Union': { transport: 1 } });
  g.move('S1', ids(g, 'S1', 'destroyer'), 'S2');
  g.nextPhase();
  assert.ok(g.s.battles.includes('S2'));
  assert.ok(!g.canIgnore('S2'), 'no landing from S2: the transport is attacked');
  const g2 = bombardGame({ 'Soviet Union': { transport: 1 } });
  g2.move('S1', ids(g2, 'S1', 'destroyer'), 'S2');
  g2.move('S2', [tanksAboard(g2)[0]], 'B2');
  g2.nextPhase();
  assert.ok(g2.canIgnore('S2'), 'supporting an amphibious assault: may be ignored');
});

test('landing past an enemy submarine needs a warship in the zone; aircraft alone are not enough (rulebook p. 13)', () => {
  const mk = () => {
    const g = newGame({ setup: Object.assign(scenario().setup, {
      S2: { units: { Germany: { transport: 1, tank: 1 }, 'Soviet Union': { submarine: 1 } } },
    }) }, 5);
    toPhase(g, 'combatMove');
    assert.ok(g.move('S2', tanksAboard(g), 'B2').ok);
    return g;
  };
  let g = mk();
  assert.ok(g.combatMoveProblems().some((m) => /past an enemy submarine/.test(m)), 'transport alone');
  assert.equal(g.nextPhase().ok, false);
  g = mk();
  assert.ok(g.move('A1', ids(g, 'A1', 'fighter'), 'S2').ok);
  assert.ok(g.combatMoveProblems().some((m) => /past an enemy submarine/.test(m)), 'a fighter is not a warship');
  g = mk();
  assert.ok(g.move('S1', ids(g, 'S1', 'destroyer'), 'S2').ok);
  assert.deepEqual(g.combatMoveProblems(), [], 'a destroyer escorts the landing');
  assert.ok(g.nextPhase().ok);
});

test('no sea battle where neither side can hit the other (transports against transports)', () => {
  const g = seaGame({ S2: { units: { 'Soviet Union': { transport: 1 } } }, I: { owner: 'United Kingdom', units: {} } });
  toPhase(g, 'combatMove');
  assert.ok(g.move('A1', ids(g, 'A1', 'infantry'), 'S1').ok);
  const r = g.move('S1', ids(g, 'S1', 'transport'), 'S2');
  assert.ok(r.ok, r.error);
  assert.ok(g.move('S2', g.units('S2').filter((u) => u.tr).map((u) => u.id), 'I').ok);
  g.nextPhase();
  assert.ok(!g.s.battles.includes('S2'));
  assert.equal(g.s.terr.I.o, 'Germany', 'the empty island is taken');
});

// ---- attacking enemy submarines and transports that share your sea zone (rulebook p. 11)
test('ships may attack enemy transports sharing their zone without moving, and must then stay', () => {
  const g = seaGame({ S1: { units: { Germany: { destroyer: 1 }, 'Soviet Union': { transport: 2 } } } });
  toPhase(g, 'combatMove');
  const dd = ids(g, 'S1', 'destroyer', 'Germany');
  assert.deepEqual(g.inPlaceZones().map((z) => z.id), ['S1']);
  assert.ok(g.attackInPlace('S1').ok);
  assert.ok(!g.canUnitMove(g.unit(dd[0]), 'S1'), 'the destroyer ends its movement there');
  assert.ok(g.attackInPlace('S1', false).ok, 'called off');
  assert.ok(g.canUnitMove(g.unit(dd[0]), 'S1'), 'free to move again');
  assert.ok(g.attackInPlace('S1').ok);
  g.nextPhase();
  assert.ok(g.s.battles.includes('S1'));
  assert.ok(!g.canIgnore('S1'), 'no landing from S1: the transports are attacked');
  assert.ok(g.startBattle('S1').ok);
  assert.ok(g.s.battle.over, 'defenceless transports are destroyed outright');
  g.closeBattle();
  assert.equal(g.units('S1').filter((u) => u.t === 'transport').length, 0);
  toPhase(g, 'noncombatMove');
  assert.ok(!g.canUnitMove(g.unit(dd[0]), 'S1'), 'it fought: no noncombat move');
});

test('ships may attack an enemy submarine sharing their zone; without a declaration there is no battle', () => {
  const g = seaGame({ S1: { units: { Germany: { destroyer: 1 }, 'Soviet Union': { submarine: 1 } } } });
  toPhase(g, 'combatMove');
  assert.ok(g.nextPhase().ok);
  assert.ok(!g.s.battles.includes('S1'), 'subs do not force a battle');
  const g2 = seaGame({ S1: { units: { Germany: { destroyer: 1 }, 'Soviet Union': { submarine: 1 } } } });
  toPhase(g2, 'combatMove');
  assert.ok(g2.attackInPlace('S1').ok);
  g2.nextPhase();
  assert.ok(g2.s.battles.includes('S1'));
});

test('no attack in place where enemy warships force a battle, where ships moved in, or for ships that already moved', () => {
  let g = seaGame({ S1: { units: { Germany: { destroyer: 1 }, 'Soviet Union': { destroyer: 1 } } } });
  toPhase(g, 'combatMove');
  assert.equal(g.attackInPlace('S1').ok, false, 'the battle happens anyway');
  g = seaGame({ S1: { units: { Germany: { destroyer: 1 }, 'Soviet Union': { transport: 1 } } }, S2: { units: { Germany: { cruiser: 1 } } } });
  toPhase(g, 'combatMove');
  assert.ok(g.move('S2', ids(g, 'S2', 'cruiser'), 'S1').ok);
  assert.deepEqual(g.inPlaceZones(), [], 'a battle is already declared there');
  g = seaGame({ S1: { units: { Germany: { cruiser: 1 } } }, S2: { units: { 'Soviet Union': { transport: 1 } } } });
  toPhase(g, 'combatMove');
  assert.ok(g.move('S1', ids(g, 'S1', 'cruiser'), 'S2').ok);
  assert.ok(g.inPlaceZones().every((z) => z.id !== 'S1'));
});

// ---- transports
test('transports cannot attack without a unit that has an attack value', () => {
  const g = seaGame({ S2: { units: { 'Soviet Union': { destroyer: 1 } } } });
  toPhase(g, 'combatMove');
  const tr = ids(g, 'S1', 'transport');
  assert.match(g.checkMove('S1', tr, 'S2').error, /on their own/);
  assert.ok(g.checkMove('S1', tr.concat(ids(g, 'S1', 'destroyer')), 'S2').ok, 'with a destroyer alongside');
  // a transport left there without an escort is caught when combat movement ends
  g.s.terr.S2.u.push(Object.assign(g._mkUnit(g.s.nextId++, 'transport', 'Germany'), { cm: true }));
  assert.ok(g.combatMoveProblems().some((m) => /without a warship/.test(m)));
  assert.equal(g.nextPhase().ok, false);
  assert.ok(g.nextPhase({ force: true }).ok, 'the computer can still go on');
});

test('units loaded during combat moves must land in them', () => {
  const g = seaGame({});
  toPhase(g, 'combatMove');
  assert.ok(g.move('A1', ids(g, 'A1', 'infantry'), 'S1').ok);
  const r = g.nextPhase();
  assert.equal(r.ok, false);
  assert.match(r.error, /must land/);
  assert.ok(g.move('S1', g.units('S1').filter((u) => u.tr).map((u) => u.id), 'B1').ok);
  assert.ok(g.nextPhase().ok);
});

test('a land unit that moved this turn cannot load; loading ends its move', () => {
  const g = seaGame({});
  toPhase(g, 'noncombatMove');
  const tank = ids(g, 'A2', 'tank');
  assert.ok(g.move('A2', tank, 'A1').ok);
  assert.match(g.checkMove('A1', tank, 'S1').error, /already moved/);
  assert.ok(g.checkMove('A1', ids(g, 'A1', 'infantry'), 'S1').ok);
});

test('a transport offloads in one territory a turn, but may add units to it', () => {
  const g = seaGame({ S1: { units: { Germany: { transport: 1, infantry: 2 } } }, B1: { owner: 'Germany', units: {} } });
  toPhase(g, 'noncombatMove');
  const cargo = g.units('S1').filter((u) => u.tr).map((u) => u.id);
  assert.ok(g.move('S1', [cargo[0]], 'A1').ok);
  assert.match(g.checkMove('S1', [cargo[1]], 'B1').error || '', /already unloaded into A1/);
  assert.ok(g.move('S1', [cargo[1]], 'A1').ok, 'the same territory again is fine');
  assert.ok(!g.canUnitMove(g.unit(ids(g, 'S1', 'transport')[0]), 'S1'), 'it cannot move after offloading');
});

test('a retreating transport keeps the units that were waiting to land', () => {
  const { g, cargo } = landingGame({ destroyer: 2 }, 'United Kingdom', { battleship: 1 });
  let retreated = false;
  fightTo(g, 'S2', (gg) => { retreated = true; return { retreat: gg.retreatOptions()[0] }; });
  assert.ok(retreated);
  const tr = g.units('S1').find((u) => u.t === 'transport');
  assert.ok(tr, 'the transport retreated to S1');
  for (const id of cargo) { assert.equal(g.whereIs(id), 'S1'); assert.equal(g.unit(id).tr, tr.id); }
  assert.ok(!g.s.battles.includes('I'), 'the landing is called off');
  assert.equal(g.s.terr.I.o, 'United Kingdom');
});

test('land units may ride a friendly power\'s transport: loaded in noncombat, ashore on a later turn of their own', () => {
  const g = newGame({
    powers: {
      Germany: { team: 'Axis', controller: 'ai', money: 0 },
      'Soviet Union': { team: 'Allies', controller: 'human', money: 0 },
      'United Kingdom': { team: 'Allies', controller: 'human', money: 0 },
    },
    setup: Object.assign(scenario().setup, { S2: { units: { 'United Kingdom': { transport: 1 } } } }),
  });
  const soviet = () => { g.s.turn = 1; g._startTurn(); };
  soviet();
  toPhase(g, 'combatMove');
  const inf = ids(g, 'B2', 'infantry');
  assert.match(g.checkMove('B2', inf, 'S2').error, /No transport/, 'not for an attack');
  toPhase(g, 'noncombatMove');
  assert.ok(g.move('B2', inf, 'S2').ok);
  assert.ok(inf.every((id) => g.unit(id).tr), 'aboard the British transport');
  assert.ok(!g.canUnitMove(g.unit(inf[0]), 'S2'), 'not ashore again this turn');
  g.s.turn = 2; g._startTurn(); toPhase(g, 'noncombatMove');
  assert.ok(g.move('S2', ids(g, 'S2', 'transport'), 'S3').ok, 'the British carry them');
  assert.ok(inf.every((id) => g.whereIs(id) === 'S3'));
  assert.ok(g.move('S3', ids(g, 'S3', 'transport'), 'S2').ok, 'and bring them back');
  soviet();
  toPhase(g, 'noncombatMove');
  assert.ok(g.canUnitMove(g.unit(inf[0]), 'S2'));
  assert.ok(g.move('S2', inf, 'B2').ok, 'the Soviets land them on their next turn');
});

test('unloading picks as few transports as possible, leaving the cheapest units aboard', () => {
  const g = newGame();
  toPhase(g, 'combatMove');
  const put = (t, tr, extra) => { const u = Object.assign(g._mkUnit(g.s.nextId++, t, 'Germany'), tr ? { tr } : {}, extra || {}); g.s.terr.S2.u.push(u); return u; };
  const A = put('transport'), B = put('transport'), C = put('transport');
  const a = [put('infantry', A.id), put('tank', A.id)];
  const b = [put('infantry', B.id), put('infantry', B.id)];
  const c = [put('infantry', C.id), put('artillery', C.id)];
  const got = g.pickUnload('S2', { infantry: 3 }, 'B2').sort();
  assert.deepEqual(got, [b[0].id, b[1].id, c[0].id].sort());
  assert.deepEqual(g.pickUnload('S2', { infantry: 1 }, 'B2'), [b[0].id], 'one transport, the cheaper unit left aboard');
  // units loaded this combat move must all land together
  for (const u of a) { u.loaded = true; u.cm = true; }
  assert.deepEqual(g.pickUnload('S2', { tank: 1 }, 'B2').sort(), a.map((u) => u.id).sort());
  assert.equal(g.pickUnload('S2', { tank: 2 }, 'B2'), null);
});

test('loading: a choice of transports only when the units could be spread more than one way', () => {
  const g = seaGame({ S1: { units: { Germany: { transport: 1 } } } });
  toPhase(g, 'combatMove');
  const inf = ids(g, 'A1', 'infantry');
  assert.equal(g.loadChoice('A1', inf, 'S1').choice, false, 'one transport');
  g.s.terr.S1.u.push(g._mkUnit(g.s.nextId++, 'transport', 'Germany'));
  assert.equal(g.loadChoice('A1', inf, 'S1').choice, true, 'both on one, or one each');
  assert.equal(g.loadChoice('A1', inf.slice(0, 1), 'S1').choice, false, 'two empty transports: the same either way');
  // a chosen spread is honoured
  const trs = ids(g, 'S1', 'transport');
  const r = g.move('A1', inf, 'S1', { assign: { [inf[0]]: trs[0], [inf[1]]: trs[1] } });
  assert.ok(r.ok, r.error);
  assert.equal(g.unit(inf[0]).tr, trs[0]);
  assert.equal(g.unit(inf[1]).tr, trs[1]);
});

// ---- moving into enemy units ends a move (rulebook: tanks, blitz)
test('a tank that attacks an occupied territory stops there; one that takes an empty territory may go on', () => {
  const g = newGame({ setup: Object.assign(scenario().setup, { B1: { owner: 'Soviet Union', units: { 'Soviet Union': { infantry: 1 } } } }) });
  toPhase(g, 'combatMove');
  const t = ids(g, 'A2', 'tank')[0];
  assert.ok(g.move('A2', [t], 'B1').ok);
  assert.equal(g.unit(t).ml, 0);
  assert.ok(!g.canUnitMove(g.unit(t), 'B1'));
  const g2 = newGame();
  toPhase(g2, 'combatMove');
  const t2 = ids(g2, 'A1', 'tank')[0];
  assert.ok(g2.move('A1', [t2], 'B1').ok);
  assert.equal(g2.unit(t2).ml, 1);
  assert.ok(g2.checkMove('B1', [t2], 'B2').ok, 'the second half of a blitz');
});

test('tanks cannot blitz through a territory holding only an enemy factory', () => {
  const g = newGame({ setup: Object.assign(scenario().setup, { B1: { owner: 'Soviet Union', units: { 'Soviet Union': { factory: 1 } } } }) });
  toPhase(g, 'combatMove');
  assert.equal(g.checkMove('A1', ids(g, 'A1', 'tank'), 'B2').ok, false);
  const t = ids(g, 'A1', 'tank')[0];
  assert.ok(g.move('A1', [t], 'B1').ok, 'it can take the factory\'s territory');
  assert.equal(g.unit(t).ml, 0, 'and stops there');
});

test('ships stop when they enter enemy warships, not when they pass submarines', () => {
  const g = seaGame({ S2: { units: { 'Soviet Union': { destroyer: 1 } } } });
  toPhase(g, 'combatMove');
  const d = ids(g, 'S1', 'destroyer')[0];
  assert.ok(g.move('S1', [d], 'S2').ok);
  assert.equal(g.unit(d).ml, 0);
  const g2 = seaGame({ S2: { units: { 'Soviet Union': { submarine: 1 } } } });
  toPhase(g2, 'combatMove');
  const d2 = ids(g2, 'S1', 'destroyer')[0];
  assert.ok(g2.move('S1', [d2], 'S2').ok);
  assert.equal(g2.unit(d2).ml, 1, 'submarines do not stop ships');
});

test('setup cargo fills transports biggest units first, whatever order it is listed in', () => {
  const units = { 'Germany': { transport: 3, infantry: 3, artillery: 1, tank: 2 } };
  const g = seaGame({ S1: { units } });
  const land = g.units('S1').filter((u) => g.def(u).domain === 'land');
  assert.equal(land.length, 6, 'nothing is left out');
  assert.ok(land.every((u) => u.tr));
  const sc = scenario({ setup: Object.assign(scenario().setup, { S1: { units } }) });
  assert.ok(!E.Game.validate(map, sc).some((i) => /do(es)? not fit/.test(i.msg)));
  sc.setup.S1.units.Germany.infantry = 4;
  assert.ok(E.Game.validate(map, sc).some((i) => i.level === 'warn' && /1 Germany land unit does not fit/.test(i.msg)));
});

// ---- the computer's invasion fleet sails together, and a ship in a strait stops it (js/ai.js _sailInvasion)
function invasionGame(blocker) {
  const fs = require('node:fs');
  const path = require('node:path');
  const m = JSON.parse(fs.readFileSync(path.join(__dirname, '../maps/world_war_ii_v5_1942_second_edition.json'), 'utf8'));
  const z = (n) => `${n}_sea_zone`;
  const setup = {
    egypt: { owner: 'United Kingdom', units: { 'United Kingdom': { infantry: 3 } } },
    [z(12)]: { units: { Germany: { battleship: 1, cruiser: 1, transport: 2, infantry: 4 } } },
  };
  if (blocker) setup[z(13)] = { units: { 'United Kingdom': { destroyer: 1 } } };
  return E.Game.create(m, {
    id: 't', title: 'T', map: m.id, ruleset: '1942', maxTurns: 3, winCheck: 'roundEnd', income: false, purchase: false,
    playable: ['egypt', 'libya', z(9), z(12), z(13), z(14), z(15), z(17)],
    powers: { 'United Kingdom': { team: 'Allies', controller: 'human', money: 0 }, Germany: { team: 'Axis', controller: 'ai', money: 0 } },
    turnOrder: ['United Kingdom', 'Germany'], setup,
    objectives: [{ type: 'hold', territories: ['egypt'] }, { type: 'capture', side: 'opponent', territories: ['egypt'] }],
  }, { seed: 4 });
}
function playAiTurn(g) {
  g.s.autoCasualties = true;
  let n = 0;
  while (g.isHuman(g.current()) && n++ < 10) g.nextPhase();
  const ai = new AI(g);
  while (g.phase !== 'gameOver' && !g.isHuman(g.current()) && n++ < 500) {
    if (!ai.step()) { if (g.s.battle && !g.s.battle.over) g.autoResolve(); else break; }
  }
}
const fleetAt = (g) => Object.keys(g.s.terr).filter((id) => g.B.isSea(id) && g.units(id).some((u) => u.o === 'Germany'));
test('AI: an invasion fleet more than a turn away sails towards its objective with its escort', () => {
  const g = invasionGame(false);
  playAiTurn(g);
  assert.deepEqual(fleetAt(g), ['14_sea_zone']);
});
test('AI: a destroyer in the strait holds the whole fleet there for the turn', () => {
  const g = invasionGame(true);
  playAiTurn(g);
  assert.deepEqual(fleetAt(g), ['13_sea_zone']);
});
