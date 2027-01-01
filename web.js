"use strict";
// Serves the page and album art, streams live state to it, and accepts room changes and saved groups.
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { CONTROLS } = require("./rooms");

const PUBLIC = path.join(__dirname, "public");
const FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  // These let a phone install the page as an app.
  "/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json"],
  "/icon.svg": ["icon.svg", "image/svg+xml"],
  "/icon-192.png": ["icon-192.png", "image/png"],
  "/icon-512.png": ["icon-512.png", "image/png"],
};

// Home network, this machine, and Tailscale (100.64.0.0/10). Nothing else gets in.
const allowed = new net.BlockList();
allowed.addSubnet("127.0.0.0", 8);
allowed.addSubnet("10.0.0.0", 8);
allowed.addSubnet("172.16.0.0", 12);
allowed.addSubnet("192.168.0.0", 16);
allowed.addSubnet("100.64.0.0", 10);

function readJson(req) {
  return new Promise((resolve, reject) => {
    let text = "";
    req.setEncoding("utf8");
    req.on("data", d => { text += d; if (text.length > 20000) { reject(new Error("too large")); req.destroy(); } });
    req.on("end", () => { try { resolve(JSON.parse(text)); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}

const isIds = v => Array.isArray(v) && v.length < 200 && v.every(x => typeof x === "string");

function createWeb({ rooms, groups, connection, core = () => null, log = () => {} }) {
  const clients = new Set();
  let last = "";
  const state = () => { const now = rooms.snapshot(); return { connection: connection(), ...now, groups: groups.current(now.rooms) }; };

  function broadcast() {
    const text = JSON.stringify(state());
    if (text === last) return;
    last = text;
    for (const res of clients) res.write(`data: ${text}\n\n`);
  }

  const actions = {
    "/api/rooms": {
      valid: b => isIds(b.seen) && isIds(b.want),
      run: async b => ({ lead: (await rooms.move(b.seen, b.want)).lead }),
    },
    "/api/control": {
      valid: b => isIds(b.seen) && b.seen.length > 0 && CONTROLS.includes(b.what),
      run: async b => { await rooms.control(b.seen, b.what); broadcast(); },
    },
    "/api/volume": {
      valid: b => typeof b.id === "string" && (b.dir === 1 || b.dir === -1),
      run: async b => { await rooms.volume(b.id, b.dir); broadcast(); },
    },
    "/api/lock": {
      valid: b => typeof b.id === "string" && typeof b.locked === "boolean",
      run: async b => { try { await rooms.lock(b.id, b.locked); } finally { broadcast(); } },
    },
    "/api/groups": {
      valid: b => isIds(b.rooms) && typeof b.name === "string" && (b.id === undefined || typeof b.id === "string"),
      run: b => { groups.save(b, rooms.snapshot().rooms); broadcast(); },
    },
    "/api/groups/delete": {
      valid: b => typeof b.id === "string",
      run: b => { groups.remove(b.id); broadcast(); },
    },
  };

  const server = http.createServer(async (req, res) => {
    const json = (code, body) => {
      res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    if (!allowed.check(req.socket.remoteAddress || "")) return json(403, { error: "Home network only." });

    const url = req.url.split("?")[0];
    if (req.method === "GET" && Object.hasOwn(FILES, url)) {
      const [name, type] = FILES[url];
      res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" });
      return res.end(fs.readFileSync(path.join(PUBLIC, name)));
    }
    if (req.method === "GET" && req.url === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
      res.write(`data: ${JSON.stringify(state())}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }
    // Album art comes from the Core, by way of this server so phones only ever talk to it.
    const art = req.method === "GET" && /^\/api\/art\/([\w-]{1,100})$/.exec(req.url);
    if (art) {
      try {
        if (!core()) throw new Error("not connected");
        const got = await fetch(`http://${core()}/api/image/${art[1]}?scale=fill&width=400&height=400&format=image/jpeg`, { signal: AbortSignal.timeout(8000), redirect: "error" });
        if (!got.ok || got.headers.get("content-type") !== "image/jpeg") throw new Error(`Roon replied ${got.status}`);
        const body = Buffer.from(await got.arrayBuffer());
        res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=604800, immutable", "X-Content-Type-Options": "nosniff" });
        return res.end(body);
      } catch (e) {
        log(`ART ${art[1]}: ${e.message}`);
        return json(404, { error: "No picture." });
      }
    }
    if (req.method === "POST" && actions[req.url]) {
      // Stops other websites open in a browser at home from driving the speakers.
      const origin = req.headers.origin;
      // https is for when Tailscale sits in front and adds it.
      if ((origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) ||
          !/^application\/json\b/.test(req.headers["content-type"] || "")) return json(403, { error: "Not allowed." });
      let body;
      try { body = await readJson(req); } catch { return json(400, { error: "Bad request." }); }
      if (!body || !actions[req.url].valid(body)) return json(400, { error: "Bad request." });
      try {
        const result = await actions[req.url].run(body);
        return json(200, { ...result, state: state() });
      } catch (e) {
        if (!e.status) console.error(e);
        else log(`REFUSED ${req.url}: ${e.message}`);
        return json(e.status || 500, { error: e.status ? e.message : "Something went wrong.", state: state() });
      }
    }
    json(404, { error: "Not found." });
  });

  // Keeps idle phones connected, and lets the page notice a dead link.
  const beat = setInterval(() => { for (const res of clients) res.write("event: beat\ndata: 1\n\n"); }, 15000);
  server.on("close", () => clearInterval(beat));
  return { server, broadcast };
}

module.exports = { createWeb };
