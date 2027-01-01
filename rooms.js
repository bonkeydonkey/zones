"use strict";
// Turns "these are the rooms I want" into the Roon calls that get there, and
// runs them one at a time, checking Roon's own state after each.

//
// Roon's pushed updates can't be trusted around a regroup: it announces each
// new zone as stopped with nothing playing, and may never correct that. So we
// ask for the current zones (get_zones) whenever it matters.

const { Locks } = require("./locks");

const STEP_TIMEOUT_MS = 8000;
const POLL_MS = 300;

class RoomsError extends Error {
  constructor(message, status = 502) { super(message); this.status = status; }
}

const active = z => !!z && (z.state === "playing" || z.state === "loading");
const title = z => (z && z.now_playing ? z.now_playing.three_line.line1 : undefined);
const sameSet = (a, b) => a.length === b.length && a.every(x => b.includes(x));

const CONTROLS = ["play", "pause", "previous", "next"];

/** What the page shows for a room's volume, or null when Roon can't change it. */
function volumeOf(o) {
  const v = o.volume;
  if (!v) return null;
  if (v.type === "incremental" || typeof v.value !== "number") return { value: null, muted: !!v.is_muted, up: true, down: true };
  // soft_limit is the comfort limit set in Roon; never step past it.
  const top = Math.min(...[v.max, v.hard_limit_max, v.soft_limit].filter(x => typeof x === "number"));
  const step = v.step || 1;
  return {
    value: v.value, unit: v.type === "db" ? "dB" : "", muted: !!v.is_muted,
    up: v.value + step <= top + 1e-6, down: !(v.value <= v.min),
  };
}

/**
 * current: output ids in the stream now. The first one leads the group and owns the queue.
 * want:    output ids it should end up in (at least one).
 * Returns { steps, lead }, where lead is the output that owns the queue at the end.
 */
function planMove(current, want) {
  const kept = current.filter(id => want.includes(id));
  const dropped = current.filter(id => !want.includes(id));
  const added = want.filter(id => !current.includes(id));
  const steps = [];
  let lead = current[0];

  if (want.includes(lead)) {
    if (dropped.length) steps.push({ do: "ungroup", ids: dropped, from: lead });
    if (added.length) steps.push({ do: "group", ids: [...kept, ...added] });
  } else {
    // The lead room is leaving, so the queue has to be handed to another room.
    // Remaining rooms leave the group first: a room can't receive a transfer
    // from a group it is still in. Rooms being left behind go now too, so they
    // don't stay joined to each other.
    if (current.length > 1) steps.push({ do: "ungroup", ids: current.slice(1), from: lead });
    const next = kept[0] || added[0];
    steps.push({ do: "transfer", from: lead, to: next });
    lead = next;
    const all = [next, ...want.filter(id => id !== next)];
    if (all.length > 1) steps.push({ do: "group", ids: all });
  }
  return { steps, lead };
}

class Rooms {
  /** getTransport returns the live RoonApiTransport, or null when not connected. */
  constructor(getTransport, { stepTimeout = STEP_TIMEOUT_MS, poll = POLL_MS, settle = 2500, log = () => {}, memory = {}, locks = new Locks() } = {}) {
    this.locks = locks;
    this.settle = settle;
    // What each room last led or played alone: { title, at, leftover }. Don't count on a
    // room getting this back after following a group: it usually leaves with a copy of
    // the group's music.
    // at: when it was last heard playing. leftover: when music moved away from it.
    this.own = memory;
    this.left = {}; // rooms the music just left: { titles, with, until }
    // Which piece of music each room belongs to: { key, lead }. The key stays with the
    // music wherever it goes, so the page can keep its card, colour and place.
    this.keys = {};
    this.heard = {}; // key -> { title, at }: what was last heard playing under it
    this.nextKey = Date.now();
    this.sure = null;   // { from, zones }: the last zones Roon gave when asked
    this.frozen = null; // what the page sees while a move is under way
    this.getTransport = getTransport;
    this.stepTimeout = stepTimeout;
    this.poll = poll;
    this.log = log;
    this.queue = Promise.resolve();
    this.onfresh = () => {}; // called after zones were re-read outside a Roon update
    this.lastCatchUp = 0;
  }

