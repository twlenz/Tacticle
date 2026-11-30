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
    _valueMoves(doMove, D) {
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
            if (u.o !== p || g.def(u).domain !== 'land' || !g.canUnitMove(u, from)) continue;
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
        if (ready.length) { g.startBattle(ready[0]); return { type: 'battleStart', id: ready[0] }; }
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
      const res = g.nextPhase();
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

    _shouldRetreat() {
      const g = this.g;
      const b = g.s.battle;
      // the units that live through this round's casualties (with hold they are still on the board)
      const A = g.survivors('A'), D = g.survivors('D');
      const odds = E.simulate(count(A), count(D), { sea: b.sea, ruleset: g.R.id, trials: 40, seed: g.s.rng ^ 0x5bd1 });
      const bonus = this._objBonus(b.id, this._situation());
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
      if (g.units(id).some((u) => u.t === 'factory')) v += 3 * w;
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

    /** Units of p that could join an attack on `to`, with their origin. */
    _attackersFor(to, used) {
      const g = this.g;
      const p = g.current();
      const out = [];
      for (const from of g.B.playable) {
        for (const u of g.units(from)) {
          if (u.o !== p || used.has(u.id) || !g.canUnitMove(u, from) || u.tr) continue;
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
      for (const z of g.B.playable) {
        if (!g.B.isSea(z) || !g.hostileSurface(z, p)) continue;
        const mine = g.units(z).filter((u) => u.o === p && !u.tr && g.def(u).domain === 'sea');
        if (!mine.length) continue;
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
      // moves were executed directly while planning; replay them as display actions
      const done = this._lastMoves || [];
      this._lastMoves = [];
      return done.map((m) => ({ type: 'shown', ...m }));
    }

    /** True when the computer still has territory to capture for its objectives (then transports go nowhere else). */
    _objectiveFocus(sit) {
      return !sit.forPlayer && (sit.opp || []).some((x) => x.id && x.type !== 'hold' && !x.met);
    }
    /** No later turn of the computer's side can still meet its objectives: a long shot beats no try. */
    _lastChance() {
      const g = this.g;
      const team = g.team(g.current());
      const order = g.s.order;
      for (let i = g.s.turn + 1; i < order.length; i++) if (g.team(order[i]) === team) return false;
      return g.s.round >= g.s.maxTurns;
    }
    /**
     * Everything that can join an attack on land territory `to` this combat move: units that move there
     * directly, every transport that can sail next to it with the strongest cargo it can pick up, and
     * warships that can sail to a landing zone and bombard. Returns null when no land unit can get there.
     */
    _assaultPlan(to, used) {
      const g = this.g;
      const p = g.current();
      const taken = new Set(used);
      const extra = this._attackersFor(to, taken);
      for (const c of extra) taken.add(c.u.id);
      const landZones = g.B.adj[to].filter((z) => g.B.isSea(z) && g.B.playable.has(z) && !g.hostileSurface(z, p));
      const loads = [];
      if (landZones.length) {
        const transports = [];
        for (const z0 of g.B.playable) {
          if (!g.B.isSea(z0)) continue;
          for (const tr of g.units(z0)) {
            if (tr.o !== p || !g.def(tr).transport || tr.unl || taken.has(tr.id) || !g.canUnitMove(tr, z0) && !landZones.includes(z0)) continue;
            const z1 = landZones.includes(z0) ? z0 : landZones.find((z) => !g.route(tr, z0, z).error);
            if (z1) transports.push({ tr, z0, z1 });
          }
        }
        // loadable land units, strongest first; each transport takes the best that still fits
        const pool = [];
        for (const t of transports) {
          if (t.tr.ml !== g.def(t.tr).move) continue; // loads only before the transport sails
          for (const L of g.B.adj[t.z0]) {
            if (!g.B.isLand(L) || !g.friendlyOwner(L, p)) continue;
            for (const u of g.units(L)) {
              const d = g.def(u);
              if (u.o !== p || taken.has(u.id) || d.domain !== 'land' || d.infrastructure || d.aa || d.noCombatMove || !g.canUnitMove(u, L)) continue;
              if (!pool.some((c) => c.u.id === u.id)) pool.push({ u, from: L });
            }
          }
        }
        pool.sort((a, b) => g.def(b.u).att - g.def(a.u).att || g.def(a.u).transportCost - g.def(b.u).transportCost);
        for (const t of transports) {
          const aboard = g.units(t.z0).filter((u) => u.tr === t.tr.id);
          let space = g._space(t.tr, t.z0);
          const units = [];
          if (t.tr.ml === g.def(t.tr).move) {
            for (const c of pool) {
              if (taken.has(c.u.id) || !g.B.adj[t.z0].includes(c.from)) continue;
              const cost = g.def(c.u).transportCost || 3;
              if (cost <= space) { units.push(c); space -= cost; taken.add(c.u.id); }
            }
          }
          if (!units.length && !aboard.length) continue;
          taken.add(t.tr.id);
          loads.push({ tr: t.tr, z0: t.z0, z1: t.z1, units, aboard });
        }
      }
      const landers = loads.reduce((a, l) => a + l.units.length + l.aboard.length, 0);
      if (!landers && !extra.some((c) => g.def(c.u).domain === 'land')) return null;
      // warships that can reach a landing zone bombard the shore
      const ships = [];
      if (landers) {
        const zones = [...new Set(loads.map((l) => l.z1))];
        for (const z of g.B.playable) {
          if (!g.B.isSea(z)) continue;
          for (const u of g.units(z)) {
            if (u.o !== p || taken.has(u.id) || !g.def(u).bombard || !g.canUnitMove(u, z)) continue;
            const z1 = zones.includes(z) ? z : zones.find((y) => !g.route(u, z, y).error);
            if (!z1) continue;
            ships.push({ u, from: z, z1 });
            taken.add(u.id);
          }
        }
        if (g.R.bombardLimitedByLanders) ships.splice(landers);
      }
      const all = extra.map((c) => c.u).concat(...loads.map((l) => l.aboard.concat(l.units.map((c) => c.u))));
      const foes = g.enemies(to, p).filter((e) => !g.def(e).infrastructure || g.def(e).aa);
      let odds = { win: 1, attLoss: 0, defLoss: 0 };
      if (foes.length) {
        odds = E.simulate(count(all), count(foes), {
          ruleset: g.R.id, trials: Math.max(this.opts.trials, 100), seed: (g.s.rng ^ hash('assault' + to)) | 0,
          amphibious: landers > 0, bombard: ships.length ? count(ships.map((c) => c.u)) : null,
        });
      }
      return { to, extra, loads, ships, odds, landers };
    }
    /** Carry out an assault plan: load, sail, bring up the bombarding ships, land, and move in the rest. */
    _executeAssault(plan, used) {
      const g = this.g;
      const record = (from, to, uids, path) => { this._lastMoves = (this._lastMoves || []).concat([{ from, to, uids, path }]); };
      const mv = (from, uids, to, opts) => {
        if (!uids.length) return false;
        const r = g.move(from, uids, to, opts);
        if (r.ok) { record(from, to, uids, r.path); uids.forEach((id) => used.add(id)); }
        return r.ok;
      };
      for (const l of plan.loads) {
        const byFrom = {};
        for (const c of l.units) (byFrom[c.from] = byFrom[c.from] || []).push(c.u.id);
        for (const from of Object.keys(byFrom)) mv(from, byFrom[from], l.z0, { transport: l.tr.id });
        if (l.z1 !== l.z0) mv(l.z0, [l.tr.id], l.z1);
        else used.add(l.tr.id);
      }
      for (const c of plan.ships) { if (c.z1 !== c.from) mv(c.from, [c.u.id], c.z1); else used.add(c.u.id); }
      for (const l of plan.loads) mv(l.z1, g.units(l.z1).filter((u) => u.tr === l.tr.id).map((u) => u.id), plan.to);
      const ex = {};
      for (const c of plan.extra) if (!used.has(c.u.id)) (ex[c.from] = ex[c.from] || []).push(c.u.id);
      for (const from of Object.keys(ex)) mv(from, ex[from], plan.to);
    }
    /**
     * The computer's capture objectives: throw everything that can reach each one at it, transports and all.
     * On its last chance any odds will do; before that, the usual odds for what rides on the battle.
     */
    _planObjectiveAssaults(used, committed, sit) {
      const g = this.g;
      const p = g.current();
      if (!this._objectiveFocus(sit)) return;
      const last = this._lastChance();
      const targets = [...new Set(sit.opp.filter((x) => x.id && x.type !== 'hold' && !x.met).map((x) => x.id))]
        .filter((id) => g.B.isLand(id) && !g.friendlyOwner(id, p) && g.s.terr[id].o)
        .map((id) => ({ id, bonus: this._objBonus(id, sit) }))
        .sort((a, b) => b.bonus - a.bonus);
      for (const t of targets) {
        if (committed.has(t.id)) continue;
        const plan = this._assaultPlan(t.id, used);
        if (!plan) continue;
        const need = last ? 0.005 : this._minOdds(t.bonus);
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
              const zones = g.B.adj[to].filter((z) => g.B.isSea(z) && !g.hostileSurface(z, p));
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
      if (this.opts.valueMoves && V && V.model) this._valueMoves(doMove, D);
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
        for (const u of g.units(from).filter((x) => x.o === p && g.def(x).domain === 'air' && x.ml > 0)) {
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
          const mine = g.units(from).filter((u) => u.o === p && g.def(u).domain === 'land' && g.canUnitMove(u, from));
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
