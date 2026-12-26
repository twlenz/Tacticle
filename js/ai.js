/*
 * Tacticle computer opponent.
 *
 * Greedy and objective-aware:
 *   purchase  - infantry first when threatened, otherwise a mix with artillery/tanks
 *   combat    - pick the attack with the best simulated IPC swing (damage dealt minus own
 *               losses) plus territory value; when the player is about to win, retaking or
 *               holding objectives comes first, even at long odds
 *   battles   - retreat when the odds turn bad; casualties cheapest-first
 *   noncombat - fighters land where they defend best; land units reinforce the
 *               most threatened valuable territories, else move toward the front
 *   place     - at the most threatened factory
 * Amphibious: its capture objectives get every transport, every unit they can carry, direct attackers and
 * bombarding warships (on its last chance, at any odds); other landings when the odds are good.
 *
 * Usage: const ai = new TacticleAI(game); while ((a = ai.step())) render(a);
 * step() returns null when it is not an AI decision (human turn or human casualty choice).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./engine.js'), require('./value.js'));
  else root.TacticleAI = factory(root.TacticleEngine, root.TacticleValue);
})(typeof self !== 'undefined' ? self : this, function (E, V) {
  'use strict';

  class AI {
    constructor(game, opts) {
      this.g = game;
      // strategy settings (tools/ai_bench.js measures them): DEFAULTS, then the moving side's ROLE, then opts
      this._given = opts || {};
      this._byRole = {};
      this.queue = [];
      this.planned = null; // phase key the queue was built for
    }

    /** The settings for the side now moving (see AI.ROLES), plus this turn's policy when lookahead chose one. */
    get opts() {
      const role = this._given.roles === false ? 'none' : this._role();
      const tp = this._turnPolicy && this._turnPolicy.key === this._turnKey() ? this._turnPolicy : null;
      const ck = role + (tp ? '|' + tp.k : '');
      return this._byRole[ck] || (this._byRole[ck] = Object.assign({}, AI.DEFAULTS, AI.ROLES[role] || {}, this._given, tp ? AI.POLICIES[tp.k] : {}));
    }
    _turnKey() { return this.g.s.round + '|' + this.g.s.turn; }
    /**
     * Lookahead (setting `lookahead: {samples}`): at the start of its turn, play the whole turn on copies of
     * the game once per candidate policy (AI.POLICIES), with fresh dice so the real rolls stay unknown, score
     * each resulting position with the win-probability model (js/value.js), and play the real turn with the
     * policy whose positions scored best for the moving side.
     */
    _pickPolicy() {
      const g = this.g;
      const la = this._given.lookahead || {};
      const p = g.current();
      const forPlayer = g.team(p) === g.humanTeam();
      const samples = la.samples || 2;
      const scores = [];
      for (let k = 0; k < AI.POLICIES.length; k++) {
        let sum = 0;
        for (let s = 0; s < samples; s++) {
          const st = JSON.parse(JSON.stringify(g.s));
          st.uiHold = false;
          st.autoCasualties = true;
          st.rng = (hash(this._turnKey() + ':' + s) ^ Math.imul(g.s.rng | 0, 0x9e3779b1)) >>> 0;
          const g2 = new E.Game(g.map, g.sc, st);
          if (Object.prototype.hasOwnProperty.call(g, 'humanTeam')) g2.humanTeam = g.humanTeam;
          if (Object.prototype.hasOwnProperty.call(g, 'isHuman')) g2.isHuman = g.isHuman;
          // the policy plays the turn; any power's moves are made by the same AI (the turn is the mover's)
          for (const q of Object.keys(st.powers)) st.powers[q].ai = true;
          const given = Object.assign({}, this._given, AI.POLICIES[k]);
          delete given.lookahead;
          const a2 = new AI(g2, given);
          let n = 0;
          while (g2.phase !== 'gameOver' && g2.current() === p && n++ < 4000) if (!a2.step()) break;
          const pw = V.predict(g2);
          sum += forPlayer ? pw : 1 - pw;
        }
        scores.push(sum / samples);
      }
      let best = 0;
      for (let k = 1; k < scores.length; k++) if (scores[k] > scores[best] + 1e-9) best = k;
      this._turnPolicy = { key: this._turnKey(), k: best, scores };
    }
    /**
     * 'defend' for the side keeping the other from its objectives, else 'attack'. In capture and clear
     * puzzles the computer defends; in puzzles where the player only has to hold, the player defends.
     */
    _role() {
      const g = this.g;
      const objs = (g.sc.objectives || []).filter((o) => o.side !== 'opponent');
      const holdOnly = objs.length > 0 && objs.every((o) => o.type === 'hold');
      const forPlayer = g.team(g.current()) === g.humanTeam();
      return forPlayer === holdOnly ? 'defend' : 'attack';
    }
    /**
     * Value moves (setting `valueMoves`): land units move one at a time to wherever the win-probability model
     * (js/value.js) rates the position best for the moving side, until no single move improves it. Each
     * candidate is tried by moving the unit in place, scoring, and moving it back.
     */
    _valueMoves(doMove, D, pinned) {
      const g = this.g;
      const p = g.current();
      const forPlayer = g.team(p) === g.humanTeam();
      const val = () => { const v = V.predict(g); return forPlayer ? v : 1 - v; };
      const friendly = [...g.B.playable].filter((id) => g.B.isLand(id) && g.friendlyOwner(id, p) && !g.s.terr[id].conq);
      let cur = val();
      for (let iter = 0; iter < 40; iter++) {
        let best = null;
        const tried = new Set();
        for (const from of friendly) {
          for (const u of g.units(from)) {
            if (u.o !== p || g.def(u).domain !== 'land' || !g.canUnitMove(u, from) || (pinned && pinned.has(u.id))) continue;
            const sig = from + '|' + u.t + '|' + (u.h || 0);
            if (tried.has(sig)) continue; // one unit of each kind per territory is enough to try
            tried.add(sig);
            for (const to of friendly) {
              const d = D.land[from][to];
              if (to === from || d === undefined || d > u.ml) continue;
              const list = g.s.terr[from].u, i = list.indexOf(u);
              list.splice(i, 1); g.s.terr[to].u.push(u);
              const v = val();
              g.s.terr[to].u.pop(); list.splice(i, 0, u);
              if (v > cur + 0.002 && (!best || v > best.v)) best = { v, from, to, u };
            }
          }
        }
        if (!best) break;
        if (!g.checkMove(best.from, [best.u.id], best.to).ok || !doMove(best.from, [best.u.id], best.to)) break;
        cur = val();
      }
    }
    /** Execute one AI action. Returns a description, or null if nothing for the AI to do. */
    step() {
      const g = this.g;
      if (g.phase === 'gameOver') return null;
      // battles: the AI may need to act inside a battle even on the human's turn (never as attacker then)
      const b = g.s.battle;
      if (b && !b.over) return this._battleStep();
      if (b && b.over) { g.closeBattle(); return { type: 'battleEnd', id: b.id, result: b.result }; }
      const p = g.current();
      if (!g.s.powers[p].ai) return null;
      const key = `${g.s.round}|${g.s.turn}|${g.phase}`;
      if (this.planned !== key) {
        if (this._given.lookahead && V && V.model && g.phase === 'purchase' && (!this._turnPolicy || this._turnPolicy.key !== this._turnKey())) this._pickPolicy();
        this.queue = this._plan();
        this.planned = key;
      }
      while (this.queue.length) {
        const a = this.queue.shift();
        const r = this._do(a);
        if (r) return r;
      }
      // phase done
      if (g.phase === 'combat' && g.s.battles.length) {
        const ready = g.readyBattles();
        if (ready.length) { g.startBattle(ready[0]); this._markPress(); return { type: 'battleStart', id: ready[0] }; }
        g.log(`Battles that could not be fought were skipped: ${g.s.battles.join(', ')}`);
        g.s.battles = [];
      }
      if (g.phase === 'purchase') g.commitPurchase();
      if (g.phase === 'place') {
        // anything that still fits must be placed (the rest is refunded)
        let guard = 0, t;
        while ((t = g.placeableLeft()[0]) && guard++ < 200) {
          const at = g.placeTargets(t)[0];
          if (!g.place(t, at).ok) break;
        }
      }
      const ph = g.phase;
      let res = g.nextPhase();
      if (!res.ok && ph === 'combatMove') {
        // a plan that went wrong part way (a landing that could not be made, say) must not stall the turn
        g.log(`${p}: ${res.error}`);
        res = g.nextPhase({ force: true });
      }
      return { type: 'phase', from: ph, to: g.phase, lost: res.lost };
    }

    /** Run AI actions until a human decision is needed or it is a human turn. */
    runUntilHuman(limit) {
      let n = 0;
      const out = [];
      let a;
      while ((a = this.step()) && n++ < (limit || 5000)) out.push(a);
      return out;
    }

    // ------------------------------------------------------------------
    _do(a) {
      const g = this.g;
      if (a.type === 'move') {
        // re-validate: units may have changed
        const here = g.units(a.from).filter((u) => a.uids.includes(u.id) && g.canUnitMove(u, a.from)).map((u) => u.id);
        if (!here.length) return null;
        const r = g.move(a.from, here, a.to);
        if (!r.ok) return null;
        return { type: 'move', from: a.from, to: a.to, uids: here, kind: r.kind, path: r.path };
      }
      if (a.type === 'buy') {
        for (const k of Object.keys(a.units)) g.buy(k, a.units[k]);
        return { type: 'buy', units: Object.assign({}, g.s.buy) };
      }
      if (a.type === 'place') {
        const r = g.place(a.unit, a.at);
        if (!r.ok) return null;
        return { type: 'place', unit: a.unit, at: a.at };
      }
      if (a.type === 'battle') {
        if (!g.s.battles.includes(a.id) || !g.readyBattles().includes(a.id)) return null;
        g.startBattle(a.id);
        this._markPress();
        return { type: 'battleStart', id: a.id };
      }
      return null;
    }

    _battleStep() {
      const g = this.g;
      const b = g.s.battle;
      const attackerAI = g.s.powers[b.att].ai;
      if (b.need === 'roll') {
        if (!attackerAI) return null; // the human rolls their own attacks
        this.subDecisions();
        if (g.s.battle !== b || b.over) return { type: 'battleRoll', id: b.id };
        g.battleRoll();
        return { type: 'battleRoll', id: b.id };
      }
      if (b.need === 'casualties') {
        let did = false;
        for (const side of ['A', 'D']) {
          if (!b.pend[side] || b.picks[side]) continue;
          const ch = g.casualtyChoice(side);
          const owner = side === 'A' ? b.att : (ch.units[0] && ch.units[0].o);
          if (owner && !g.s.powers[owner].ai) continue;
          g.battleAssign(side, ch.auto);
          did = true;
        }
        return did ? { type: 'casualties', id: b.id } : null;
      }
      if (b.need === 'decision') {
        if (!attackerAI) return null;
        const to = this.battleDecision();
        if (to) {
          g.battleRetreat(to);
          return { type: 'retreat', id: b.id };
        }
        g.battleContinue();
        return { type: 'battleRoll', id: b.id };
      }
      return null;
    }
    /**
     * Before a round's dice: the computer's defending submarines dive when the defence is likely lost anyway
     * (only possible when the attacker has no destroyer). Records the choice either way.
     */
    subDecisions() {
      const g = this.g;
      const b = g.s.battle;
      if (!b || !g.subChoicePending('D')) return;
      const owner = (g._side('D').find((u) => g.def(u).sub) || {}).o;
      if (!owner || !g.s.powers[owner].ai) return;
      const odds = E.simulate(count(g.survivors('A')), count(g.survivors('D')), { sea: b.sea, ruleset: g.R.id, trials: 40, seed: g.s.rng ^ 0x51b });
      const keep = this.opts.subDive && g.team(owner) !== g.humanTeam() && (g.sc.objectives || []).some((o) => o.side !== 'opponent' && o.type === 'destroy' && (o.territories || []).includes(b.id));
      if (odds.win >= (keep ? 0.75 * (1 - this.opts.subDive) : 0.75)) g.battleSubmerge('D');
      else g.battleKeepSubs('D');
    }
    /** At the end of a round: where the attacking computer retreats to, or null to press the attack. */
    battleDecision() {
      const g = this.g;
      const b = g.s.battle;
      if (!b || b.need !== 'decision' || b.ending) return null;
      const opts = g.retreatOptions();
      if (!opts.length || !this._shouldRetreat()) return null;
      return opts.includes(b.id) ? b.id : opts[0];
    }

    /**
     * A land attack the computer will not give up: its last chance at an objective, one the game turns on
     * (it only breaks off below 3 % odds then), or a landing whose troops cannot retreat. Its casualties
     * then keep a land unit, the strongest, to take the territory while aircraft or ships can take the
     * hits instead (the engine's keepLand option).
     */
    _markPress() {
      const g = this.g;
      const b = g.s.battle;
      if (!b || b.over || b.sea || !g.s.powers[b.att] || !g.s.powers[b.att].ai) return;
      const A = g._side('A');
      const land = A.filter((u) => g.def(u).domain === 'land');
      if (!land.length || land.length === A.length) return; // no aircraft or ships to lose instead
      let press = land.every((u) => u.amph);
      if (!press) {
        const sit = this._situation();
        press = (this._lastChance() && this._objectiveFocus(sit) && this._attackTargets(sit).includes(b.id)) || this._objBonus(b.id, sit) >= 60;
      }
      if (press) b.keepLand = true;
    }

    _shouldRetreat() {
      const g = this.g;
      const b = g.s.battle;
      // the units that live through this round's casualties (with hold they are still on the board)
      const A = g.survivors('A'), D = g.survivors('D');
      const odds = E.simulate(count(A), count(D), { sea: b.sea, ruleset: g.R.id, trials: 40, seed: g.s.rng ^ 0x5bd1 });
      const sit = this._situation();
      const bonus = this._objBonus(b.id, sit);
      // its last chance at an objective: never give up that battle, or a sea battle a landing waits on
      if (this._lastChance() && this._objectiveFocus(sit)) {
        if (this._attackTargets(sit).includes(b.id)) return false;
        if (b.sea && Object.keys(g.s.terr).some((id) => g.units(id).some((u) => u.o === b.att && u.seaWait === b.id))) return false;
      }
      if (bonus >= 60) return odds.win < 0.03; // the game depends on it: fight on
      return odds.win < (bonus ? 0.15 : 0.3);
    }

    // ------------------------------------------------------------------
    _objectiveIds() {
      const s = new Set();
      for (const o of this.g.sc.objectives || []) for (const id of o.territories || []) s.add(id);
      return s;
    }
    /** Plain worth of a territory: income, capitals, factories (objectives are scored separately). */
    _value(id) {
      const g = this.g;
      if (g.B.isSea(id)) return 0;
      const w = this._incomeWeight();
      let v = (g.B.ipc(id) + 1) * w + (1 - w) * 0.6;
      for (const p of Object.keys(g.s.powers)) if (g.s.powers[p].capital === id) v += 6 * w;
      // a factory is only worth guarding while the player has turns left to use it (at least two)
      if (g.units(id).some((u) => u.t === 'factory') && (g.team(g.current()) === g.humanTeam() || this._laterHumanTurns() >= 2)) v += 3 * w;
      return v;
    }
    /**
     * How much income still matters (incomeAware): nothing when nobody can buy, when there is no factory,
     * or when no turn is left to spend it; it fades over the last rounds. 1 without incomeAware.
     */
    _incomeWeight() {
      if (!this.opts.incomeAware) return 1;
      const g = this.g;
      if (g.sc.purchase === false || g.sc.income === false) return 0;
      if (this._facCache === undefined || this._facCache.round !== g.s.round) {
        this._facCache = { round: g.s.round, any: Object.keys(g.s.terr).some((id) => g.units(id).some((u) => u.t === 'factory')) };
      }
      if (!this._facCache.any) return 0;
      const left = g.s.maxTurns - g.s.round; // rounds after this one: income now is spent next turn
      return left <= 0 ? 0 : Math.min(1, left / 3);
    }
    /** Turns of the player's side still to come after the current one (when objectives can still change). */
    _laterHumanTurns() {
      const g = this.g;
      const ht = g.humanTeam();
      const order = g.s.order;
      let n = 0;
      for (let i = g.s.turn + 1; i < order.length; i++) if (g.team(order[i]) === ht) n++;
      const perRound = order.filter((q) => g.team(q) === ht).length;
      return n + perRound * Math.max(0, g.s.maxTurns - g.s.round);
    }
    /**
     * How much trading units still matters to the moving side (tuvEndgame): once no later turn can use
     * them, only the objectives count. 1 without tuvEndgame.
     */
    _tuvWeight() {
      if (!this.opts.tuvEndgame) return 1;
      const g = this.g;
      const forPlayer = g.team(g.current()) === g.humanTeam();
      if (forPlayer) return g.s.round >= g.s.maxTurns ? 0.15 : 1;
      return this._laterHumanTurns() === 0 ? 0.15 : 1;
    }
    /**
     * Where the race for the objectives stands, from the moving power's point of view.
     * state: 'winning' = the player meets enough objectives to win at the next check,
     *        'close' = one short, 'calm' otherwise.
     */
    _situation() {
      const g = this.g;
      const p = g.current();
      const ht = g.humanTeam();
      const targets = g.objectiveTargets();
      const need = g.objectivesNeeded();
      const met = targets.filter((t) => t.type !== 'hold' && t.met).length;
      const state = need > 0 && met >= need ? 'winning' : need > 0 && met === need - 1 ? 'close' : 'calm';
      return { p, forPlayer: g.team(p) === ht, targets, opp: g.opponentTargets ? g.opponentTargets() : [], need, met, state, finalRound: g.s.round >= g.s.maxTurns };
    }
    /** What capturing `to` is worth next to the IPC swing: half its income, plus capitals and factories in full. */
    _gain(id) {
      const g = this.g;
      if (g.B.isSea(id)) return 0;
      const w = this._incomeWeight();
      let v = ((g.B.ipc(id) + 1) / 2) * w + (1 - w) * 0.3;
      for (const p of Object.keys(g.s.powers)) if (g.s.powers[p].capital === id) v += 6 * w;
      if (g.units(id).some((u) => u.t === 'factory')) v += 3 * w;
      return v;
    }
    /** Extra score (in IPC) for winning a battle at `to` because of the objectives. */
    _objBonus(to, sit) {
      // the computer's own objectives: take its targets; the player must win them back before its turn ends
      const o = (sit.opp || []).filter((x) => x.id === to);
      if (o.length) {
        const oppAll = sit.opp.filter((x) => x.type !== 'hold').every((x) => x.met || x.id === to);
        if (!sit.forPlayer && o.some((x) => !x.met)) return oppAll ? 60 : 25;
        if (sit.forPlayer && o.some((x) => x.met)) return sit.opp.every((x) => x.met) ? 60 : 20;
      }
      const t = sit.targets.filter((x) => x.id === to);
      if (!t.length) return 0;
      const k = this.opts.playerAggression;
      if (sit.forPlayer) {
        // the player's side: take what is still missing, all-in on the last turn
        return t.some((x) => x.type !== 'hold' && !x.met) ? (sit.finalRound ? 60 : 25) * k : 0;
      }
      let b = 0;
      if (t.some((x) => x.type === 'hold')) b = Math.max(b, sit.finalRound ? 60 : 30); // breaking a hold wins outright
      if (t.some((x) => x.type !== 'hold' && x.met)) b = Math.max(b, sit.state === 'winning' ? 80 : sit.state === 'close' ? 30 : 18);
      return b;
    }
    /** Lowest win chance worth attacking with, given how much rides on the battle. */
    _minOdds(bonus) {
      const k = this.opts.objOdds;
      if (bonus >= 60) return 0.12; // the game depends on it: any real chance beats none (not scaled)
      if (bonus >= 25) return Math.min(0.9, 0.35 * k);
      if (bonus > 0) return Math.min(0.9, 0.45 * k);
      return this.opts.swingOdds;
    }
    /** Is this a territory the moving side must keep for the objectives? */
    _guarding(id, sit) {
      // keep the computer's targets out of its hands (player), or hold on to them (computer)
      if ((sit.opp || []).some((x) => x.id === id) && this.g.friendlyOwner(id, sit.p)) return true;
      const t = sit.targets.filter((x) => x.id === id);
      if (!t.length || !this.g.friendlyOwner(id, sit.p)) return false;
      return sit.forPlayer ? t.some((x) => x.type === 'hold' || x.met) : t.some((x) => x.type !== 'hold' && !x.met);
    }
    _unitValue(units) { return units.reduce((a, u) => a + (this.g.def(u).cost || 0), 0); }
    /** Sea zones the player must clear (the computer's side keeps each one by keeping any unit in it). */
    _seaTargets(sit) {
      if (sit.forPlayer) return [];
      return sit.targets.filter((t) => t.id && t.type === 'destroy' && this.g.B.isSea(t.id)).map((t) => t.id);
    }
    /** Bonus for wiping out enemy units at `to` that could reach an objective we guard next turn. */
    _spoilValue(to, sit) {
      const g = this.g;
      const D = this._dist();
      const guarded = [...g.B.playable].filter((id) => this._guarding(id, sit));
      if (!guarded.length) return 0;
      let v = 0;
      for (const u of g.enemies(to, sit.p)) {
        const d = g.def(u);
        if (d.infrastructure || !d.att) continue;
        const reach = d.domain === 'land' ? D.land[to] : D.any[to];
        if (guarded.some((id) => reach && reach[id] !== undefined && reach[id] <= d.move)) v += d.att * 1.5;
      }
      return v;
    }
    /** How much the moving side cares about keeping territory `id` (for garrisons and reinforcement). */
    _defValue(id, sit) {
      let v = this._value(id);
      const t = sit.targets.filter((x) => x.id === id);
      if (!t.length) return v;
      if (sit.forPlayer) {
        if (t.some((x) => x.type === 'hold' || x.met)) v += 25; // must keep what the objectives need
      } else if (t.some((x) => x.type !== 'hold' && !x.met)) {
        v += sit.state === 'close' || sit.state === 'winning' ? 40 : 14; // deny the player's targets
      }
      return v;
    }

    /** All-pairs land distance and air distance over playable territories. */
    _dist() {
      if (this._distCache && this._distCache.key === this.g.s.round) return this._distCache;
      const g = this.g;
      const ids = [...g.B.playable];
      const land = {}, any = {};
      for (const a of ids) {
        land[a] = bfs(a, (x) => g.B.adj[x].filter((y) => g.B.isLand(y) && g.B.isLand(x)));
        any[a] = bfs(a, (x) => g.B.adj[x]);
      }
      this._distCache = { key: g.s.round, land, any };
      return this._distCache;
    }

    /** Enemy attack strength that could reach territory id next turn (optionally leaving out one territory's units). */
    _threat(id, p, skip) {
      const g = this.g;
      const D = this._dist();
      let t = 0;
      for (const x of g.B.playable) {
        if (x === skip) continue;
        for (const u of g.units(x)) {
          if (!g.isEnemy(u.o, p) || u.tr) continue;
          const d = g.def(u);
          if (d.infrastructure || !d.att) continue;
          if (d.domain === 'land') {
            const dd = D.land[x][id];
            if (dd !== undefined && dd <= d.move && g.B.isLand(id)) t += d.att + (d.supportable ? 0.3 : 0);
          } else if (d.domain === 'air') {
            const dd = D.any[x][id];
            if (dd !== undefined && dd <= Math.ceil(d.move / 2) + 1) t += d.att * 0.8;
          } else if (g.B.isSea(id)) {
            const dd = D.any[x][id];
            if (dd !== undefined && dd <= d.move) t += d.att;
          }
        }
      }
      return t;
    }
    _defense(id, p) {
      const g = this.g;
      let d = 0;
      for (const u of g.units(id)) if (g.team(u.o) === g.team(p) && !u.tr) d += g.def(u).def;
      return d;
    }

    _plan() {
      const g = this.g;
      switch (g.phase) {
        case 'purchase': return this._planPurchase();
        case 'combatMove': return this._planCombat();
        case 'combat': return this._planBattles();
        case 'noncombatMove': return this._planNoncombat();
        case 'place': return this._planPlace();
        default: return [];
      }
    }

    _planPurchase() {
      const g = this.g;
      const p = g.current();
      if (g.sc.purchase === false) return [];
      let money = g.s.powers[p].money;
      const fac = g.factories();
      let capacity = Object.values(fac).reduce((a, b) => a + b, 0);
      for (const k of Object.keys(g.s.powers[p].unplaced || {})) capacity -= g.s.powers[p].unplaced[k];
      if (capacity <= 0 || money < 3) return [];
      const U = g.R.units;
      let threatened = false;
      for (const id of Object.keys(fac)) if (this._threat(id, p) > this._defense(id, p)) threatened = true;
      const sit = this._situation();
      if (!sit.forPlayer && sit.state !== 'calm') threatened = true; // the player is close to winning: bodies first
      if (this.opts.defBuy && !sit.forPlayer) threatened = true; // the defending side: infantry is the most defence per IPC
      // a side that must bank IPCs keeps its money
      if ((sit.forPlayer ? g.objectiveStatus() : (g.opponentStatus ? g.opponentStatus() : [])).some((o) => o.type === 'bank')) return [];
      const buy = {};
      let n = 0;
      const add = (t) => { if (!U[t] || U[t].cost > money || n >= capacity) return false; buy[t] = (buy[t] || 0) + 1; money -= U[t].cost; n++; return true; };
      if (this.opts.seaBuy && U.submarine) {
        const seas = this._seaTargets(sit).filter((z) => g.B.adj[z].some((x) => fac[x]));
        for (let k = 0; k < seas.length && money >= U.submarine.cost + U.infantry.cost; k++) add('submarine');
      }
      let i = 0;
      while (n < capacity && money >= U.infantry.cost && i++ < 100) {
        if (!threatened && n % 3 === 2) {
          if (U.tank && money >= U.tank.cost + U.infantry.cost && add('tank')) continue;
          if (U.artillery && add('artillery')) continue;
        }
        if (!add('infantry')) break;
      }
      return [{ type: 'buy', units: buy }];
    }

    _planBattles() {
      const g = this.g;
      // sea first, then land in the engine's order
      return g.s.battles.map((id) => ({ type: 'battle', id }));
    }

    /** Sea zones the moving side must hold for its objectives (it keeps its ships there). */
    _heldSeas() {
      const g = this.g;
      const forPlayer = g.team(g.current()) === g.humanTeam();
      const out = new Set();
      for (const o of g.sc.objectives || []) {
        if (o.type !== 'hold' || (o.side === 'opponent') === forPlayer) continue;
        for (const id of o.territories || []) if (g.B.isSea(id)) out.add(id);
      }
      return out;
    }
    /** Units of p that could join an attack on `to`, with their origin. */
    _attackersFor(to, used) {
      const g = this.g;
      const p = g.current();
      const out = [];
      const held = this._heldSeas();
      const flying = {}; // fighters that would have to land on a carrier: only as many as there is room for
      for (const from of g.B.playable) {
        for (const u of g.units(from)) {
          if (u.o !== p || used.has(u.id) || !g.canUnitMove(u, from) || u.tr) continue;
          if (held.has(from) && g.def(u).domain === 'sea') continue; // ships stay in a sea zone that must be held
          const d = g.def(u);
          if (d.infrastructure || d.att <= 0 && !d.transport) continue;
          if (d.transport) continue;
          if (g.B.isSea(to) && d.domain === 'land') continue;
          if (g.B.isLand(to) && d.domain === 'sea') continue;
          const r = g.checkMove(from, [u.id], to);
          if (!r.ok) continue;
          if (d.domain === 'air') {
            // the AI does not plan carrier moves, so it only counts landing spots that exist now
            const left = u.ml - (r.plan[0].path.length - 1);
            if (!g.canLandFrom(u, to, left, true)) continue;
            if (!d.bomber && !g._canReachLand(p, to, left)) {
              flying[u.id] = { at: to, left };
              if (g._carrierSeats(flying).short > g._carrierSeats().short) { delete flying[u.id]; continue; }
            }
          }
          out.push({ u, from });
        }
      }
      return out;
    }

    _planCombat() {
      const g = this.g;
      const p = g.current();
      const used = new Set();
      const committed = new Set();
      const sit = this._situation();
      // ships sharing a sea zone with enemy warships must fight there or leave: leave when the odds are poor
      this._lastMoves = this._lastMoves || [];
      const heldSeas = this._heldSeas();
      for (const z of g.B.playable) {
        if (!g.B.isSea(z) || !g.hostileSurface(z, p)) continue;
        const mine = g.units(z).filter((u) => u.o === p && !u.tr && g.def(u).domain === 'sea');
        if (!mine.length) continue;
        if (heldSeas.has(z)) { for (const u of mine) used.add(u.id); continue; } // a zone that must be held: stay
        const foes = g.enemies(z, p).filter((e) => !g.def(e).infrastructure);
        const odds = E.simulate(count(mine), count(foes), { sea: true, ruleset: g.R.id, trials: 60, seed: hash(z) ^ g.s.round });
        for (const u of mine) used.add(u.id);
        const hold = this._seaTargets(sit).includes(z) ? 0.5 * (1 - (this.opts.seaHold || 0)) : 0.5;
        if (odds.win >= hold) continue; // stay and fight
        const away = g.B.adj[z].filter((y) => g.B.isSea(y) && !g.hostileSurface(y, p))
          .sort((a, c) => g.units(c).filter((u) => g.team(u.o) === g.team(p)).length - g.units(a).filter((u) => g.team(u.o) === g.team(p)).length);
        for (const u of mine) {
          const to = away.find((y) => g.checkMove(z, [u.id], y).ok);
          if (!to) continue;
          const r = g.move(z, [u.id], to);
          if (r.ok) this._lastMoves.push({ from: z, to, uids: [u.id], path: r.path });
        }
      }
      // garrison: keep a defender in threatened capitals/objectives/factories
      // (not when the player is about to win: then only the objectives matter, everything else may strike back)
      const desperate = !sit.forPlayer && sit.state === 'winning';
      const keep = {};
      for (const id of g.B.playable) {
        if (!g.friendlyOwner(id, p) || g.B.isSea(id)) continue;
        if (desperate && !this._guarding(id, sit)) continue;
        const v = this._defValue(id, sit);
        if (v < 5) continue;
        const threat = this._threat(id, p);
        if (threat > 0) keep[id] = (this._guarding(id, sit) ? threat * 1.5 : Math.min(threat, v * 2) * 0.6) * this.opts.garrison;
      }
      // an aircraft that can strike and still fly home in noncombat moves is back in time to defend
      const back = new Set();
      const flyHome = (from, u, to) => {
        if (!this.opts.strike || g.def(u).domain !== 'air' || !to || !g.s.startOwned[from] || g.team(g.s.startOwned[from]) !== g.team(p)) return false;
        const d = g.airDist(from, u.ml)[to];
        return d !== undefined && 2 * d <= u.ml;
      };
      const garrisonOk = (from, u, to) => {
        if (!keep[from] || flyHome(from, u, to)) return true;
        const rest = g.units(from).filter((x) => g.team(x.o) === g.team(p) && (!used.has(x.id) || back.has(x.id)) && x.id !== u.id && !x.tr);
        const def = rest.reduce((a, x) => a + g.def(x).def, 0);
        return def >= keep[from];
      };
      // the computer's own capture objectives come first: everything that can reach them, by land, air and sea
      this._planObjectiveAssaults(used, committed, sit);
      // a strike: wiping out exposed units for little loss is worth it without the usual odds of taking the ground
      const strike = (o) => this.opts.strike > 0 && o.defLoss - o.attLoss >= this.opts.strike && o.defLoss >= 2.5 * Math.max(1, o.attLoss);
      for (let iter = 0; iter < 12; iter++) {
        let best = null;
        for (const to of g.B.playable) {
          if (committed.has(to)) continue;
          const isSea = g.B.isSea(to);
          const foes = g.enemies(to, p).filter((e) => !g.def(e).infrastructure || g.def(e).aa);
          if (isSea && !foes.length) continue;
          if (!isSea && (g.friendlyOwner(to, p) || !g.s.terr[to].o)) continue;
          const cand = this._attackersFor(to, used).filter((c) => garrisonOk(c.from, c.u, to));
          if (!cand.length) continue;
          const value = this._gain(to);
          const bonus = this._objBonus(to, sit);
          if (!foes.length) {
            // empty enemy land: take it with the cheapest land unit
            const land = cand.filter((c) => g.def(c.u).domain === 'land').sort((a, b) => g.def(a.u).cost - g.def(b.u).cost);
            if (!land.length) continue;
            const score = value + bonus;
            if (!best || score > best.score) best = { to, score, units: [land[0]] };
            continue;
          }
          const def = count(foes);
          const sim = (s) => E.simulate(count(s.map((c) => c.u)), def, { sea: isSea, ruleset: g.R.id, trials: this.opts.trials, seed: (g.s.rng ^ hash(to)) | 0 });
          // expected IPC damage dealt minus expected IPC lost, plus what winning the territory is worth
          // spoiling attacks: destroying units poised to strike an objective we guard is worth extra
          const spoil = this._spoilValue(to, sit);
          const tuvW = this._tuvWeight();
          // counter: survivors left in a territory the enemy can retake are likely lost again (a dead zone)
          const counterTh = this.opts.counter && !isSea ? this._threat(to, p, to) : 0;
          let attSet = null;
          const counterLoss = (o) => {
            if (!counterTh || !attSet) return 0;
            // aircraft fly off after the battle; only land units stay to face the counterattack
            const stay = this.opts.strike ? attSet.filter((c) => g.def(c.u).domain === 'land') : attSet;
            const val = this._unitValue(stay.map((c) => c.u));
            const left = Math.max(0, val - o.attLoss);
            const def = stay.reduce((a, c) => a + g.def(c.u).def, 0) * (val ? left / val : 0);
            const pLose = Math.max(0, Math.min(1, (counterTh - def) / (counterTh + def + 1) * 1.5));
            return pLose * (left + value);
          };
          const scoreOf = (o) => (o.defLoss - o.attLoss) * tuvW + o.win * (value + bonus) + (o.defLoss / Math.max(1, this._unitValue(foes))) * spoil -
            this.opts.counter * o.win * counterLoss(o);
          const minOdds = this._minOdds(bonus);
          let set = cand.slice();
          attSet = set;
          let odds = sim(set);
          if (odds.win < minOdds && !strike(odds)) continue;
          let score = scoreOf(odds);
          // try leaving out the most expensive units; keep whichever force scores best
          set.sort((a, b) => g.def(b.u).cost - g.def(a.u).cost);
          for (let k = 0; k < set.length && set.length > 1; k++) {
            const trial = set.slice(0, k).concat(set.slice(k + 1));
            if (!trial.some((c) => g.def(c.u).domain === 'land') && !isSea) continue;
            const o2 = sim(trial);
            attSet = trial;
            const s2 = scoreOf(o2);
            attSet = set;
            if ((o2.win >= minOdds || strike(o2)) && s2 >= score - this.opts.trimSlack) { set = trial; odds = o2; score = s2; k--; attSet = set; }
          }
          if (!isSea && !set.some((c) => g.def(c.u).domain === 'land')) continue;
          if (score > 0 && (!best || score > best.score)) best = { to, score, units: set };
        }
        if (!best) break;
        committed.add(best.to);
        const byFrom = {};
        for (const c of best.units) { used.add(c.u.id); if (flyHome(c.from, c.u, best.to)) back.add(c.u.id); (byFrom[c.from] = byFrom[c.from] || []).push(c.u.id); }
        for (const from of Object.keys(byFrom)) {
          const r = g.move(from, byFrom[from], best.to);
          if (r.ok) this._lastMoves = (this._lastMoves || []).concat([{ from, to: best.to, uids: byFrom[from], path: r.path }]);
        }
      }
      this._planAmphibious(used, committed);
      // ships left sharing a zone with enemy transports sink them without moving (rulebook p. 11); enemy
      // submarines there are attacked when the trade is good
      for (const z of g.inPlaceZones()) {
        const foes = g._seaFoes(z.id, p);
        if (foes.some((e) => g.def(e).sub)) {
          const mine = g.units(z.id).filter((u) => u.o === p && !u.tr && g.def(u).domain !== 'land');
          const o = E.simulate(count(mine), count(foes), { sea: true, ruleset: g.R.id, trials: 60, seed: hash('inplace' + z.id) ^ g.s.round });
          if (o.win < 0.6 || o.defLoss < o.attLoss) continue;
        }
        g.attackInPlace(z.id);
      }
      // moves were executed directly while planning; replay them as display actions
      const done = this._lastMoves || [];
      this._lastMoves = [];
      return done.map((m) => ({ type: 'shown', ...m }));
    }

    /**
     * Land territories the computer wins by taking: its own capture objectives, and territories the
     * player must hold (losing one ends the game).
     */
    _attackTargets(sit) {
      const g = this.g;
      if (sit.forPlayer) return [];
      const ids = new Set();
      for (const x of sit.opp || []) if (x.id && x.type !== 'hold' && !x.met) ids.add(x.id);
      for (const x of sit.targets || []) if (x.id && x.type === 'hold') ids.add(x.id);
      // its last turn comes after the player's last before the check: winning back what the player took counts too
      if (this._lastChance() && this._counterAfterLast()) for (const x of sit.targets || []) if (x.id && x.type === 'capture' && x.met) ids.add(x.id);
      return [...ids].filter((id) => g.B.isLand(id) && g.s.terr[id].o && !g.friendlyOwner(id, sit.p));
    }
    /**
     * The computer gets a turn after the player's last one before the player's objectives are checked
     * (checked at the end of the round, and a computer power moves after the player's last power).
     */
    _counterAfterLast() {
      const g = this.g;
      const holds = (g.sc.objectives || []).some((o) => o.side !== 'opponent' && o.type === 'hold');
      const atRound = g.sc.winCheck === 'roundEnd' || (g.sc.winCheck !== 'turn' && holds);
      if (!atRound) return false;
      const ht = g.humanTeam();
      const order = g.s.order;
      let lastHuman = -1;
      order.forEach((q, i) => { if (g.team(q) === ht) lastHuman = i; });
      return order.some((q, i) => i > lastHuman && g.team(q) !== ht);
    }
    /** True when the computer still has territory to take for its objectives (then transports go nowhere else). */
    _objectiveFocus(sit) {
      return this._attackTargets(sit).length > 0;
    }
    /** Turns the moving side's team still gets after this one before the game ends. */
    _laterTeamTurns() {
      const g = this.g;
      const team = g.team(g.current());
      const order = g.s.order;
      let n = 0;
      for (let i = g.s.turn + 1; i < order.length; i++) if (g.team(order[i]) === team) n++;
      return n + order.filter((q) => g.team(q) === team).length * Math.max(0, g.s.maxTurns - g.s.round);
    }
    /** No later turn of the computer's side can still meet its objectives: a long shot beats no try. */
    _lastChance() {
      return this._laterTeamTurns() === 0;
    }
    /**
     * Sea zones ship `u` could reach from `from` with `ml` moves this phase (ships stop in zones with
     * enemy warships, canals need a friendly owner): {zone: moves}. Zones with enemy warships are left
     * out, unless `endHostile` (then they can be the end of the move, as an attack) or `through` (as if they
     * had been sunk).
     */
    _seaReach(u, from, ml, endHostile, through) {
      const g = this.g;
      const p = u.o;
      const blocked = (x) => !through && g.enemies(x, p).some((e) => g.blocksShips(e, u));
      const dist = { [from]: 0 };
      const q = [from];
      while (q.length) {
        const x = q.shift();
        if (dist[x] >= ml) continue;
        for (const y of g.B.adj[x]) {
          if (!g.B.isSea(y) || dist[y] !== undefined) continue;
          const canals = g.B.canalKey[x + '|' + y];
          if (canals && !canals.some((c) => c.requires.every((r) => g._canalFriendly(r, p)))) continue;
          if (blocked(y)) { if (endHostile) dist[y] = dist[x] + 1; continue; } // may end there (an attack), not pass
          dist[y] = dist[x] + 1;
          q.push(y);
        }
      }
      return dist;
    }
    /** Own land units that could board at sea zone `z` this phase: {u, from} in territories next to it. */
    _boarders(z, taken) {
      const g = this.g;
      const p = g.current();
      const out = [];
      for (const L of g.B.adj[z]) {
        if (!g.B.isLand(L) || !g.friendlyOwner(L, p)) continue;
        for (const u of g.units(L)) {
          const d = g.def(u);
          if (u.o !== p || taken.has(u.id) || d.domain !== 'land' || d.infrastructure || d.aa || d.noCombatMove || !g.canUnitMove(u, L)) continue;
          out.push({ u, from: L });
        }
      }
      return out;
    }
    /**
     * Everything that can join an attack on land territory `to` this combat move: units that move there
     * directly, every transport that can sail next to it with the strongest cargo it can pick up (where it
     * starts and at one more sea zone on the way), and warships that can sail to a landing zone and bombard.
     * When the transports can only land from a sea zone with enemy warships, the warships (and aircraft)
     * that can reach it attack it first and the transports sail in with them; aircraft that could join
     * either battle are split to make taking `to` most likely. odds.win is the chance of taking `to`.
     * Returns null when no land unit can get there.
     */
    _assaultPlan(to, used) {
      const g = this.g;
      const p = g.current();
      const taken = new Set(used);
      const extra = this._attackersFor(to, taken);
      for (const c of extra) taken.add(c.u.id);
      const landZones = g.B.adj[to].filter((z) => g.B.isSea(z) && g.B.playable.has(z));
      // enemy submarines count as contested too: troops land past them only with a warship there (rulebook p. 13)
      const clear = (z) => !g.hostileSurface(z, p) && !g.enemies(z, p).some((e) => g.def(e).sub);
      const strength = (u) => g.def(u).att * 10 - (g.def(u).transportCost || 3);
      const fill = (cands, space) => {
        const out = [];
        for (const c of cands.slice().sort((a, b) => strength(b.u) - strength(a.u))) {
          const cost = g.def(c.u).transportCost || 3;
          if (cost <= space && !out.includes(c)) { out.push(c); space -= cost; }
        }
        return out;
      };
      // each transport's best way in: where to pick up (zp) and where to land from (z1)
      const options = (t, zones) => {
        const ml = g.canUnitMove(t.tr, t.z0) ? t.tr.ml : 0;
        const reach = this._seaReach(t.tr, t.z0, ml);
        let best = null;
        for (const zp of Object.keys(reach)) {
          const rest = this._seaReach(t.tr, zp, ml - reach[zp], true);
          const z1 = zones.find((z) => rest[z] !== undefined);
          if (!z1) continue;
          const here = this._boarders(t.z0, taken);
          const there = zp === t.z0 ? [] : this._boarders(zp, taken).filter((c) => !here.some((h) => h.u.id === c.u.id));
          const aboard = g.units(t.z0).filter((u) => u.tr === t.tr.id);
          const picked = fill(here.map((c) => Object.assign({ at: t.z0 }, c)).concat(there.map((c) => Object.assign({ at: zp }, c))), g._space(t.tr, t.z0));
          const score = aboard.concat(picked.map((c) => c.u)).reduce((a, u) => a + strength(u) + 100, 0) - reach[zp] * 0.1;
          if (!best || score > best.score) best = { score, zp, z1, picked, aboard };
        }
        return best && (best.picked.length || best.aboard.length) ? best : null;
      };
      const transports = [];
      for (const z0 of g.B.playable) {
        if (!g.B.isSea(z0)) continue;
        for (const tr of g.units(z0)) if (tr.o === p && g.def(tr).transport && !tr.unl && !taken.has(tr.id)) transports.push({ tr, z0 });
      }
      // warships that can attack a contested landing zone (unloading there needs a warship in the attack)
      const warshipsFor = (z) => {
        const out = [];
        for (const x of g.B.playable) {
          if (!g.B.isSea(x)) continue;
          for (const u of g.units(x)) {
            const d = g.def(u);
            if (u.o !== p || taken.has(u.id) || d.domain !== 'sea' || d.transport || !g.canUnitMove(u, x)) continue;
            if (x === z || this._seaReach(u, x, u.ml, true)[z] !== undefined) out.push({ u, from: x });
          }
        }
        return out;
      };
      // landing zones: clear ones if a transport can use them; otherwise the contested zone most can reach
      const clearZones = landZones.filter(clear);
      const loads = [];
      const left = [];
      for (const t of transports) {
        const o = clearZones.length ? options(t, clearZones) : null;
        if (o) { for (const c of o.picked) taken.add(c.u.id); taken.add(t.tr.id); loads.push(Object.assign({ tr: t.tr, z0: t.z0 }, o, { units: o.picked })); } else left.push(t);
      }
      let sea = null;
      const hostileZones = landZones.filter((z) => !clear(z) && warshipsFor(z).length);
      if (left.length && hostileZones.length) {
        let pick = null;
        for (const z of hostileZones) {
          const n = left.filter((t) => options(t, [z])).length;
          if (n && (!pick || n > pick.n)) pick = { z, n };
        }
        if (pick) {
          for (const t of left) {
            const o = options(t, [pick.z]);
            if (!o) continue;
            for (const c of o.picked) taken.add(c.u.id);
            taken.add(t.tr.id);
            loads.push(Object.assign({ tr: t.tr, z0: t.z0 }, o, { units: o.picked }));
          }
          const ships = warshipsFor(pick.z);
          for (const c of ships) taken.add(c.u.id);
          sea = { zone: pick.z, ships, air: [] };
        }
      }
      const landers = loads.reduce((a, l) => a + l.units.length + l.aboard.length, 0);
      const landExtra = extra.filter((c) => g.def(c.u).domain !== 'air');
      if (!landers && !landExtra.length) return null;
      // warships that can reach a clear landing zone in use bombard the shore
      const ships = [];
      const bombardZones = [...new Set(loads.filter((l) => clear(l.z1)).map((l) => l.z1))];
      if (bombardZones.length) {
        for (const z of g.B.playable) {
          if (!g.B.isSea(z)) continue;
          for (const u of g.units(z)) {
            if (u.o !== p || taken.has(u.id) || !g.def(u).bombard || !g.canUnitMove(u, z)) continue;
            const reach = this._seaReach(u, z, u.ml);
            const z1 = bombardZones.find((y) => y === z || reach[y] !== undefined);
            if (!z1) continue;
            ships.push({ u, from: z, z1 });
            taken.add(u.id);
          }
        }
        if (g.R.bombardLimitedByLanders) ships.splice(loads.filter((l) => clear(l.z1)).reduce((a, l) => a + l.units.length + l.aboard.length, 0));
      }
      const foes = g.enemies(to, p).filter((e) => !g.def(e).infrastructure || g.def(e).aa);
      const bombard = ships.length ? count(ships.map((c) => c.u)) : null;
      const trials = Math.max(this.opts.trials, 100);
      const landCache = {};
      const landOdds = (units, amph) => {
        if (!units.some((u) => g.def(u).domain === 'land')) return 0;
        if (!foes.length) return 1;
        const att = count(units);
        const key = JSON.stringify(att) + amph;
        if (landCache[key] === undefined) {
          landCache[key] = E.simulate(att, count(foes), { ruleset: g.R.id, trials, seed: (g.s.rng ^ hash('assault' + to)) | 0, amphibious: amph, bombard: amph ? bombard : null }).win;
        }
        return landCache[key];
      };
      const cargoOf = (l) => l.aboard.concat(l.units.map((c) => c.u));
      const safeLanders = loads.filter((l) => !sea || l.z1 !== sea.zone).reduce((a, l) => a.concat(cargoOf(l)), []);
      // the chance of taking `to` with these aircraft over the contested zone (the rest over `to`)
      const airAll = extra.filter((c) => g.def(c.u).domain === 'air');
      const evaluate = (seaAir) => {
        const landAir = airAll.filter((c) => !seaAir.includes(c)).map((c) => c.u);
        const base = landExtra.map((c) => c.u).concat(landAir, safeLanders);
        if (!sea) return landOdds(base, safeLanders.length > 0);
        // the sea battle first; transports go down last, so the cargo of the surviving ones lands
        const seaLoads = loads.filter((l) => l.z1 === sea.zone).map(cargoOf).sort((a, b) => b.reduce((s, u) => s + strength(u), 0) - a.reduce((s, u) => s + strength(u), 0));
        const seaAtt = sea.ships.map((c) => c.u).concat(seaAir.map((c) => c.u));
        const att = count(seaAtt);
        att.transport = (att.transport || 0) + seaLoads.length;
        let sum = 0, n = 0;
        E.simulate(att, count(g.enemies(sea.zone, p).filter((e) => !g.def(e).infrastructure)), {
          sea: true, ruleset: g.R.id, trials: 60, seed: (g.s.rng ^ hash('sea' + sea.zone)) | 0,
          each: (r) => {
            const won = r.result === 'attacker';
            const kept = won ? Math.min(seaLoads.length, r.att.transport || 0) : 0;
            const landing = [].concat(...seaLoads.slice(0, kept));
            sum += landOdds(base.concat(landing), safeLanders.length + landing.length > 0);
            n++;
          },
        });
        return n ? sum / n : 0;
      };
      // aircraft that could fly to either battle: try every split by type and keep the best
      let bestAir = [];
      let win = evaluate([]);
      if (sea && airAll.length) {
        const canSea = airAll.filter((c) => g.checkMove(c.from, [c.u.id], sea.zone).ok);
        const types = [...new Set(canSea.map((c) => c.u.t))];
        const combos = types.reduce((acc, t) => {
          const n = canSea.filter((c) => c.u.t === t).length;
          const out = [];
          for (const a of acc) for (let k = 0; k <= n; k++) out.push(Object.assign({}, a, { [t]: k }));
          return out;
        }, [{}]).slice(0, 64);
        for (const cmb of combos) {
          const seaAir = [];
          for (const t of types) seaAir.push(...canSea.filter((c) => c.u.t === t).slice(0, cmb[t]));
          if (!seaAir.length) continue;
          const v = evaluate(seaAir);
          if (v > win + 0.005) { win = v; bestAir = seaAir; }
        }
        sea.air = bestAir;
      }
      const landAir = airAll.filter((c) => !bestAir.includes(c));
      return { to, extra: landExtra.concat(landAir), loads, ships, sea, odds: { win }, landers };
    }
    /** Carry out an assault plan: the sea battle's attackers, then load, sail (picking up on the way), bombard, land, and move in the rest. */
    _executeAssault(plan, used) {
      const g = this.g;
      const record = (from, to, uids, path) => { this._lastMoves = (this._lastMoves || []).concat([{ from, to, uids, path }]); };
      const mv = (from, uids, to, opts) => {
        if (!uids.length) return false;
        const r = g.move(from, uids, to, opts);
        if (r.ok) { record(from, to, uids, r.path); uids.forEach((id) => used.add(id)); }
        return r.ok;
      };
      if (plan.sea) {
        for (const c of plan.sea.ships) { if (c.from !== plan.sea.zone) mv(c.from, [c.u.id], plan.sea.zone); else used.add(c.u.id); }
        for (const c of plan.sea.air) mv(c.from, [c.u.id], plan.sea.zone);
      }
      const board = (l, at) => {
        const byFrom = {};
        for (const c of l.units) if (c.at === at) (byFrom[c.from] = byFrom[c.from] || []).push(c.u.id);
        for (const from of Object.keys(byFrom)) mv(from, byFrom[from], at, { transport: l.tr.id });
      };
      for (const l of plan.loads) {
        board(l, l.z0);
        if (l.zp !== l.z0) { mv(l.z0, [l.tr.id], l.zp); board(l, l.zp); }
        if (l.z1 !== l.zp) mv(l.zp, [l.tr.id], l.z1);
        used.add(l.tr.id);
      }
      for (const c of plan.ships) { if (c.z1 !== c.from) mv(c.from, [c.u.id], c.z1); else used.add(c.u.id); }
      for (const l of plan.loads) {
        const at = g.whereIs(l.tr.id);
        if (at) mv(at, g.units(at).filter((u) => u.tr === l.tr.id).map((u) => u.id), plan.to);
      }
      const ex = {};
      for (const c of plan.extra) if (!used.has(c.u.id)) (ex[c.from] = ex[c.from] || []).push(c.u.id);
      for (const from of Object.keys(ex)) mv(from, ex[from], plan.to);
    }
    /**
     * The computer's objectives: throw everything that can reach each one at it, transports and all.
     * On its last chance any odds will do; before that, the usual odds for what rides on the battle.
     */
    _planObjectiveAssaults(used, committed, sit) {
      if (!this._objectiveFocus(sit)) return;
      const last = this._lastChance();
      // before the last chance only its own capture objectives get this; territories the player must hold
      // are left to the usual attack planning until then
      const own = new Set((sit.opp || []).filter((x) => x.id && x.type !== 'hold' && !x.met).map((x) => x.id));
      const targets = this._attackTargets(sit).filter((id) => last || own.has(id))
        .map((id) => ({ id, bonus: this._objBonus(id, sit) }))
        .sort((a, b) => b.bonus - a.bonus);
      // on the last chance, the target the most can reach first (one big push beats two small ones)
      const plans = [];
      for (const t of targets) {
        if (committed.has(t.id)) continue;
        const plan = this._assaultPlan(t.id, used);
        if (plan) plans.push({ t, plan });
      }
      if (last) plans.sort((a, b) => b.plan.odds.win - a.plan.odds.win);
      for (const { t } of plans) {
        if (committed.has(t.id)) continue;
        const plan = this._assaultPlan(t.id, used); // again: units used by an earlier target are gone
        if (!plan) continue;
        const need = last ? 0 : this._minOdds(t.bonus); // the last chance: any try beats none
        if (plan.odds.win < need) continue;
        committed.add(t.id);
        this._executeAssault(plan, used);
      }
    }

    /** Load transports, sail next to an enemy coast and land, when the odds are good. */
    _planAmphibious(used, committed) {
      const g = this.g;
      const p = g.current();
      // while the computer's own capture objectives are open, transports go nowhere else
      const focus = this._objectiveFocus(this._situation());
      const record = (from, to, uids, path) => { this._lastMoves = (this._lastMoves || []).concat([{ from, to, uids, path }]); };
      for (let iter = 0; iter < 3; iter++) {
        let best = null;
        for (const z0 of g.B.playable) {
          if (!g.B.isSea(z0)) continue;
          for (const tr of g.units(z0).filter((u) => u.o === p && g.def(u).transport && !u.unl && !used.has(u.id))) {
            const aboard = g.units(z0).filter((u) => u.tr === tr.id);
            // loadable units next to the zone (only before the transport moves)
            let space = g._space(tr, z0);
            const loads = [];
            if (tr.ml === g.def(tr).move) {
              const cands = [];
              for (const L of g.B.adj[z0]) {
                if (!g.B.isLand(L) || !g.friendlyOwner(L, p)) continue;
                for (const u of g.units(L)) {
                  if (u.o !== p || used.has(u.id) || g.def(u).domain !== 'land' || !g.canUnitMove(u, L) || g.def(u).noCombatMove) continue;
                  cands.push({ u, from: L });
                }
              }
              cands.sort((a, b) => g.def(b.u).att - g.def(a.u).att);
              for (const c of cands) {
                const cost = g.def(c.u).transportCost || 3;
                if (cost <= space) { loads.push(c); space -= cost; }
              }
            }
            const cargo = aboard.concat(loads.map((c) => c.u));
            if (!cargo.length) continue;
            for (const to of g.B.playable) {
              if (!g.B.isLand(to) || committed.has(to) || g.friendlyOwner(to, p) || !g.s.terr[to].o) continue;
              if (focus && !this._objBonus(to, this._situation())) continue;
              // past enemy submarines only with one of its warships already there (rulebook p. 13)
              const zones = g.B.adj[to].filter((z) => g.B.isSea(z) && !g.hostileSurface(z, p) &&
                (!g.enemies(z, p).some((e) => g.def(e).sub) || g.units(z).some((u) => u.o === p && g.def(u).domain === 'sea' && !g.def(u).transport)));
              let z1 = null;
              for (const z of zones) {
                if (z === z0) { z1 = z; break; }
                const r = g.route(tr, z0, z);
                if (!r.error) { z1 = z; break; }
              }
              if (!z1) continue;
              const foes = g.enemies(to, p).filter((e) => !g.def(e).infrastructure || g.def(e).aa);
              const extra = this._attackersFor(to, used);
              const all = cargo.concat(extra.map((c) => c.u));
              const value = this._gain(to);
              const bonus = this._objBonus(to, this._situation());
              let odds = { win: 1, attLoss: 0, defLoss: 0 };
              if (foes.length) {
                odds = E.simulate(count(all), count(foes), { ruleset: g.R.id, trials: this.opts.trials, seed: (g.s.rng ^ hash(to + z0)) | 0, amphibious: true });
              }
              if (odds.win < Math.max(this._minOdds(bonus), 0.4)) continue;
              const score = (odds.defLoss - odds.attLoss) + odds.win * (value + bonus);
              if (score > 0 && (!best || score > best.score)) best = { score, tr, z0, z1, to, loads, extra };
            }
          }
        }
        if (!best) return;
        const { tr, z0, z1, to, loads, extra } = best;
        committed.add(to);
        used.add(tr.id);
        const byFrom = {};
        for (const c of loads) (byFrom[c.from] = byFrom[c.from] || []).push(c.u.id);
        for (const from of Object.keys(byFrom)) {
          const r = g.move(from, byFrom[from], z0, { transport: tr.id });
          if (r.ok) { record(from, z0, byFrom[from], r.path); byFrom[from].forEach((id) => used.add(id)); }
        }
        if (z1 !== z0) {
          const r = g.move(z0, [tr.id], z1);
          if (r.ok) record(z0, z1, [tr.id], r.path);
        }
        const cargoIds = g.units(z1).filter((u) => u.tr === tr.id).map((u) => u.id);
        if (cargoIds.length) {
          const r = g.move(z1, cargoIds, to);
          if (r.ok) { record(z1, to, cargoIds, r.path); cargoIds.forEach((id) => used.add(id)); }
        }
        const ex = {};
        for (const c of extra) if (!used.has(c.u.id)) (ex[c.from] = ex[c.from] || []).push(c.u.id);
        for (const from of Object.keys(ex)) {
          const r = g.move(from, ex[from], to);
          if (r.ok) { record(from, to, ex[from], r.path); ex[from].forEach((id) => used.add(id)); }
        }
      }
    }

    /**
     * Fleet (seaOccupy): every sea zone the player must clear that holds none of our units gets one, the
     * cheapest ship that can reach it (subs first: they can submerge), taken from a zone that can spare it.
     */
    _occupySeas(doMove, sit) {
      const g = this.g;
      const p = g.current();
      const targets = this._seaTargets(sit);
      const ours = (z) => g.units(z).filter((u) => g.team(u.o) === g.team(p) && !g.def(u).infrastructure);
      const pref = (u) => (g.def(u).sub ? 0 : 1) * 100 + (g.def(u).cost || 0);
      for (const z of targets) {
        if (ours(z).length) continue;
        let best = null;
        for (const from of g.B.playable) {
          if (!g.B.isSea(from) || from === z) continue;
          // a target zone keeps its last unit
          if (targets.includes(from) && ours(from).length <= 1) continue;
          for (const u of g.units(from)) {
            if (u.o !== p || g.def(u).domain !== 'sea' || g.def(u).transport || !g.canUnitMove(u, from)) continue;
            if (!g.checkMove(from, [u.id], z).ok) continue;
            if (!best || pref(u) < pref(best.u)) best = { u, from };
          }
        }
        if (best) doMove(best.from, [best.u.id], z);
      }
    }
    /**
     * Invasion fleets still too far out to land next turn: loaded transports and the warships in their sea zone
     * sail together towards the nearest coast of a target. When some of the warships fought ahead of them this
     * turn, the others close up to those and go no further, so the fleet stays whole. Returns the ids of the
     * ships placed (kept there).
     */
    _sailInvasion(doMove, sit, keep) {
      const g = this.g;
      const p = g.current();
      const pinned = new Set();
      const targets = this._attackTargets(sit);
      if (!targets.length || this._laterTeamTurns() < 1) return pinned;
      const kept = (u) => keep && keep.has(u.id);
      const shores = new Set([].concat(...targets.map((t) => g.B.adj[t].filter((z) => g.B.isSea(z)))));
      const probe = { o: p, t: 'transport' };
      const togo = (z) => { const r = this._seaReach(probe, z, 20, false, true); return Math.min(99, ...[...shores].map((x) => (r[x] === undefined ? 99 : r[x]))); };
      const warships = (z) => g.units(z).filter((u) => u.o === p && g.def(u).domain === 'sea' && !g.def(u).transport && g.def(u).att > 0);
      const trMove = g.R.units.transport ? g.R.units.transport.move : 2;
      for (const z0 of [...g.B.playable]) {
        if (!g.B.isSea(z0)) continue;
        const cargo = new Set(g.units(z0).filter((u) => u.tr).map((u) => u.tr));
        const boats = g.units(z0).filter((u) => u.o === p && g.def(u).transport && cargo.has(u.id) && !kept(u) && g.canUnitMove(u, z0));
        const left = boats.length ? togo(z0) : 0;
        if (!boats.length || left <= trMove || left >= 99) continue;
        const escort = warships(z0).filter((u) => g.canUnitMove(u, z0) && !kept(u));
        let best = null;
        const reach = this._seaReach(boats[0], z0, boats[0].ml);
        const van = Object.keys(reach).filter((z) => warships(z).some((u) => u.f || u.cm));
        if (van.includes(z0)) continue;
        for (const z of van.length ? van : Object.keys(reach)) {
          const n = z === z0 ? left : togo(z);
          if (z === z0 || n >= left || !boats.every((u) => g.checkMove(z0, [u.id], z).ok)) continue;
          const along = escort.filter((u) => g.checkMove(z0, [u.id], z).ok);
          if (!warships(z).length && !along.length) continue;
          const sc = -n * 10 + warships(z).length + along.length;
          if (!best || sc > best.sc) best = { z, sc, along };
        }
        if (!best) continue;
        for (const u of boats.concat(best.along)) if (doMove(z0, [u.id], best.z)) pinned.add(u.id);
      }
      return pinned;
    }
    /**
     * Staging (the turn before the computer's last chance at its objectives): land units that are two
     * turns away move to friendly territory from which they reach an objective next turn, by land or from
     * a coast where a transport waits; transports sail to zones from which a landing zone is in reach next
     * turn. Units already in reach stay put. Returns the ids of the units it placed (kept there).
     */
    _stageForObjectives(doMove, sit, keep) {
      const g = this.g;
      const p = g.current();
      const pinned = new Set();
      const kept = (u) => keep && keep.has(u.id);
      const targets = this._attackTargets(sit);
      if (!targets.length || this._laterTeamTurns() !== 1) return pinned;
      const D = this._dist();
      const landZonesOf = (t) => g.B.adj[t].filter((z) => g.B.isSea(z));
      // next turn, can a land unit at X reach a target on foot?
      const onFoot = (X, u) => targets.some((t) => D.land[X] && D.land[X][t] !== undefined && D.land[X][t] <= g.def(u).move);
      // sea zones from which a transport reaches a landing zone next turn (full move)
      const trMove = g.R.units.transport ? g.R.units.transport.move : 2;
      const launch = new Set();
      const guarded = new Set(); // the same, but enemy warships are in the way or hold the landing zone: the escorts must clear them first
      for (const z of g.B.playable) {
        if (!g.B.isSea(z) || g.hostileSurface(z, p)) continue;
        const probe = { o: p, t: 'transport' };
        const reach = this._seaReach(probe, z, trMove);
        const zones = [].concat(...targets.map(landZonesOf));
        if (zones.some((lz) => reach[lz] !== undefined)) { launch.add(z); continue; }
        const far = this._seaReach(probe, z, trMove, false, true);
        if (zones.some((lz) => far[lz] !== undefined)) guarded.add(z);
      }
      const escorts = [...g.B.playable].some((z) => g.B.isSea(z) && g.units(z).some((u) => u.o === p && g.def(u).domain === 'sea' && g.def(u).att > 0));
      const risk = (X) => this._threat(X, p) - this._defense(X, p);
      // 1) transports: sail to (or stay in) a launch zone, preferring one next to our land units
      const ownLand = (X) => g.units(X).filter((u) => u.o === p && g.def(u).domain === 'land' && !g.def(u).infrastructure && !g.def(u).aa).length;
      const trZones = new Set();
      for (const z0 of [...g.B.playable]) {
        if (!g.B.isSea(z0)) continue;
        for (const tr of g.units(z0).filter((u) => u.o === p && g.def(u).transport && !kept(u))) {
          if (launch.has(z0)) { pinned.add(tr.id); trZones.add(z0); continue; }
          if (!g.canUnitMove(tr, z0)) continue;
          const reach = this._seaReach(tr, z0, tr.ml);
          let best = null;
          for (const from of escorts ? [launch, guarded] : [launch]) {
            if (best || (from === guarded && guarded.has(z0))) break;
            for (const z of Object.keys(reach)) {
              if (!from.has(z) || !g.checkMove(z0, [tr.id], z).ok) continue;
              const sc = g.B.adj[z].reduce((a, X) => a + (g.B.isLand(X) && g.friendlyOwner(X, p) ? ownLand(X) : 0), 0) - reach[z] * 0.1;
              if (!best || sc > best.sc) best = { z, sc };
            }
          }
          if (best && doMove(z0, [tr.id], best.z)) { pinned.add(tr.id); trZones.add(best.z); }
        }
      }
      // coasts where a waiting transport can pick units up next turn
      const pickup = (X) => g.B.isLand(X) && g.friendlyOwner(X, p) && g.B.adj[X].some((z) => trZones.has(z));
      // 2) land units
      for (const from of [...g.B.playable]) {
        if (g.B.isSea(from)) continue;
        for (const u of g.units(from).filter((x) => x.o === p && g.def(x).domain === 'land' && !g.def(x).infrastructure && !g.def(x).aa && !kept(x))) {
          if (onFoot(from, u)) { pinned.add(u.id); continue; } // already in reach: stay
          if (!g.canUnitMove(u, from)) continue;
          let best = null;
          for (const X of g.B.playable) {
            if (X === from || !g.B.isLand(X) || !g.friendlyOwner(X, p)) continue;
            const foot = onFoot(X, u);
            if (!foot && !pickup(X)) continue;
            if (!g.checkMove(from, [u.id], X).ok) continue;
            const sc = (foot ? 5 : 0) - Math.max(0, risk(X)) * 0.3;
            if (!best || sc > best.sc) best = { X, sc };
          }
          if (best && doMove(from, [u.id], best.X)) pinned.add(u.id);
          else if (pickup(from)) pinned.add(u.id);
        }
      }
      return pinned;
    }

    /**
     * The most the player's side could throw at territory `id` on its next turn, every unit that can
     * reach it going there: land units by land, aircraft in range, and land units its transports can
     * carry, with warships that could bombard. {att: {type: n}, bombard: {type: n}}
     */
    _maxEnemyAttack(id) {
      const g = this.g;
      const p = g.current();
      const D = this._dist();
      const att = [], bombard = [];
      const counted = new Set();
      for (const x of g.B.playable) {
        for (const u of g.units(x)) {
          if (!g.isEnemy(u.o, p) || u.tr) continue;
          const d = g.def(u);
          if (d.infrastructure || d.aa || !d.att) continue;
          if (d.domain === 'land') {
            const dd = D.land[x] && D.land[x][id];
            if (dd !== undefined && dd <= d.move) { att.push(u); counted.add(u.id); }
          } else if (d.domain === 'air') {
            const dd = D.any[x][id];
            if (dd !== undefined && dd <= Math.ceil(d.move / 2) + 1) { att.push(u); counted.add(u.id); }
          }
        }
      }
      // transports: what they carry now, or the strongest units next to them, if they reach a landing zone
      const coast = g.B.adj[id].filter((z) => g.B.isSea(z));
      let landers = 0;
      for (const z of g.B.playable) {
        if (!g.B.isSea(z)) continue;
        for (const tr of g.units(z)) {
          if (!g.isEnemy(tr.o, p) || !g.def(tr).transport) continue;
          const reach = this._seaReach(tr, z, g.def(tr).move);
          if (!coast.some((c) => reach[c] !== undefined)) continue;
          let space = g.def(tr).capacity || 5;
          const cargo = g.units(z).filter((u) => u.tr === tr.id);
          for (const u of cargo) space -= g.def(u).transportCost || 3;
          const near = [];
          for (const L of g.B.adj[z]) if (g.B.isLand(L)) for (const u of g.units(L)) if (u.o === tr.o && g.def(u).domain === 'land' && !g.def(u).infrastructure && !g.def(u).aa && !counted.has(u.id)) near.push(u);
          near.sort((a, b) => g.def(b).att - g.def(a).att);
          for (const u of near) { const c = g.def(u).transportCost || 3; if (c <= space) { cargo.push(u); space -= c; } }
          for (const u of cargo) if (!counted.has(u.id)) { att.push(u); counted.add(u.id); landers++; }
        }
      }
      if (landers) {
        for (const z of g.B.playable) {
          if (!g.B.isSea(z)) continue;
          for (const u of g.units(z)) {
            if (!g.isEnemy(u.o, p) || !g.def(u).bombard) continue;
            const reach = this._seaReach(u, z, g.def(u).move);
            if (coast.some((c) => reach[c] !== undefined)) bombard.push(u);
          }
        }
        if (g.R.bombardLimitedByLanders) bombard.splice(landers);
      }
      return { att: count(att), bombard: bombard.length ? count(bombard) : null, landers };
    }

    /**
     * Defence before the player's last turn: every unit that can reach a territory the player still has
     * to capture goes to one, split between them to make it least likely that the player takes as many
     * as it needs, assuming it throws everything it can reach at each one. When the player needs all of
     * them, one strong objective can be worth more than two half-defended ones.
     * Returns the ids of the units it placed (kept there).
     */
    _planHold(doMove, sit) {
      const g = this.g;
      const p = g.current();
      const pinned = new Set();
      // only when the player's last turn decides it: with a computer turn still to come before the check,
      // keeping units free to win the objectives back is worth more
      if (sit.forPlayer || this._laterHumanTurns() !== 1 || this._counterAfterLast()) return pinned;
      const T = [...new Set(sit.targets.filter((x) => x.id && x.type === 'capture' && !x.met).map((x) => x.id))]
        .filter((id) => g.B.isLand(id) && g.friendlyOwner(id, p));
      if (!T.length) return pinned;
      const metNow = sit.targets.filter((x) => x.type !== 'hold' && x.met).length;
      const k = sit.need - metNow; // captures the player still needs
      if (k <= 0 || k > T.length) return pinned;
      const enemy = {};
      for (const t of T) enemy[t] = this._maxEnemyAttack(t);
      // units: those that can end this move in a target (staying counts)
      const units = [];
      for (const from of g.B.playable) {
        for (const u of g.units(from)) {
          if (u.o !== p || u.tr) continue;
          const d = g.def(u);
          if (d.infrastructure || d.aa || d.domain === 'sea') continue;
          const opts = [];
          if (T.includes(from) && (d.domain !== 'air' || !g.s.terr[from].conq)) opts.push(from);
          if (g.canUnitMove(u, from)) for (const t of T) if (t !== from && g.checkMove(from, [u.id], t).ok) opts.push(t);
          if (opts.length) units.push({ u, from, opts });
        }
      }
      if (!units.length) return pinned;
      const moving = new Set(units.map((x) => x.u.id));
      const fixed = {};
      for (const t of T) fixed[t] = g.units(t).filter((u) => g.team(u.o) === g.team(p) && !moving.has(u.id) && !u.tr && (!g.def(u).infrastructure || g.def(u).aa));
      const cache = {};
      const pTake = (t, assigned) => {
        const def = count(fixed[t].concat(assigned));
        const e = enemy[t];
        if (!Object.keys(e.att).some((x) => g.R.units[x].domain === 'land')) return 0;
        if (!Object.keys(def).length) return 1;
        const key = t + JSON.stringify(def);
        if (cache[key] === undefined) {
          const o = E.simulate(e.att, def, { ruleset: g.R.id, trials: 120, seed: hash('hold' + t) | 0, amphibious: false, bombard: e.bombard });
          cache[key] = o.win;
        }
        return cache[key];
      };
      // chance of at least k captures, the battles taken as independent
      const total = (asg) => {
        const by = {};
        for (const t of T) by[t] = [];
        units.forEach((x, i) => by[asg[i]].push(x.u));
        let dp = [1];
        for (const t of T) {
          const q = pTake(t, by[t]);
          const nx = new Array(dp.length + 1).fill(0);
          for (let j = 0; j < dp.length; j++) { nx[j] += dp[j] * (1 - q); nx[j + 1] += dp[j] * q; }
          dp = nx;
        }
        return dp.slice(k).reduce((a, b) => a + b, 0);
      };
      // starting points: everyone where they are (or the first target in reach), and everyone at each single target
      const starts = [units.map((x) => (x.opts.includes(x.from) ? x.from : x.opts[0]))];
      for (const t of T) starts.push(units.map((x) => (x.opts.includes(t) ? t : x.opts.includes(x.from) ? x.from : x.opts[0])));
      let best = null;
      for (const s0 of starts) {
        const asg = s0.slice();
        let cur = total(asg);
        for (let iter = 0; iter < 60; iter++) {
          let step = null;
          // move one unit, or every unit at one target that can go to another
          for (let i = 0; i < units.length; i++) {
            for (const t of units[i].opts) {
              if (t === asg[i]) continue;
              const old = asg[i];
              asg[i] = t;
              const v = total(asg);
              asg[i] = old;
              if (v < cur - 0.004 && (!step || v < step.v)) step = { v, one: [i, t] };
            }
          }
          for (const a of T) {
            for (const b of T) {
              if (a === b) continue;
              const idx = units.map((x, i) => i).filter((i) => asg[i] === a && units[i].opts.includes(b));
              if (!idx.length) continue;
              for (const i of idx) asg[i] = b;
              const v = total(asg);
              for (const i of idx) asg[i] = a;
              if (v < cur - 0.004 && (!step || v < step.v)) step = { v, all: [idx, b] };
            }
          }
          if (!step) break;
          if (step.one) asg[step.one[0]] = step.one[1];
          else for (const i of step.all[0]) asg[i] = step.all[1];
          cur = step.v;
        }
        if (!best || cur < best.v) best = { v: cur, asg: asg.slice() };
      }
      // carry it out
      const groups = {};
      units.forEach((x, i) => {
        const to = best.asg[i];
        pinned.add(x.u.id);
        if (to !== x.from) (groups[x.from + '>' + to] = groups[x.from + '>' + to] || { from: x.from, to, ids: [] }).ids.push(x.u.id);
      });
      for (const gr of Object.values(groups)) {
        if (!doMove(gr.from, gr.ids, gr.to)) for (const id of gr.ids) if (doMove(gr.from, [id], gr.to) === false) pinned.delete(id);
      }
      this._holdOdds = best.v;
      return pinned;
    }

    _planNoncombat() {
      const g = this.g;
      const p = g.current();
      const D = this._dist();
      const moves = [];
      const sit = this._situation();
      const doMove = (from, uids, to) => {
        const r = g.move(from, uids, to);
        if (r.ok) moves.push({ type: 'shown', from, to, uids, path: r.path });
        return r.ok;
      };
      // the endgame: bring everything to the objectives (and keep it there)
      const held = this._planHold(doMove, sit);
      for (const id of this._sailInvasion(doMove, sit, held)) held.add(id);
      const pinned = new Set([...held, ...this._stageForObjectives(doMove, sit, held)]);
      const free = (u) => !pinned.has(u.id);
      if (this.opts.valueMoves && V && V.model) this._valueMoves(doMove, D, pinned);
      if (this.opts.seaOccupy) this._occupySeas(doMove, sit);
      // need score per friendly land territory
      const need = () => {
        const out = {};
        for (const id of g.B.playable) {
          if (g.B.isSea(id) || !g.friendlyOwner(id, p) || g.s.terr[id].conq) continue;
          const th = this._threat(id, p);
          const def = this._defense(id, p);
          const front = g.B.adj[id].some((y) => g.B.isLand(y) && g.s.terr[y].o && g.isEnemy(g.s.terr[y].o, p));
          // objective territories the player needs are over-provisioned: 1.5x the threat
          out[id] = { deficit: Math.max(0, th * (this._guarding(id, sit) ? this.opts.objGuard : 1) - def), value: this._defValue(id, sit), front, th };
        }
        return out;
      };
      // 1) aircraft: land somewhere safe and useful
      for (const from of [...g.B.playable]) {
        for (const u of g.units(from).filter((x) => x.o === p && g.def(x).domain === 'air' && x.ml > 0 && free(x))) {
          const N = need();
          let best = null;
          const reach = g.airDist(from, u.ml);
          for (const id of Object.keys(N)) {
            if (!g.s.startOwned[id] || g.team(g.s.startOwned[id]) !== g.team(p)) continue;
            const d = reach[id];
            if (d === undefined || (id !== from && !g.checkMove(from, [u.id], id).ok)) continue;
            const sc = (N[id].deficit > 0 ? 5 + N[id].value : 0) + (N[id].front ? 2 : 0) - (N[id].th > this._defense(id, p) * 2 + 8 ? 6 : 0) - d * 0.1;
            if (!best || sc > best.sc) best = { id, sc };
          }
          // fighters may also land on a friendly carrier with room
          if (!g.def(u).bomber) {
            for (const id of Object.keys(reach)) {
              if (!g.B.isSea(id) || id === from) continue;
              let cap = 0, used = 0;
              for (const x of g.units(id)) {
                if (g.team(x.o) !== g.team(p)) continue;
                cap += g.def(x).carrierCapacity || 0;
                if (g.def(x).domain === 'air') used++;
              }
              if (cap > used && g.checkMove(from, [u.id], id).ok) {
                const sc = -1 - reach[id] * 0.1;
                if (!best || sc > best.sc) best = { id, sc };
              }
            }
          }
          const atSeaOk = g.B.isSea(from) && g.units(from).filter((x) => g.team(x.o) === g.team(p) && g.def(x).domain === 'air').length <=
            g.units(from).reduce((a, x) => a + (g.team(x.o) === g.team(p) ? g.def(x).carrierCapacity || 0 : 0), 0);
          const stay = (g.B.isLand(from) && g.friendlyOwner(from, p) && !g.s.terr[from].conq && !g.enemies(from, p).length) || (atSeaOk && !g.def(u).bomber);
          if (best && best.id !== from && !(stay && best.sc < 1)) doMove(from, [u.id], best.id);
          else if (!stay && best) doMove(from, [u.id], best.id);
        }
      }
      // dead zones (deadZone k): a territory facing more than k times its defence, that the objectives don't need,
      // is not worth feeding or holding; its units pull back to the strongest safe stack in reach
      const hopeless = (id, N) => this.opts.deadZone > 0 && N[id] && !this._guarding(id, sit) &&
        N[id].th > this.opts.deadZone * Math.max(1, this._defense(id, p));
      // 2) land units: reinforce deficits, else move toward the front
      for (let pass = 0; pass < 2; pass++) {
        for (const from of [...g.B.playable]) {
          if (g.B.isSea(from)) continue;
          const mine = g.units(from).filter((u) => u.o === p && g.def(u).domain === 'land' && g.canUnitMove(u, from) && free(u));
          for (const u of mine) {
            const N = need();
            const here = N[from];
            if (!here) continue;
            if (hopeless(from, N)) {
              // pull back to the strongest stack in reach that is not itself a dead zone
              let back = null;
              for (const id of Object.keys(N)) {
                const d = D.land[from][id];
                if (id === from || d === undefined || d > u.ml || hopeless(id, N)) continue;
                const sc = this._defense(id, p) + (this._guarding(id, sit) ? 10 : 0) - d;
                if (!back || sc > back.sc) back = { id, sc };
              }
              if (back && doMove(from, [u.id], back.id)) continue;
            }
            // keep enough to hold valuable territory
            if (here.deficit > 0 || (here.th > 0 && here.value >= 5 && this._defense(from, p) - g.def(u).def < here.th)) continue;
            let best = null;
            for (const id of Object.keys(N)) {
              if (id === from) continue;
              const d = D.land[from][id];
              if (d === undefined || d > u.ml) continue;
              if (hopeless(id, N)) continue;
              const n = N[id];
              let sc = n.deficit > 0 ? n.deficit * 0.5 + n.value : 0;
              if (!here.front && n.front) sc += this.opts.frontPull;
              if (sc <= 0) continue;
              if (!best || sc > best.sc) best = { id, sc };
            }
            if (!best && !here.front) {
              // walk toward the nearest front territory
              let tgt = null;
              for (const id of Object.keys(N)) {
                if (!N[id].front) continue;
                const d = D.land[from][id];
                if (d === undefined) continue;
                if (!tgt || d < tgt.d) tgt = { id, d };
              }
              if (tgt) {
                // step along a land path toward it
                const step = g.B.adj[from].filter((y) => N[y] && D.land[y][tgt.id] !== undefined && D.land[y][tgt.id] < tgt.d)
                  .sort((a, b) => D.land[a][tgt.id] - D.land[b][tgt.id])[0];
                if (step) best = { id: step, sc: 1 };
              }
            }
            if (best) doMove(from, [u.id], best.id);
          }
        }
      }
      return moves;
    }

    _planPlace() {
      const g = this.g;
      const p = g.current();
      const out = [];
      const types = Object.keys(g.s.buy);
      // factories whose area most needs men first (threat, weighted by what is at stake nearby)
      const sit = this._situation();
      const need = (id) => {
        let v = (this._threat(id, p) - this._defense(id, p)) * (1 + this._defValue(id, sit) / 20);
        for (const n of g.B.adj[id]) if (g.B.isLand(n) && g.friendlyOwner(n, p)) v += Math.max(0, this._threat(n, p) - this._defense(n, p)) * this._defValue(n, sit) / 40;
        return v;
      };
      const order = Object.keys(g.factories()).sort((a, b) => need(b) - need(a));
      for (const t of types) {
        let left = g.s.buy[t];
        while (left-- > 0) {
          const targets = g.placeTargets(t);
          if (!targets.length) break;
          let pick = order.find((id) => targets.includes(id));
          // a sub bought for a sea zone the player must clear goes into the emptiest such zone it can reach
          const seaT = this.opts.seaBuy && g.def(t).sub ? this._seaTargets(this._situation()).filter((z) => targets.includes(z)) : [];
          if (seaT.length) pick = seaT.sort((a, c) => g.units(a).filter((u) => g.team(u.o) === g.team(p)).length - g.units(c).filter((u) => g.team(u.o) === g.team(p)).length)[0];
          if (!pick) {
            // sea zones: next to the factory that most needs help, away from enemy warships when possible
            const rank = (z) => (g.hostileSurface(z, p) ? 100 : 0) + Math.min(...g.B.adj[z].map((x) => (order.indexOf(x) < 0 ? 99 : order.indexOf(x))));
            pick = targets.slice().sort((a, c) => rank(a) - rank(c))[0];
          }
          const r = g.place(t, pick);
          if (r.ok) out.push({ type: 'shownPlace', unit: t, at: pick });
        }
      }
      return out;
    }
  }

  /** Strategy settings. The defaults are the strategy as it was before tools/ai_bench.js experiments. */
  AI.DEFAULTS = {
    trials: 60, // dice simulations per candidate attack
    swingOdds: 0.6, // lowest win chance for an attack with nothing riding on it
    playerAggression: 1, // scales the objective bonus for the player's side (self-play)
    objOdds: 1, // scales the lowest win chance accepted for battles over objectives
    trimSlack: 0.5, // how much score it gives up to leave an expensive unit out of an attack
    garrison: 1, // scales the defence kept back in threatened valuable territory
    incomeAware: false, // territory income counts only while it can still be spent
    tuvEndgame: false, // trading units stops counting once no later turn can use them
    counter: 0, // weight of the expected loss to a counterattack after taking a territory
    deadZone: 0, // noncombat: abandon territories facing more than this many times their defence (0 = off)
    defBuy: false, // the computer's side buys infantry only
    objGuard: 1.5, // noncombat: objectives a side must keep are stacked to this many times the threat
    frontPull: 3, // noncombat: pull of idle land units toward the front
    strike: 8, // attack exposed units without the usual odds when the expected trade gains this many IPC (0 = off)
    // fleets, in sea zones the player must clear (any unit left there keeps the zone):
    seaHold: 0, // 0–1: how readily ships stay and fight instead of fleeing (0 = flee below even odds)
    subDive: 0, // 0–1: how readily defending subs submerge (0 = only when the attacker wins 75% or more)
    seaOccupy: true, // send a spare ship into any such zone left empty
    seaBuy: false, // buy submarines for such zones next to a factory and place them there
  };
  /**
   * Settings by role. 'defend' was found by tools/ai_evolve.js (a genetic search) and checked on scenarios
   * it never trained on: against the earlier strategy it cut the attacking side's win rate from 57.5% to
   * 50% over 360 held-out games. It makes a poor attacker, so the attacking side keeps the defaults.
   */
  AI.ROLES = {
    defend: { swingOdds: 0.79, objOdds: 1.13, trimSlack: 1.31, garrison: 1.63, counter: 0.47, deadZone: 1.77, objGuard: 3, frontPull: 2.58 },
    attack: {},
  };
  /** Candidate policies for lookahead (settings on top of the role's). */
  AI.POLICIES = [
    {}, // the role's settings
    { swingOdds: 0.6, objOdds: 1, trimSlack: 0.5, garrison: 1, counter: 0, deadZone: 0, objGuard: 1.5, frontPull: 3 }, // the earlier strategy
    { swingOdds: 0.45, garrison: 0.7, deadZone: 0, trimSlack: 0.5, counter: 0 }, // aggressive
    { swingOdds: 0.85, garrison: 2.2, objGuard: 3, deadZone: 1.3, frontPull: 1 }, // fortress
    { frontPull: 6, deadZone: 2.5, garrison: 1.2, swingOdds: 0.7 }, // forward
  ];
  AI.VERSION = 2;
  /** Settings a puzzle asks for: "opponent": "earlier" keeps the strategy from before the role settings. */
  // every opponent keeps clear-the-sea target zones occupied (seaOccupy), whatever its strategy
  AI.opponentOptions = (sc) => (sc && sc.opponent === 'earlier' ? { roles: false } : {});

  // queue entries of type 'shown' were already executed during planning; report them one by one
  const baseDo = AI.prototype._do;
  AI.prototype._do = function (a) {
    if (a.type === 'shown') return { type: 'move', from: a.from, to: a.to, uids: a.uids, path: a.path };
    if (a.type === 'shownPlace') return { type: 'place', unit: a.unit, at: a.at };
    if (a.type === 'noop') return null;
    return baseDo.call(this, a);
  };

  function count(units) {
    const c = {};
    for (const u of units) c[u.t] = (c[u.t] || 0) + 1;
    return c;
  }
  function hash(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h | 0;
  }
  function bfs(a, nb) {
    const d = { [a]: 0 };
    const q = [a];
    while (q.length) {
      const x = q.shift();
      for (const y of nb(x)) if (d[y] === undefined) { d[y] = d[x] + 1; q.push(y); }
    }
    return d;
  }

  /**
   * Play a whole scenario with the AI on every side (for balance testing).
   * Returns {won, turns, result}.
   */
  function selfPlay(map, scenario, opts) {
    opts = opts || {};
    const sc = JSON.parse(JSON.stringify(scenario));
    const g = E.Game.create(map, sc, { seed: opts.seed });
    // the "human" side is played by the AI but still counts as the player for objectives
    const humans = Object.keys(g.s.powers).filter((p) => !g.s.powers[p].ai);
    for (const p of humans) g.s.powers[p].ai = true;
    g.humanTeam = () => g.s.powers[humans[0]].team;
    g.isHuman = (p) => humans.includes(p);
    // opts.aiFoe: different settings for the computer's side (strategy experiments, tools/ai_bench.js)
    const ai = new AI(g, Object.assign({}, AI.opponentOptions(sc), opts.ai));
    const foe = opts.aiFoe ? new AI(g, Object.assign({}, opts.ai, opts.aiFoe)) : ai;
    const mine = new Set(humans.map((p) => g.team(p)));
    let guard = 0;
    while (g.phase !== 'gameOver' && guard++ < 20000) {
      if (opts.onState) opts.onState(g); // e.g. recording positions for the win-probability model
      const who = mine.has(g.team(g.current())) ? ai : foe;
      if (!who.step()) break;
    }
    return { won: !!(g.s.result && g.s.result.won), turns: g.s.result ? g.s.result.turns : g.s.round, result: g.s.result, game: g };
  }

  AI.selfPlay = selfPlay;
  return AI;
});
