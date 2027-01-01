"use strict";
// Rooms this app must keep its hands off, kept in a small JSON file so every
// device and every restart sees the same locks. rooms.js does the enforcing.
const fs = require("node:fs");
const path = require("node:path");

class Locks {
  /** Without a file, the locks last only as long as the program. */
  constructor(file = null, { log = () => {} } = {}) {
    this.file = file;
    this.list = []; // [{ id, name }]
    let text;
    try { if (file) text = fs.readFileSync(file, "utf8"); } catch (e) { if (e.code !== "ENOENT") throw e; }
    if (text === undefined) return;
    try {
      const list = JSON.parse(text);
      if (!Array.isArray(list) || !list.every(l => l && l.id && l.name)) throw new Error("unexpected contents");
      this.list = list;
    } catch (e) {
      const aside = `${file}.broken-${Date.now()}`;
      fs.renameSync(file, aside);
      log(`Couldn't read the locked rooms (${e.message}), so nothing is locked. Kept the file as ${aside}`);
    }
  }

  /** The ids locked among the rooms Roon has now. One that came back under a new id is known by its name. */
  among(known) {
    const here = new Set(known.map(r => r.id));
    return new Set(known.filter(r => this.list.some(l => l.id === r.id || (l.name === r.name && !here.has(l.id)))).map(r => r.id));
  }

  set(room, locked, known) {
    const here = new Set(known.map(r => r.id));
    const list = this.list.filter(l => l.id !== room.id && (l.name !== room.name || here.has(l.id)));
    if (locked) list.push({ id: room.id, name: room.name });
    if (this.file) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file + ".tmp", JSON.stringify(list, null, 2) + "\n");
      fs.renameSync(this.file + ".tmp", this.file);
    }
    this.list = list;
  }
}

module.exports = { Locks };
