"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { Rooms } = require("../rooms"), { Locks } = require("../locks"), { FakeRoon } = require("./fake-roon");

const V = () => ({ type: "number", min: 0, max: 100, value: 20, step: 1, is_muted: false });
function setup(groups, locked, opts) {
  const roon = new FakeRoon(groups, opts), rooms = new Rooms(() => roon, { stepTimeout: 200, poll: 5 });
  roon.onchange = msg => rooms.updated(msg);
  for (const id of locked) rooms.locks.set({ id, name: id }, true, []);
  return { roon, rooms };
}
/** Every call that could make a locked room do something. */
const reached = (roon, id) => roon.calls.filter(([what, a, b]) =>
  (what === "group" && a.includes(id)) || (what === "transfer" && b === id) || (what === "volume" && a === id) || (what === "mute" && a === id) || (what === "control" && a === id && b !== "pause"));

test("no move, from any start to any end, sends anything to a locked room", async () => {
  const all = ["a", "b", "c", "L"];
  const sets = [...Array(15)].map((_, i) => all.filter((_, b) => (i + 1) & (1 << b)));
  const jobs = [];
  for (const state of ["playing", "paused"]) for (const from of sets) for (const lead of from) for (const want of sets) jobs.push(async () => {
    const start = [lead, ...from.filter(x => x !== lead)], others = all.filter(x => !from.includes(x));
    // The rooms not in this stream play something else together, as Roon's own app could have set up.
    const s = setup([{ rooms: start, title: "A", state }, ...(others.length ? [{ rooms: others, title: "B" }] : [])], ["L"]);
    const label = `${state} ${start} to ${want}, others ${others}`;
    const same = start.length === want.length && want.every(x => start.includes(x));
    const refused = !same && (want.includes("L") || start.join() === "L");
    const result = await s.rooms.move(start, want).then(() => "", e => e.message);
    assert.equal(result, refused ? "L is locked." : "", label);
    if (refused) assert.deepEqual(s.roon.calls, [], label);
    assert.deepEqual(reached(s.roon, "L"), [], label);
    if (!refused) assert.ok(s.roon.streams().some(x => x.title === "A" && x.state === state && [...x.rooms].sort().join() === [...want].sort().join()), label);
  });
  await Promise.all(jobs.map(j => j()));
});

test("locking a room in a group takes it out and the rest play on", async () => {
  for (const order of [["k", "L", "o"], ["L", "k", "o"]]) {
    const s = setup([{ rooms: order, title: "A" }], []);
    await s.rooms.lock("L", true);
    assert.deepEqual(s.roon.streams().filter(x => x.state === "playing").map(x => [x.title, [...x.rooms].sort().join()]), [["A", "k,o"]]);
    assert.deepEqual(reached(s.roon, "L"), []);
    assert.equal(s.rooms.snapshot().rooms.find(r => r.id === "L").locked, true);
  }
});
test("a room playing alone plays on when locked, and only pause still works", async () => {
  const s = setup([{ rooms: ["L"], title: "A" }, { rooms: ["k"] }], [], { volumes: { L: V() } });
  await s.rooms.lock("L", true);
  assert.deepEqual(s.roon.calls, []);
  assert.deepEqual(s.rooms.snapshot().streams[0].can, { play: false, pause: true, previous: false, next: false });
  await assert.rejects(s.rooms.control(["L"], "next"), { message: "L is locked.", status: 409 });
  await assert.rejects(s.rooms.volume("L", 1), { message: "L is locked." });
  await assert.rejects(s.rooms.volume("L", -1), { message: "L is locked." });
  await s.rooms.control(["L"], "pause");
  await assert.rejects(s.rooms.control(["L"], "play"), { message: "L is locked." });
  await s.rooms.lock("L", false);
  await s.rooms.control(["L"], "play");
  assert.equal(s.roon.find("L").state, "playing");
});
test("play can't reach a locked room through a group made in Roon", async () => {
  const s = setup([{ rooms: ["k", "L"], title: "A", state: "paused" }], ["L"]);
  await assert.rejects(s.rooms.control(["k", "L"], "play"), { message: "L is locked." });
  await s.rooms.move(["k", "L"], ["k"]);
  await s.rooms.control(["k"], "play");
  assert.equal(s.roon.find("L").state, "paused");
});
test("a lock waits for a move in progress, then takes the room out", async () => {
  const s = setup([{ rooms: ["k"], title: "A" }, { rooms: ["L"] }], []);
  await Promise.all([s.rooms.move(["k"], ["k", "L"]), s.rooms.lock("L", true)]);
  assert.deepEqual(s.roon.find("k").outputs.map(o => o.output_id), ["k"]);
  assert.equal(s.roon.find("k").state, "playing");
});
test("locks survive a restart, a new id, and a room being away", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "locks-")), "locks.json");
  const TV = { id: "1", name: "Cinema" }, K = { id: "2", name: "Patio" };
  new Locks(file).set(TV, true, [TV, K]);
  const l = new Locks(file);
  assert.deepEqual([...l.among([TV, K])], ["1"]);
  assert.deepEqual([...l.among([K])], []);
  const back = { id: "9", name: "Cinema" };
  assert.deepEqual([...l.among([K, back])], ["9"]);
  l.set(back, false, [K, back]);
  assert.deepEqual([...new Locks(file).among([TV, back])], []);
  fs.writeFileSync(file, "nonsense");
  assert.deepEqual(new Locks(file).list, []);
  assert.equal(fs.readdirSync(path.dirname(file)).length, 1);
});
