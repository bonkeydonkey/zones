"use strict";
const fs = require("node:fs");
const path = require("node:path");
const RoonApi = require("node-roon-api");
const RoonApiTransport = require("node-roon-api-transport");
const { Rooms } = require("./rooms");
const { Groups } = require("./groups");
const { Locks } = require("./locks");
const { createWeb } = require("./web");

const PORT = Number(process.env.PORT) || 3001;
const DATA = process.env.DATA_DIR || path.join(__dirname, "data");
const STATE_FILE = path.join(DATA, "roon-state.json"); // holds Roon's approval token

fs.mkdirSync(DATA, { recursive: true });

const log = (...a) => console.log(...a);
let transport = null;
let coreAddress = null; // host:port, for album art
let connection = "searching"; // searching | connected

// What each room last played, so a restart doesn't forget it.
const MEMORY_FILE = path.join(DATA, "memory.json");
let memory = {}, saved = "";
try { memory = JSON.parse(fs.readFileSync(MEMORY_FILE, "utf8")) || {}; } catch {}
function saveMemory() {
  const text = JSON.stringify(memory);
  if (text === saved) return;
  try {
    fs.writeFileSync(MEMORY_FILE + ".tmp", text);
    fs.renameSync(MEMORY_FILE + ".tmp", MEMORY_FILE);
    saved = text;
  } catch (e) { log(`Couldn't save what rooms last played: ${e.message}`); }
}
setInterval(saveMemory, 60000).unref();
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => { saveMemory(); process.exit(0); });

const locks = new Locks(path.join(DATA, "locks.json"), { log });
const rooms = new Rooms(() => transport, { log, memory, locks });
const groups = new Groups(path.join(DATA, "groups.json"), { log });
const { server, broadcast } = createWeb({ rooms, groups, connection: () => connection, core: () => coreAddress, log });
rooms.onfresh = broadcast;

const roon = new RoonApi({
  extension_id: "io.github.bonkeydonkey.zones",
  display_name: "Zones",
  display_version: "1.0.0",
  publisher: "bonkeydonkey",
  email: "none@example.invalid",
  log_level: "none",
  get_persisted_state() {
    try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch { return {}; }
  },
  set_persisted_state(state) {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE + ".tmp", JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(STATE_FILE + ".tmp", STATE_FILE);
  },
  core_paired(core) {
    log(`Connected to ${core.display_name} ${core.display_version}`);
    const t = core.services.RoonApiTransport;
    coreAddress = `${core.moo.transport.host}:${core.moo.transport.port}`;
    t.subscribe_zones((response, msg) => {
      if (response === "Subscribed") { transport = t; connection = "connected"; }
      if (response === "Subscribed" || response === "Changed") { rooms.updated(msg); broadcast(); }
    });
  },
  core_unpaired() {
    log("Lost the Roon Core");
    transport = coreAddress = null;
    connection = "searching";
    broadcast();
  },
  moo_onerror(moo) {
    // The library never retries a Core whose connection failed before opening
    // (such as one still booting), because it keeps the dead entry. Drop it.
    for (const [id, m] of Object.entries(roon._sood_conns || {})) if (m === moo) delete roon._sood_conns[id];
  },
});

roon.init_services({ required_services: [RoonApiTransport] });
roon.start_discovery();

server.listen(PORT, "0.0.0.0", () => log(`Page ready on port ${PORT}`));
