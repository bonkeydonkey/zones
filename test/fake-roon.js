"use strict";
// A stand-in for RoonApiTransport, modelled on what a real Roon Core did:
// - regrouping creates new zones, announced as stopped with nothing playing and
//   never corrected (only get_zones tells the truth)
// - a follower that leaves a group comes away with a copy of its music, paused
//   (once, a real one got its own music back instead: keepsOwn)
// - a room music was moved from keeps a paused copy, and its group stays joined
// - the first output owns the queue; a room can't receive from its own group
// It is a model, not proof of how Roon acts.
class FakeRoon {
  constructor(groups, { pauseOnTransfer = false, ignoreTransfer = false, incompatible = [], apart = [], volumes = {}, lag = 0, keepsOwn = false } = {}) {
    this.real = {};
    this.calls = [];
    this.lag = lag; // ms for which even get_zones shows a new zone as empty
    this.before = {}; // a follower's own music from before it joined
    this.n = 0;
    this.opts = { pauseOnTransfer, ignoreTransfer, keepsOwn };
    this.ids = groups.flatMap(g => g.rooms);
    // apart: sets of rooms that group only among themselves, such as one brand's speakers
    const set = id => apart.find(a => a.includes(id));
    this.can = id => this.ids.filter(x => x === id || (set(x) === set(id) && !incompatible.includes(x) && !incompatible.includes(id)));
    this.onchange = () => {};
    this.vol = volumes; // { room: Roon's volume object }; rooms not listed have a fixed volume
    for (const g of groups) this._add(g.rooms, g.title, g.title ? g.state || "playing" : "stopped");
    this._zones = structuredClone(this.real); // what the library believes from updates
  }
  _add(ids, title, state) {
    const zone_id = "z" + ++this.n;
    this.real[zone_id] = {
      zone_id, state, born: this._zones ? Date.now() : 0,
      get is_play_allowed() { return this.state === "paused"; }, get is_pause_allowed() { return this.state === "playing"; },
      is_previous_allowed: !!title, is_next_allowed: !!title,
      now_playing: title ? { three_line: { line1: title, line2: "Artist", line3: "Album" } } : undefined,
      outputs: ids.map(id => ({ output_id: id, zone_id, display_name: id, volume: this.vol[id], can_group_with_output_ids: this.can(id) })),
    };
  }
  find(id) { return Object.values(this.real).find(z => z.outputs.some(o => o.output_id === id)); }
  title(z) { return z.now_playing && z.now_playing.three_line.line1; }
  streams() {
    return Object.values(this.real).filter(z => z.now_playing)
      .map(z => ({ title: this.title(z), state: z.state, rooms: z.outputs.map(o => o.output_id) }));
  }
  // Take rooms out of their zone. What remains becomes a new zone.
  _leave(ids) {
    for (const id of ids) {
      const z = this.find(id), rest = z.outputs.map(o => o.output_id).filter(x => x !== id);
      const led = z.outputs[0].output_id === id, t = this.title(z);
      delete this.real[z.zone_id];
      if (rest.length) this._add(rest, t, led && t ? "paused" : z.state);
      const mine = led || !this.opts.keepsOwn ? t : this.before[id];
      this._add([id], mine, mine ? "paused" : "stopped");
    }
  }
  _do(name, args, cb, fn) {
    this.calls.push([name, ...args]);
    setTimeout(() => {
      const before = new Set(Object.keys(this.real));
      const err = fn();
      cb(err || false);
      const added = Object.values(this.real).filter(z => !before.has(z.zone_id))
        .map(z => ({ ...structuredClone(z), state: "stopped", now_playing: undefined }));
      for (const id of Object.keys(this._zones)) if (!this.real[id]) delete this._zones[id];
      for (const z of added) this._zones[z.zone_id] = z;
      this.onchange(added.length ? { zones_added: added } : {});
    }, 3);
  }
  get_zones(cb) { setTimeout(() => cb(false, { zones: structuredClone(Object.values(this.real))
    .map(z => (Date.now() - z.born < this.lag ? { ...z, state: "stopped", now_playing: undefined } : z)) }), 1); }
  ungroup_outputs(ids, cb) {
    this._do("ungroup", [ids], cb, () => this._leave(ids.filter(id => this.find(id).outputs.length > 1)));
  }
  group_outputs(ids, cb) {
    this._do("group", [ids], cb, () => {
      const z = this.find(ids[0]);
      if (z.outputs[0].output_id !== ids[0]) return "InvalidRequest";
      const t = this.title(z), state = z.state;
      for (const id of ids) {
        if (z.outputs.some(o => o.output_id === id)) continue;
        if (this.find(id).outputs.length > 1) this._leave([id]);
        this.before[id] = this.title(this.find(id));
      }
      for (const id of ids) { if (this.find(id)) delete this.real[this.find(id).zone_id]; }
      this._add(ids, t, state);
    });
  }
  transfer_zone(from, to, cb) {
    this._do("transfer", [from, to], cb, () => {
      const a = this.find(from), b = this.find(to);
      if (a === b) return "InvalidRequest";
      if (this.opts.ignoreTransfer) return;
      b.now_playing = a.now_playing;
      b.state = this.opts.pauseOnTransfer ? "paused" : a.state;
      a.state = "paused";
    });
  }
  control(id, what, cb) {
    this._do("control", [id, what], cb, () => { if (what === "play" || what === "pause") this.find(id).state = what === "play" ? "playing" : "paused"; });
  }
  change_volume(id, how, n, cb) {
    this._do("volume", [id, how, n], cb, () => { const v = this.vol[id]; if (v.value !== undefined) v.value += how === "relative_step" ? n * v.step : n; });
  }
  mute(id, how, cb) { this._do("mute", [id, how], cb, () => { this.vol[id].is_muted = how === "mute"; }); }
}
module.exports = { FakeRoon };
