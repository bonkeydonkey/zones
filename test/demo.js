"use strict";
// Runs the real page against the simulated Roon: node test/demo.js, then open port 3999.
const { Rooms } = require("../rooms");
const os = require("node:os"), fs = require("node:fs"), path = require("node:path");
const { Groups } = require("../groups");
const { createWeb } = require("../web");
const { FakeRoon } = require("./fake-roon");
const roon = new FakeRoon([
  { rooms: ["Dining Room", "Lounge"], title: "Blue in Green" }, { rooms: ["Library"] },
  { rooms: ["Studio"], title: "Teardrop", state: "paused" }, { rooms: ["Old Sonos"] }, { rooms: ["TV"] }, { rooms: ["AirPlay 1"] }, { rooms: ["AirPlay 2"] },
], { incompatible: ["Old Sonos", "TV"], apart: [["AirPlay 1", "AirPlay 2"]], volumes: {
  "Dining Room": { type: "number", min: 0, max: 100, value: 22, step: 1, is_muted: false, soft_limit: 24 },
  Studio: { type: "db", min: -80, max: 0, value: -40.5, step: 0.5, is_muted: true },
} });
const rooms = new Rooms(() => roon, { log: console.log });
// Groups saved here go in a throwaway folder, not with the real ones.
const groups = new Groups(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rooms-demo-")), "groups.json"), { log: console.log });
const web = createWeb({ rooms, groups, connection: () => "connected" });
rooms.onfresh = web.broadcast;
roon.onchange = msg => { rooms.updated(msg); web.broadcast(); };
web.server.listen(3999, "127.0.0.1");
// Turn a room off or on, to see what a missing room does: curl localhost:3998/off/Lounge
const gone = {};
require("node:http").createServer((req, res) => {
  const [, what, id] = decodeURIComponent(req.url).split("/");
  roon._do(what, [id], () => {}, () => {
    if (what === "off") { const z = roon.find(id); if (z.outputs.length > 1) roon._leave([id]); gone[id] = roon.find(id); delete roon.real[gone[id].zone_id]; }
    else if (gone[id]) { roon.real[gone[id].zone_id] = gone[id]; delete gone[id]; }
  });
  res.end("ok\n");
}).listen(3998, "127.0.0.1");