  zones() {
    const t = this.getTransport();
    return t && t._zones ? Object.values(t._zones) : [];
  }

  zoneOf(outputId) {
    return this.zones().find(z => z.outputs.some(o => o.output_id === outputId));
  }

  /** Output ids of the locked rooms. */
  locked() { return this.locks.among(this._known()); }
  _known() { return this.zones().flatMap(z => z.outputs.map(o => ({ id: o.output_id, name: o.display_name }))); }

  /**
   * Lock or unlock a room. A locked room gets nothing from this app: no music, no
   * volume, no buttons except pause. Locking a room that plays with others takes it
   * out, so the others can carry on without reaching it. Playing alone, it plays on.
   */
  lock(id, on) {
    const run = this.queue.then(async () => {
      await this.refresh();
      const room = this._known().find(r => r.id === id);
      if (!room) throw new RoomsError("That room is no longer available.", 409);
      this.locks.set(room, on, this._known());
      this.log(`${on ? "LOCKED" : "UNLOCKED"} ${room.name}. State: ${this.describe()}`);
      const zone = this.zoneOf(id), ids = zone.outputs.map(o => o.output_id), locked = this.locked();
      const rest = ids.filter(x => !locked.has(x));
      if (!on || !rest.length) return;
      try { await this._hidden(() => this._apply(zone, ids, rest)); } catch (e) {
        this.log(`FAILED: ${e.message} State: ${this.describe()}`);
        throw new RoomsError(`${room.name} is locked, but taking it out of its group went wrong. ${e.message}`);
      }
      this.log(`DONE. After: ${this.describe()}`);
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /** The last check before anything reaches Roon, whichever way it came. */
  _guard(method, args) {
    const locked = this.locked();
    const ids = method === "group_outputs" ? args[0]
      : method === "transfer_zone" ? [args[1]]
      : method === "change_volume" || method === "mute" ? [args[0]]
      : method === "control" && args[1] !== "pause" ? (this.zoneOf(args[0]) || { outputs: [] }).outputs.map(o => o.output_id)
      : [];
    const hit = ids.filter(id => locked.has(id));
    if (hit.length) throw new RoomsError(`${this.names(hit)} ${hit.length > 1 ? "are" : "is"} locked.`, 409);
  }

  /** Replace our copy of the zones with what Roon says right now. */
  async refresh() {
    const t = this.getTransport();
    const body = await this._call("get_zones");
    if (t !== this.getTransport()) return;
    t._zones = Object.fromEntries(body.zones.map(z => [z.zone_id, z]));
    this.sure = { from: t, zones: body.zones };
    this._remember(true);
    this._tag();
  }

  /** Refresh soon and show the result. Calls that come while one is running share the next. */
  _reread() {
    if (this.rereading) { this.again = true; return; }
    this.rereading = true;
    this.refresh().then(() => this.onfresh(), () => {}).then(() => {
      this.rereading = false;
      if (this.again) { this.again = false; this._reread(); }
    });
  }

  /** Work out which music is which after the zones were re-read. */
  _tag() {
    const zones = this.zones().filter(z => z.outputs.length && title(z)).sort((a, b) => active(b) - active(a));
    const lead = z => z.outputs[0].output_id, key = new Map(), taken = new Set();
    const give = (z, k) => { key.set(z, k); taken.add(k); };
    // Moved in Roon itself: what just played here now plays there, and here only a copy is left.
    if (!this.frozen) for (const z of zones) {
      const mine = this.keys[lead(z)];
      if (!active(z) || (mine && (this.heard[mine.key] || {}).title === title(z))) continue;
      const from = zones.find(x => {
        const k = this.keys[lead(x)], h = k && k.lead && this.heard[k.key];
        return h && !active(x) && title(x) === title(z) && h.title === title(z) && Date.now() - h.at < 5000;
      });
      if (!from || taken.has(this.keys[lead(from)].key)) continue;
      give(z, this.keys[lead(from)].key);
      for (const o of from.outputs) delete this.keys[o.output_id];
      this.own[lead(from)] = { title: title(from), at: 0, leftover: Date.now() };
    }
    // The room that led the music keeps it. Without that room, those who followed it do.
    for (const z of zones) { const k = this.keys[lead(z)]; if (!key.has(z) && k && k.lead && !taken.has(k.key)) give(z, k.key); }
    for (const z of zones) {
      if (key.has(z)) continue;
      const known = z.outputs.map(o => this.keys[o.output_id]).filter(Boolean), free = known.find(k => !taken.has(k.key));
      if (free) { give(z, free.key); continue; }
      const old = known.length && zones.find(x => key.get(x) === known[0].key);
      if (old && !active(z) && title(old) === title(z)) this.own[lead(z)] = { title: title(z), at: 0, leftover: Date.now() };
      give(z, (this.nextKey++).toString(36));
    }
    for (const [z, k] of key) {
      z.outputs.forEach((o, i) => { this.keys[o.output_id] = { key: k, lead: i === 0 }; });
      if (active(z)) this.heard[k] = { title: title(z), at: Date.now() };
    }
    const used = new Set(Object.values(this.keys).map(k => k.key));
    for (const k of Object.keys(this.heard)) if (!used.has(k)) delete this.heard[k];
  }

  /** Show the page what it saw before until the work is done, not the half-finished states in between. */
  async _hidden(work) {
    this.frozen = this.snapshot();
    try { return await work(); } finally { this.frozen = null; this._reread(); }
  }

  /** sure: the zones come from get_zones, so paused and empty rooms can be believed too. */
  _remember(sure) {
    for (const z of this.zones()) {
      if (!z.outputs.length) continue;
      const id = z.outputs[0].output_id, old = this.own[id], now = title(z), left = this.left[id];
      if (active(z) && now) {
        // Late updates can still call the sending room playing just after a move.
        const leftover = old && old.leftover && old.title === now && Date.now() - old.leftover < 5000 ? old.leftover : 0;
        this.own[id] = { title: now, at: leftover ? old.at : Date.now(), leftover };
      } else if (sure && now && left && Date.now() < left.until && (left.titles.includes(now) || now === title(this.zoneOf(left.with)))) {
        // It came away with a copy of the group's music, which isn't its own.
        this.own[id] = { title: now, at: 0, leftover: Date.now() };
        delete this.left[id];
      } else if (sure && !now) delete this.own[id];
      else if (sure && (!old || old.title !== now)) this.own[id] = { title: now, at: old ? old.at : 0, leftover: 0 };
    }
  }

  _isLeftover(z) {
    const o = z.outputs.length && this.own[z.outputs[0].output_id];
    return !!o && !!o.leftover && !active(z) && o.title === title(z);
  }

  /** Once things are quiet, log what every zone is doing, whoever changed it. */
  _watch() {
    clearTimeout(this.watching);
    this.watching = setTimeout(() => {
      this.queue = this.queue.then(() => this.refresh()).then(() => {
        const names = this.zones().flatMap(z => z.outputs.map(o => o.display_name)).sort();
        if (this.knownNames) {
          for (const n of names) if (!this.knownNames.includes(n)) this.log(`ROOM appeared: ${n}`);
          for (const n of this.knownNames) if (!names.includes(n)) this.log(`ROOM gone: ${n}`);
        }
        this.knownNames = names;
        const text = this.describe();
        if (text !== this.described) this.log(`NOW ${text}`);
        this.described = text;
        // What each device says it is listening to, such as an amplifier that is on its TV input.
        const inputs = this.zones().flatMap(z => z.outputs.map(o => `${o.display_name}: ${(o.source_controls || []).map(c => c.status).join("/") || "unknown"}`)).sort().join(", ");
        if (inputs !== this.inputs && this.zones().some(z => z.outputs.some(o => o.source_controls))) this.log(`INPUTS ${inputs}`);
        this.inputs = inputs;
        this.onfresh();
      }).catch(() => {});
    }, this.settle);
    this.watching.unref();
  }

  /** Call with each update Roon pushes, to catch the ones that are wrong. */
  updated(msg = {}) {
    this._remember(false);
    if (Object.keys(msg).some(k => k !== "zones_seek_changed")) { this._watch(); this._reread(); }
    const catchUp = ms => setTimeout(() => this.refresh().then(() => this.onfresh(), () => {}), ms).unref();
    if (msg.zones_added) { catchUp(500); catchUp(2000); }
    // A zone whose position advances is playing, whatever its state says.
    const wrong = (msg.zones_seek_changed || []).some(e => {
      const z = this.zones().find(x => x.zone_id === e.zone_id);
      return z && !active(z) && e.seek_position != null;
    });
    if (wrong && Date.now() - this.lastCatchUp > 5000) { this.lastCatchUp = Date.now(); catchUp(0); }
  }

  /** One line per zone, for the log. */
  describe() {
    return this.zones().map(z => `[${z.outputs.map(o => o.display_name).join(" + ")}: ${z.state}, ${title(z) || "nothing"}${this._isLeftover(z) ? ", leftover copy" : ""}]`).join(" ");
  }

  names(ids) {
    return ids.map(id => {
      const z = this.zoneOf(id);
      return z ? z.outputs.find(o => o.output_id === id).display_name : id;
    }).join(" + ");
  }

  /** What the page needs to draw itself. */
  snapshot() {
    if (this.frozen) return this.frozen;
    // Only what Roon said when asked. Its pushed updates are briefly wrong after every regroup.
    const t = this.getTransport(), zones = t && this.sure && this.sure.from === t ? this.sure.zones : this.zones();
    if (zones !== (this.sure || {}).zones) this._tag(); // just connected: nothing was asked yet
    const locked = this.locks.among(zones.flatMap(z => z.outputs.map(o => ({ id: o.output_id, name: o.display_name }))));
    const rooms = zones.flatMap(z => z.outputs.map(o => ({
      id: o.output_id,
      name: o.display_name,
      canGroupWith: o.can_group_with_output_ids || [],
      volume: volumeOf(o),
      locked: locked.has(o.output_id),
    }))).sort((a, b) => a.name.localeCompare(b.name));
    // Playing music first, in a steady order, then whatever played most recently.
    const at = z => (this.own[z.outputs[0].output_id] || {}).at || 0;
    const lead = z => z.outputs[0].display_name;
    let list = zones.filter(z => z.now_playing && z.outputs.length && (z.state !== "stopped" || z.is_play_allowed))
      .sort((a, b) => active(b) - active(a) || (active(a) ? 0 : at(b) - at(a)) || lead(a).localeCompare(lead(b)));
    // Copies left behind by a move only matter when there is nothing else.
    if (list.some(z => !this._isLeftover(z))) list = list.filter(z => !this._isLeftover(z));
    const streams = list
      .map(z => ({
        key: (this.keys[z.outputs[0].output_id] || {}).key || z.zone_id,
        rooms: z.outputs.map(o => o.output_id),
        state: z.state === "stopped" ? "paused" : z.state, // stopped, but can be resumed
        can: Object.fromEntries(CONTROLS.map(c => [c, !!z[`is_${c}_allowed`] && (c === "pause" || !z.outputs.some(o => locked.has(o.output_id)))])),
        art: z.now_playing.image_key || "",
        title: z.now_playing.three_line.line1 || "",
        artist: z.now_playing.three_line.line2 || "",
        album: z.now_playing.three_line.line3 || "",
      }));
    return { rooms, streams };
  }

  /** Press a playback button for one stream. Waits its turn behind room changes. */
  control(seen, what) {
    const run = this.queue.then(async () => {
      await this.refresh();
      const z = this.zones().find(x => sameSet(x.outputs.map(o => o.output_id), seen));
      if (!z) throw new RoomsError("The rooms were changed somewhere else. Try again.", 409);
      if ((what === "play" && active(z)) || (what === "pause" && !active(z))) return;
      if (!z[`is_${what}_allowed`]) throw new RoomsError("Roon doesn't allow that right now.", 409);
      this.log(`CONTROL ${what}: ${this.names(seen)}`);
      await this._call("control", seen[0], what);
      const done = what === "play" ? () => active(this.zoneOf(seen[0])) : what === "pause" ? () => !active(this.zoneOf(seen[0])) : () => true;
      await this._until(done, `Roon didn't ${what} the music.`, 4000);
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /** Move one room's volume by a single step. There is deliberately no way to set a level. */
  async volume(id, dir) {
    await this.refresh();
    const z = this.zoneOf(id), o = z && z.outputs.find(x => x.output_id === id), v = o && volumeOf(o);
    if (!o) throw new RoomsError("That room is no longer available.", 409);
    if (!v) throw new RoomsError(`${o.display_name} has a fixed volume.`, 400);
    if (dir > 0 && v.muted) await this._call("mute", id, "unmute"); // back to the level shown, no step on top
    else if (dir > 0 ? v.up : v.down) await this._call("change_volume", id, v.value === null ? "relative" : "relative_step", dir);
    else return;
    this.log(`VOLUME ${o.display_name} ${dir > 0 ? "up" : "down"} from ${v.value}${v.muted ? " (muted)" : ""}`);
    await this.refresh();
  }

  /** Moves run strictly one after another. */
  move(seen, want) {
    const run = this.queue.then(async () => {
      try {
        if (!this.getTransport()) throw new RoomsError("Not connected to Roon.", 503);
        await this.refresh();
        this.log(`MOVE ${this.names(seen)} -> ${this.names(want)}. Before: ${this.describe()}`);
        const result = await this._hidden(() => this._move(seen, want));
        this.log(`DONE. After: ${this.describe()}`);
        return result;
      } catch (e) {
        this.log(`FAILED: ${e.message} State: ${this.describe()}`);
        throw e;
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  async _move(seen, want) {
    want = [...new Set(want)];
    if (!want.length) throw new RoomsError("Pick at least one room.", 400);

    const zone = this.zones().find(z => sameSet(z.outputs.map(o => o.output_id), seen));
    if (!zone || !zone.now_playing) throw new RoomsError("The rooms were changed somewhere else. Try again.", 409);
    const current = zone.outputs.map(o => o.output_id);
    if (sameSet(current, want)) return { lead: current[0] };
    const locked = this.locked(), no = want.filter(id => locked.has(id));
    if (!no.length && current.every(id => locked.has(id))) no.push(...current); // its music stays where it is
    if (no.length) throw new RoomsError(`${this.names(no)} ${no.length > 1 ? "are" : "is"} locked.`, 409);

    const byId = new Map(this.zones().flatMap(z => z.outputs.map(o => [o.output_id, o])));
    for (const id of want) if (!byId.has(id)) throw new RoomsError("One of those rooms is no longer available.", 409);
    for (const a of want) for (const b of want) {
      if (a !== b && !(byId.get(a).can_group_with_output_ids || []).includes(b)) {
        throw new RoomsError(`${byId.get(a).display_name} and ${byId.get(b).display_name} can't play together in Roon.`, 400);
      }
    }

    // Rooms borrowed from another group leave it first, so that group plays on.
    for (const other of this.zones()) {
      if (other.zone_id === zone.zone_id) continue;
      const ids = other.outputs.map(o => o.output_id);
      const stay = ids.filter(id => !want.includes(id));
      if (!stay.length || stay.length === ids.length) continue;
      // If its lead room is the one leaving, that music can't be handed to a locked room.
      const open = stay.includes(ids[0]) ? stay : stay.filter(id => !locked.has(id));
      if (open.length) await this._apply(other, ids, open);
      else await this._run({ do: "ungroup", ids: ids.slice(1), from: ids[0] }, { playing: active(other), title: title(other) });
    }
    return this._apply(zone, current, want);
  }

  async _apply(zone, current, want) {
    const was = { playing: active(zone), title: title(zone) };
    // With nothing queued there is nothing to hand over: just split the group.
    const plan = zone.now_playing ? planMove(current, want)
      : { steps: [{ do: "ungroup", ids: current.filter(id => !want.includes(id)), from: want[0] }], lead: want[0] };
    for (const step of plan.steps) await this._run(step, was);
    if (was.playing) await this._keepPlaying(plan.lead);
    return { lead: plan.lead };
  }

  async _run(step, was) {
    this.log(`step: ${step.do} ${step.ids ? this.names(step.ids) : `${this.names([step.from])} to ${this.names([step.to])}`}`);
    if (step.do === "ungroup") {
      // Roon can take a moment to say what a room came away with, so keep watching.
      const titles = [was.title, title(this.zoneOf(step.from))];
      for (const id of step.ids) this.left[id] = { titles, with: step.from, until: Date.now() + 10000 };
      for (const id of step.ids) delete this.keys[id]; // the music stays with the others
      await this._call("ungroup_outputs", step.ids);
      await this._until(() => {
        const z = this.zoneOf(step.from);
        return z && step.ids.every(id => this.zoneOf(id)) && !z.outputs.some(o => step.ids.includes(o.output_id));
      }, "Roon didn't separate the rooms.");
      await this._seesMusic(step.from, was);
    } else if (step.do === "group") {
      await this._call("group_outputs", step.ids);
      await this._until(() => {
        const z = this.zoneOf(step.ids[0]);
        return z && sameSet(z.outputs.map(o => o.output_id), step.ids);
      }, "Roon didn't join the rooms together.");
      await this._seesMusic(step.ids[0], was);
    } else {
      // Let the sending room settle after any split, so there is a playing
      // stream to hand over. If it stays quiet, carry on and resume at the end.
      if (was.playing) await this._until(() => active(this.zoneOf(step.from)), "", 2500).catch(() => this.log("the sending room is not playing"));
      await this._call("transfer_zone", step.from, step.to);
      // A room that left a group keeps the same track, paused, so for playing
      // music the title alone doesn't show that the transfer happened.
      await this._until(() => {
        const from = this.zoneOf(step.from), to = this.zoneOf(step.to);
        if (!was.playing) return title(to) === was.title;
        return !active(from) && (active(to) || title(to) === was.title);
      }, "Roon didn't move the music.");
      if (this.keys[step.from]) this.keys[step.to] = { key: this.keys[step.from].key, lead: true };
      delete this.keys[step.from];
      const from = this.zoneOf(step.from), to = this.zoneOf(step.to), then = (this.own[step.from] || {}).at || 0;
      this.own[step.to] = { title: title(to) || was.title, at: was.playing ? Date.now() : then, leftover: 0 };
      // The sending room keeps a copy too, which Roon may only show a moment later.
      this.left[step.from] = { titles: [was.title], with: step.to, until: Date.now() + 10000 };
      if (title(from)) this.own[step.from] = { title: title(from), at: then, leftover: Date.now() };
    }
  }

  /** A changed zone can look empty at first, which would make its music vanish from the page. */
  async _seesMusic(id, was) {
    if (was.title) await this._until(() => title(this.zoneOf(id)), "", 3000).catch(() => {});
  }

  /** It was playing before, so it should be playing after. */
  async _keepPlaying(lead) {
    const playing = () => active(this.zoneOf(lead));
    try {
      await this._until(playing, "", 2500);
    } catch {
      this.log("the music stopped, so pressing play");
      await this._call("control", lead, "play");
      await this._until(playing, "The rooms changed, but the music stopped. Press play in Roon.");
    }
  }

  _call(method, ...args) {
    return new Promise((resolve, reject) => {
      const t = this.getTransport();
      if (!t) return reject(new RoomsError("Lost the connection to Roon.", 503));
      this._guard(method, args);
      const quiet = method === "get_zones", started = Date.now();
      const timer = setTimeout(() => { this.log(`${method}: no reply`); reject(new RoomsError("Roon didn't answer.")); }, this.stepTimeout);
      t[method](...args, (err, body) => {
        clearTimeout(timer);
        if (err || !quiet) this.log(`${method}: Roon replied ${err || "Success"} in ${Date.now() - started} ms`);
        if (err) reject(new RoomsError(`Roon refused the change (${err}).`));
        else resolve(body);
      });
    });
  }

  /** Re-read the zones until test passes. */
  async _until(test, message, ms = this.stepTimeout) {
    const end = Date.now() + Math.min(ms, this.stepTimeout);
    for (;;) {
      await this.refresh();
      if (test()) return;
      if (Date.now() > end) throw new RoomsError(message);
      await new Promise(r => setTimeout(r, this.poll));
    }
  }
}

module.exports = { Rooms, RoomsError, planMove, CONTROLS };
