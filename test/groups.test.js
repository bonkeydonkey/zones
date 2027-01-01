"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { Rooms } = require("../rooms");
const { Groups } = require("../groups");
const { createWeb } = require("../web");
const { FakeRoon } = require("./fake-roon");

const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rooms-test-")), "data", "groups.json");
const known = ["k", "l", "b"].map(id => ({ id, name: id.toUpperCase() }));

test("groups survive a restart, and can be changed and deleted", () => {
  const f = file(), g = new Groups(f);
  const { id } = g.save({ name: "  Down  stairs ", rooms: ["k", "l", "k"] }, known);
  assert.deepEqual(new Groups(f).list, [{ id, name: "Down stairs", rooms: [{ id: "k", name: "K" }, { id: "l", name: "L" }] }]);
  g.save({ id, name: "All", rooms: ["k", "l", "b"] }, known);
  assert.deepEqual(new Groups(f).list.map(x => [x.id, x.name, x.rooms.length]), [[id, "All", 3]]);
  g.remove(id);
  assert.deepEqual(new Groups(f).list, []);
});
test("bad groups are refused and nothing is saved", () => {
  const f = file(), g = new Groups(f);
  assert.throws(() => g.save({ name: " ", rooms: ["k", "l"] }, known), { status: 400 });
  assert.throws(() => g.save({ name: "x".repeat(61), rooms: ["k", "l"] }, known), { status: 400 });
  assert.throws(() => g.save({ name: "A", rooms: ["k"] }, known), { status: 400 });
  assert.throws(() => g.save({ name: "A", rooms: ["k", "gone"] }, known), { status: 409 });
  assert.throws(() => g.save({ id: "nope", name: "A", rooms: ["k", "l"] }, known), { status: 404 });
  assert.ok(!fs.existsSync(f));
  g.save({ name: "A", rooms: ["k", "l"] }, known);
  assert.throws(() => g.save({ name: "a", rooms: ["k", "b"] }, known), { status: 409 });
  assert.equal(g.list.length, 1);
});
test("a room that is off stays in its group when the group is changed", () => {
  const g = new Groups(file());
  const { id } = g.save({ name: "A", rooms: ["k", "l"] }, known);
  g.save({ id, name: "B", rooms: ["k", "l"] }, known.filter(r => r.id !== "l"));
  assert.deepEqual(g.list[0].rooms[1], { id: "l", name: "L" });
});
test("an unreadable file is kept, not overwritten", () => {
  const f = file();
  fs.mkdirSync(path.dirname(f));
  fs.writeFileSync(f, "{oops");
  const g = new Groups(f);
  g.save({ name: "A", rooms: ["k", "l"] }, known);
  const aside = fs.readdirSync(path.dirname(f)).find(x => x.includes("broken"));
  assert.equal(fs.readFileSync(path.join(path.dirname(f), aside), "utf8"), "{oops");
});
test("saving through the page's address never touches Roon, and other sites can't", async () => {
  const roon = new FakeRoon([{ rooms: ["k"], title: "A" }, { rooms: ["l"] }]);
  const { server } = createWeb({ rooms: new Rooms(() => roon), groups: new Groups(file()), connection: () => "connected" });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const post = (url, body, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}${url}`, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  const ok = await post("/api/groups", { name: "Both", rooms: ["k", "l"] });
  const { state } = await ok.json();
  assert.equal(state.groups[0].name, "Both");
  assert.equal((await post("/api/groups", { name: "X", rooms: ["k", "l"] }, { Origin: "http://evil.example" })).status, 403);
  assert.equal((await post("/api/groups", { name: 5, rooms: ["k", "l"] })).status, 400);
  assert.equal((await (await post("/api/groups/delete", { id: state.groups[0].id })).json()).state.groups.length, 0);
  assert.deepEqual(roon.calls, []);
  server.closeAllConnections();
  await new Promise(r => server.close(r));
});
test("a room that comes back under a new id is recognised by name, one that is off is kept", () => {
  const g = new Groups(file());
  g.save({ name: "A", rooms: ["k", "l"] }, known);
  const ids = now => g.current(now)[0].rooms.map(r => r.id);
  assert.deepEqual(ids([{ id: "k", name: "K" }]), ["k", "l"]);
  assert.deepEqual(ids([{ id: "k", name: "K" }, { id: "l2", name: "L" }]), ["k", "l2"]);
  assert.deepEqual(ids([{ id: "l2", name: "L" }, { id: "l3", name: "L" }]), ["k", "l"]); // two with that name: don't guess
});
test("album art is passed on from the Core, and nothing else is", async () => {
  const asked = [];
  const core = require("node:http").createServer((req, res) => {
    asked.push(req.url.split("?")[0]);
    const ok = req.url.includes("good");
    res.writeHead(200, { "Content-Type": ok ? "image/jpeg" : "text/html" });
    res.end("x");
  });
  await new Promise(r => core.listen(0, "127.0.0.1", r));
  const roon = new FakeRoon([{ rooms: ["k"], title: "A" }]);
  const { server } = createWeb({ rooms: new Rooms(() => roon), groups: new Groups(file()), connection: () => "connected", core: () => `127.0.0.1:${core.address().port}` });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const get = p => fetch(`http://127.0.0.1:${server.address().port}/api/art/${p}`).then(r => r.status);
  assert.deepEqual([await get("good"), await get("bad"), await get("a%2Fb"), await get("good?x=1")], [200, 404, 404, 404]);
  assert.deepEqual(asked, ["/api/image/good", "/api/image/bad"]);
  for (const s of [server, core]) { s.closeAllConnections(); await new Promise(r => s.close(r)); }
});
test("the page works with a question mark in its address and can be installed as an app", async () => {
  const roon = new FakeRoon([{ rooms: ["k"], title: "A" }, { rooms: ["l"] }]);
  const { server } = createWeb({ rooms: new Rooms(() => roon), groups: new Groups(file()), connection: () => "connected" });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const at = `127.0.0.1:${server.address().port}`, get = p => fetch(`http://${at}${p}`);
  assert.match(await (await get("/?look=plain")).text(), /<title>Zones/);
  const app = await (await get("/manifest.webmanifest")).json();
  for (const i of app.icons) {
    const png = Buffer.from(await (await get(i.src)).arrayBuffer());
    assert.equal(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, i.sizes);
  }
  assert.equal((await get("/../web.js")).status, 404);
  assert.equal((await get("/constructor")).status, 404);
  const post = Origin => fetch(`http://${at}/api/groups`, { method: "POST", headers: { "Content-Type": "application/json", Origin }, body: JSON.stringify({ name: "G" + Origin.length, rooms: ["k", "l"] }) }).then(r => r.status);
  assert.deepEqual([await post(`https://${at}`), await post(`http://${at}`), await post("https://evil.example")], [200, 200, 403]);
  server.closeAllConnections();
  await new Promise(r => server.close(r));
});
