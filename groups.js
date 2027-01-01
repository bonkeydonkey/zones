"use strict";
// Saved room groups, kept in a small JSON file. This only remembers which rooms
// belong together. Moving the music to them is an ordinary room change.
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { RoomsError } = require("./rooms");

const MAX_NAME = 60;

class Groups {
  constructor(file, { log = () => {} } = {}) {
    this.file = file;
    this.log = log;
    this.list = []; // [{ id, name, rooms: [{ id, name }] }]
    let text;
    try { text = fs.readFileSync(file, "utf8"); } catch (e) { if (e.code === "ENOENT") return; throw e; }
    try {
      const list = JSON.parse(text);
      if (!Array.isArray(list) || !list.every(g => g && g.id && g.name && Array.isArray(g.rooms))) throw new Error("unexpected contents");
      this.list = list;
    } catch (e) {
      // Keep the unreadable file, so the next save doesn't destroy it.
      const aside = `${file}.broken-${Date.now()}`;
      fs.renameSync(file, aside);
      log(`Couldn't read the saved groups (${e.message}). Kept the file as ${aside}`);
    }
  }

  /** The groups, with rooms that came back under a new id recognised by name. */
  current(known) {
    const here = new Set(known.map(r => r.id));
    return this.list.map(g => {
      const used = new Set(g.rooms.map(r => r.id));
      return { ...g, rooms: g.rooms.map(r => {
        if (here.has(r.id)) return r;
        const same = known.filter(k => k.name === r.name && !used.has(k.id));
        return same.length === 1 ? { id: same[0].id, name: r.name } : r;
      }) };
    });
  }

  /** Create a group, or change the one with this id. known: the rooms Roon has now, [{ id, name }]. */
  save({ id, name, rooms }, known) {
    const old = id ? this.list.find(g => g.id === id) : null;
    if (id && !old) throw new RoomsError("That group was deleted.", 404);
    name = name.trim().replace(/\s+/g, " ");
    if (!name) throw new RoomsError("Give the group a name.", 400);
    if (name.length > MAX_NAME) throw new RoomsError("That name is too long.", 400);
    if (this.list.some(g => g !== old && g.name.toLowerCase() === name.toLowerCase())) {
      throw new RoomsError(`You already have a group called ${name}.`, 409);
    }
    // A room that is switched off can stay in a group it was already in.
    const names = new Map([...(old ? old.rooms : []), ...known].map(r => [r.id, r.name]));
    rooms = [...new Set(rooms)];
    if (rooms.length < 2) throw new RoomsError("Tick at least two rooms.", 400);
    if (!rooms.every(r => names.has(r))) throw new RoomsError("One of those rooms is no longer available.", 409);
    const group = { id: old ? old.id : randomUUID(), name, rooms: rooms.map(r => ({ id: r, name: names.get(r) })) };
    this._write(old ? this.list.map(g => (g === old ? group : g)) : [...this.list, group]);
    this.log(`GROUP saved: ${name} = ${group.rooms.map(r => r.name).join(" + ")}`);
    return group;
  }

  remove(id) {
    const old = this.list.find(g => g.id === id);
    if (!old) return;
    this._write(this.list.filter(g => g !== old));
    this.log(`GROUP deleted: ${old.name}`);
  }

  _write(list) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file + ".tmp", JSON.stringify(list, null, 2) + "\n");
    fs.renameSync(this.file + ".tmp", this.file);
    this.list = list;
  }
}

module.exports = { Groups };
