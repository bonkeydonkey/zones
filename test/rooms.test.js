"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { Rooms } = require("../rooms");
const { FakeRoon } = require("./fake-roon");

function setup(groups, opts) {
  const roon = new FakeRoon(groups, opts);
  const rooms = new Rooms(() => roon, { stepTimeout: 200, poll: 5 });
  roon.onchange = msg => rooms.updated(msg);
  // What Roon really has, leaving out tracks left paused in rooms that moved on.
  const playing = () => Object.fromEntries(roon.streams().filter(s => s.state === "playing" || !roon.streams().some(o => o.state === "playing")).map(s => [s.title, [[...s.rooms].sort().join(), s.state].join(" ")]));
  return { roon, rooms, playing };
}
const idle = (...ids) => ids.map(id => ({ rooms: [id] }));
const A = (...rooms) => ({ rooms, title: "A" });

test("ticking a room shares the stream", async () => {
  const s = setup([A("k"), ...idle("o")]);
  await s.rooms.move(["k"], ["k", "o"]);
  assert.deepEqual(s.roon.calls, [["group", ["k", "o"]]]);
  assert.deepEqual(s.playing(), { A: "k,o playing" });
});
test("unticking a follower leaves the lead alone", async () => {
  const s = setup([A("k", "o")]);
  await s.rooms.move(["k", "o"], ["k"]);
  assert.deepEqual(s.roon.calls, [["ungroup", ["o"]]]);
  assert.deepEqual(s.playing(), { A: "k playing" });
});
test("swapping one room for another is a single transfer", async () => {
  const s = setup([A("k"), ...idle("o")]);
  const r = await s.rooms.move(["k"], ["o"]);
  assert.deepEqual(s.roon.calls, [["transfer", "k", "o"]]);
  assert.equal(r.lead, "o");
  assert.deepEqual(s.playing(), { A: "o playing" });
});
test("every start and end combination of four rooms keeps the music", async () => {
  const all = ["a", "b", "c", "d"];
  const subsets = [...Array(15)].map((_, i) => all.filter((_, b) => (i + 1) & (1 << b)));
  for (const from of subsets) for (const lead of from) for (const want of subsets) {
    const start = [lead, ...from.filter(x => x !== lead)];
    const s = setup([A(...start), ...idle(...all.filter(x => !from.includes(x)))]);
    await s.rooms.move(start, want);
    assert.deepEqual(s.playing(), { A: want.join() + " playing" }, `${start} to ${want}`);
  }
});
test("borrowing the lead room of another group leaves that group playing", async () => {
  const s = setup([A("k"), { rooms: ["x", "y", "z"], title: "B" }]);
  await s.rooms.move(["k"], ["k", "x"]);
  assert.deepEqual(s.playing(), { A: "k,x playing", B: "y,z playing" });
});
test("playback that pauses during a transfer is resumed", async () => {
  const s = setup([A("k"), ...idle("o")], { pauseOnTransfer: true });
  await s.rooms.move(["k"], ["o"]);
  assert.deepEqual(s.playing(), { A: "o playing" });
});
test("a paused stream stays paused", async () => {
  const s = setup([{ ...A("k"), state: "paused" }, ...idle("o")]);
  await s.rooms.move(["k"], ["o"]);
  assert.equal(s.roon.find("o").now_playing.three_line.line1, "A");
  assert.ok(s.roon.streams().every(x => x.state === "paused"));
  assert.ok(!s.roon.calls.some(c => c[0] === "control"));
});
test("bad requests change nothing", async () => {
  const s = setup([A("k"), ...idle("o", "sonos")], { incompatible: ["sonos"] });
  await assert.rejects(s.rooms.move(["k"], []), { status: 400 });
  await assert.rejects(s.rooms.move(["k", "o"], ["k"]), { status: 409 });
  await assert.rejects(s.rooms.move(["k"], ["k", "sonos"]), { status: 400 });
  assert.deepEqual(s.roon.calls, []);
});
test("a transfer that Roon accepts but doesn't do is reported", async () => {
  const s = setup([A("k", "b", "l")], { ignoreTransfer: true });
  await assert.rejects(s.rooms.move(["k", "b", "l"], ["b", "l"]), /didn't move the music/);
});
test("the page's view catches up when Roon announces zones as stopped", async () => {
  const s = setup([A("k", "b")]);
  s.roon.ungroup_outputs(["b"], () => {});
  await new Promise(r => setTimeout(r, 100));
  assert.equal(s.rooms.zoneOf("k").state, "playing");
});
test("play and pause act on the chosen stream only, and repeats do nothing", async () => {
  const s = setup([A("k", "o"), { rooms: ["x"], title: "B", state: "paused" }]);
  await s.rooms.control(["k", "o"], "pause");
  await s.rooms.control(["k", "o"], "pause");
  assert.deepEqual(s.roon.calls, [["control", "k", "pause"]]);
  await s.rooms.control(["k", "o"], "play");
  await s.rooms.control(["k", "o"], "next");
  assert.deepEqual(s.roon.calls.slice(1), [["control", "k", "play"], ["control", "k", "next"]]);
  assert.equal(s.roon.find("x").state, "paused");
  await assert.rejects(s.rooms.control(["k"], "pause"), { status: 409 });
});
test("volume moves one step, stops at Roon's limits, and unmutes before rising", async () => {
  const volumes = {
    k: { type: "number", min: 0, max: 100, value: 23, step: 1, is_muted: false, soft_limit: 24 },
    m: { type: "db", min: -80, max: 0, value: -40, step: 0.5, is_muted: true },
    i: { type: "incremental" },
  };
  const s = setup([A("k", "m", "i", "f")], { volumes });
  await s.rooms.volume("k", 1);
  await s.rooms.volume("k", 1);
  assert.equal(volumes.k.value, 24);
  await s.rooms.volume("m", 1);
  assert.deepEqual([volumes.m.value, volumes.m.is_muted], [-40, false]);
  await s.rooms.volume("m", 1);
  assert.equal(volumes.m.value, -39.5);
  await s.rooms.volume("i", -1);
  assert.deepEqual(s.roon.calls.at(-1), ["volume", "i", "relative", -1]);
  await assert.rejects(s.rooms.volume("f", 1), { status: 400 });
  volumes.k.value = 0;
  await s.rooms.volume("k", -1);
  assert.equal(volumes.k.value, 0);
});
test("rooms the music has left are separated from each other", async () => {
  for (const want of [["d"], ["c"], ["c", "d"]]) {
    const s = setup([A("a", "b", "c"), ...idle("d")]);
    await s.rooms.move(["a", "b", "c"], want);
    for (const id of ["a", "b", "c"]) if (!want.includes(id)) assert.equal(s.roon.find(id).outputs.length, 1, `${id} after moving to ${want}`);
  }
});
test("a copy left behind by a move is hidden until it's played again", async () => {
  const s = setup([A("k"), { rooms: ["o"], title: "B", state: "paused" }, { rooms: ["p"], title: "C", state: "paused" }]);
  const shown = () => s.rooms.snapshot().streams.map(x => `${x.title} ${x.rooms}`);
  await s.rooms.move(["k"], ["o"]);
  assert.deepEqual(shown(), ["A o", "C p"]);
  await s.rooms.control(["o"], "pause");
  assert.deepEqual(shown(), ["A o", "C p"]); // what played last comes first
  await s.rooms.move(["o"], ["k"]);          // moving back: the copy is the real one again
  assert.deepEqual(shown(), ["A k", "C p"]);
  s.rooms.own.o.leftover -= 6000;
  for (const h of Object.values(s.rooms.heard)) h.at -= 6000; // long enough not to look like a move
  await s.rooms.control(["o"], "play");
  assert.deepEqual(shown(), ["A o", "A k", "C p"]);
});
test("a room that does get its own music back shows it", async () => {
  const s = setup([A("k"), { rooms: ["o"], title: "B", state: "paused" }], { keepsOwn: true });
  await s.rooms.move(["k"], ["k", "o"]);
  await s.rooms.move(["k", "o"], ["k"]);
  assert.deepEqual(s.rooms.snapshot().streams.map(x => x.title + " " + x.rooms), ["A k", "B o"]);
});
test("leaving, rejoining and leaving again never lists the copy, nor does a slow sender", async () => {
  const s = setup([A("k"), ...idle("o", "p")], { lag: 40 });
  const shown = async () => { await new Promise(r => setTimeout(r, 60)); await s.rooms.refresh(); return s.rooms.snapshot().streams.map(x => x.title + " " + x.rooms); };
  for (let i = 0; i < 2; i++) {
    await s.rooms.move(["k"], ["k", "o"]);
    await s.rooms.move(["k", "o"], ["k"]);
    assert.deepEqual(await shown(), ["A k"]);
  }
  await s.rooms.move(["k"], ["k", "o"]);
  await s.rooms.move(["k", "o"], ["p"]);
  assert.deepEqual(await shown(), ["A p"]);
});
test("a new zone shows up by itself and is logged, as are changes made in Roon", async () => {
  const roon = new FakeRoon([A("k")]), lines = [];
  const rooms = new Rooms(() => roon, { settle: 20, log: l => lines.push(l) });
  roon.onchange = msg => rooms.updated(msg);
  let drawn = 0;
  rooms.onfresh = () => drawn++;
  rooms.updated({ zones: [] });
  await new Promise(r => setTimeout(r, 60));
  roon.ids.push("new");
  roon._do("added", [], () => {}, () => roon._add(["new"], "N", "playing"));
  await new Promise(r => setTimeout(r, 100));
  assert.ok(drawn >= 2);
  assert.deepEqual(rooms.snapshot().rooms.map(r => r.id), ["k", "new"]);
  assert.deepEqual(lines, ["NOW [k: playing, A]", "ROOM appeared: new", "NOW [k: playing, A] [new: playing, N]"]);
});
test("music can move to and from a room that can't join groups", async () => {
  const s = setup([A("k", "o"), ...idle("sonos")], { incompatible: ["sonos"] });
  await s.rooms.move(["k", "o"], ["sonos"]);
  assert.deepEqual(s.playing(), { A: "sonos playing" });
  await s.rooms.move(["sonos"], ["k", "o"]);
  assert.deepEqual(s.playing(), { A: "k,o playing" });
});
test("a copy of the group's music in a room that left isn't listed as its own", async () => {
  const s = setup([A("k"), ...idle("o"), { rooms: ["p"], title: "P", state: "paused" }]);
  await s.rooms.move(["k"], ["k", "o", "p"]);
  await s.rooms.move(["k", "o", "p"], ["k"]);
  assert.deepEqual(s.rooms.snapshot().streams.map(x => x.title + " " + x.rooms), ["A k"]);
});
test("rooms that look empty for a moment after a change are still understood", async () => {
  const s = setup([{ ...A("k"), state: "paused" }, ...idle("o"), { rooms: ["p"], title: "P", state: "paused" }], { lag: 40 });
  const shown = () => s.rooms.snapshot().streams.map(x => x.title + " " + x.rooms);
  await s.rooms.move(["k"], ["k", "o"]);
  assert.deepEqual(shown(), ["A k,o", "P p"]);
  await s.rooms.move(["k", "o"], ["k"]);
  assert.ok(shown().includes("A k")); // at once, not when Roon catches up
  await new Promise(r => setTimeout(r, 60));
  await s.rooms.refresh();
  assert.deepEqual(shown(), ["A k", "P p"]);
});
