"use strict";
// The page gives each piece of music a card by its key. These check that the key
// follows the music, whatever route it takes, and that nothing else appears meanwhile.
const test = require("node:test"), assert = require("node:assert/strict");
const { Rooms } = require("../rooms"), { FakeRoon } = require("./fake-roon");

const wait = ms => new Promise(r => setTimeout(r, ms));
function setup(groups, opts) {
  const roon = new FakeRoon(groups, opts), rooms = new Rooms(() => roon, { stepTimeout: 300, poll: 5, settle: 30 });
  const seen = []; // everything any device would have been shown
  const look = () => seen.push(rooms.snapshot().streams.map(x => ({ key: x.key, title: x.title, rooms: [...x.rooms].sort().join() })));
  rooms.onfresh = look;
  roon.onchange = msg => { rooms.updated(msg); look(); };
  return { roon, rooms, seen, look, key: t => (rooms.snapshot().streams.find(x => x.title === t) || {}).key };
}
const all = ["a", "b", "c", "d"], sets = [...Array(15)].map((_, i) => all.filter((_, b) => (i + 1) & (1 << b)));

test("every move keeps the music's key, and no second card flashes up", async () => {
  const jobs = [];
  for (const state of ["playing", "paused"]) for (const lag of [0, 25]) for (const from of sets) for (const lead of from) for (const want of sets) {
    if (lag && from.length + want.length > 5) continue;
    jobs.push(async () => {
      const start = [lead, ...from.filter(x => x !== lead)];
      const s = setup([{ rooms: start, title: "A", state }, { rooms: ["x"], title: "B" }, ...all.filter(x => !from.includes(x)).map(id => ({ rooms: [id] }))], { lag });
      await s.rooms.refresh();
      const A = s.key("A"), B = s.key("B"), label = `${state} ${start} to ${want} lag ${lag}`;
      assert.ok(A && B && A !== B);
      await s.rooms.move(start, want);
      s.look();
      await wait(90);
      s.look();
      for (const list of s.seen) assert.deepEqual(list.map(x => x.key).sort(), [A, B].sort(), label + " " + JSON.stringify(list));
      assert.equal(s.seen.at(-1).find(x => x.key === A).rooms, [...want].sort().join(), label);
    });
  }
  for (let i = 0; i < jobs.length; i += 60) await Promise.all(jobs.slice(i, i + 60).map(j => j()));
});

test("a long walk through rooms, including a copy that began there, keeps one card", async () => {
  // 18:30 on 1 January: a room that had started the music itself left with a copy, which was listed as a second stream.
  const s = setup([{ rooms: ["a"], title: "A" }, { rooms: ["b"] }, { rooms: ["c"] }, { rooms: ["tv"] }], { incompatible: ["tv"] });
  await s.rooms.refresh();
  const A = s.key("A");
  let at = ["a"];
  for (const want of [["a", "b"], ["b"], ["b", "a"], ["b"], ["tv"], ["a", "b", "c"], ["c"], ["c", "a"], ["a"], ["tv"], ["b"]]) {
    await s.rooms.move(at, want);
    at = s.rooms.snapshot().streams[0].rooms;
  }
  await wait(60);
  s.look();
  for (const list of s.seen) assert.deepEqual(list.map(x => x.key), [A], JSON.stringify(list));
});

test("two streams stay two, even when one takes a room from the other", async () => {
  const s = setup([{ rooms: ["a", "b"], title: "A" }, { rooms: ["c", "d"], title: "B" }]);
  await s.rooms.refresh();
  const A = s.key("A"), B = s.key("B");
  await s.rooms.move(["a", "b"], ["a", "c"]); // takes B's lead room
  await wait(60);
  assert.deepEqual([s.key("A"), s.key("B")], [A, B]);
  await s.rooms.move(["a", "c"], ["b"]);
  await wait(60);
  assert.deepEqual([s.key("A"), s.key("B")], [A, B]);
  assert.deepEqual(s.rooms.snapshot().streams.length, 2);
});

test("moves made in Roon's own app keep the card too", async () => {
  const s = setup([{ rooms: ["a", "b"], title: "A" }, { rooms: ["c"], title: "B", state: "paused" }, { rooms: ["d"] }]);
  const roon = (...args) => new Promise(r => s.roon[args[0]](...args.slice(1), r)).then(() => wait(60));
  await s.rooms.refresh();
  const A = s.key("A"), B = s.key("B");
  await roon("ungroup_outputs", ["b"]);
  await roon("transfer_zone", "a", "d");
  await roon("group_outputs", ["d", "b"]);
  assert.equal(s.key("A"), A);
  assert.deepEqual(s.rooms.snapshot().streams.map(x => [x.key, [...x.rooms].sort().join()]), [[A, "b,d"], [B, "c"]]);
});

test("the same song started separately in two rooms is two cards", async () => {
  const s = setup([{ rooms: ["a"], title: "A" }, { rooms: ["b"], title: "A" }]);
  await s.rooms.refresh();
  assert.equal(new Set(s.rooms.snapshot().streams.map(x => x.key)).size, 2);
});
