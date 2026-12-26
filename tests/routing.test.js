const assert = require("node:assert/strict");
const test = require("node:test");

const { createRoutingPolicy } = require("../src/helpers/routing");

const group = { id: "group@g.us", announce: false, isCommunityAnnounce: false };

function routes(getDirection) {
  const discordToWhatsApp = new Map([["a", group.id], ["b", group.id]]);
  const routing = createRoutingPolicy({ discordToWhatsApp, getDirection });
  return { discordToWhatsApp, routing };
}

test("both announcement flags protect every destination, even for an admin bridge", () => {
  for (const flags of [{ announce: true }, { isCommunityAnnounce: true }]) {
    const { routing } = routes();
    routing.replaceGroups([{ ...group, ...flags, participants: [{ id: "bridge", admin: "admin" }] }]);
    for (const channel of ["a", "b"]) {
      assert.equal(routing.toDiscord(group.id, channel), true);
      assert.equal(routing.toWhatsApp(group.id, channel), false);
    }
  }
});

test("partial group events preserve other flags and normal groups can reopen", () => {
  const { routing } = routes();
  const allowed = () => routing.toWhatsApp(group.id, "a");
  routing.replaceGroups([{ ...group, restrict: true }]);
  assert.equal(allowed(), true);
  routing.updateGroups([{ id: group.id, announce: true }]);
  routing.updateGroups([{ id: group.id, subject: "renamed" }]);
  assert.equal(allowed(), false);
  routing.updateGroups([{ id: group.id, announce: false }]);
  assert.equal(allowed(), true);
  routing.updateGroups([{ id: group.id, isCommunityAnnounce: true }]);
  routing.updateGroups([{ id: group.id, announce: false }]);
  assert.equal(allowed(), false);
});

test("missing metadata and reconnects block Discord sends until both flags are known", () => {
  const { routing } = routes();
  assert.equal(routing.toDiscord(group.id, "a"), true);
  assert.equal(routing.toWhatsApp(group.id, "a"), false);
  routing.updateGroups([{ id: group.id, announce: false }]);
  assert.equal(routing.toWhatsApp(group.id, "a"), false);
  routing.replaceGroups([group]);
  assert.equal(routing.toWhatsApp(group.id, "a"), true);
  routing.replaceGroups([]);
  assert.equal(routing.toWhatsApp(group.id, "a"), false);
  routing.replaceGroups([group]);
  assert.equal(routing.toWhatsApp(group.id, "a"), true);
});

test("the same policy accepts a direction per pair without bypassing group restrictions", () => {
  const directions = new Map([["a", "whatsapp-to-discord"], ["b", "both"]]);
  const { routing, discordToWhatsApp } = routes((chatId, channelId) => directions.get(channelId));
  routing.replaceGroups([group]);
  const allowed = (channelId) => [
    routing.toDiscord(group.id, channelId),
    routing.toWhatsApp(group.id, channelId),
  ];
  assert.deepEqual(allowed("a"), [true, false]);
  assert.deepEqual(allowed("b"), [true, true]);
  directions.set("b", "discord-to-whatsapp");
  assert.deepEqual(allowed("b"), [false, true]);
  routing.updateGroups([{ id: group.id, announce: true }]);
  assert.deepEqual(allowed("b"), [false, false]);
  assert.deepEqual(allowed("a"), [true, false]);
  discordToWhatsApp.set("a", "other@g.us");
  assert.deepEqual(allowed("a"), [false, false]);
  discordToWhatsApp.delete("b");
  assert.deepEqual(allowed("b"), [false, false]);
});

test("a fresh lookup catches a missing admin-only event and shares concurrent requests", async () => {
  const discordToWhatsApp = new Map([["a", group.id], ["b", group.id]]);
  let calls = 0;
  const routing = createRoutingPolicy({
    discordToWhatsApp,
    fetchGroup: async (id) => ({ ...group, id, announce: ++calls === 1 }),
  });
  routing.replaceGroups([group]);
  await Promise.all([routing.refreshGroup(group.id), routing.refreshGroup(group.id)]);
  assert.equal(calls, 1);
  assert.equal(routing.toWhatsApp(group.id, "a"), false);
  assert.equal(routing.toWhatsApp(group.id, "b"), false);
  assert.equal(routing.toDiscord(group.id, "b"), true);
  await routing.refreshGroup(group.id);
  assert.equal(routing.toWhatsApp(group.id, "a"), true);
});

test("a failed or incomplete permission lookup cannot reuse an old allowance", async () => {
  const discordToWhatsApp = new Map([["a", group.id]]);
  for (const fetchGroup of [
    async () => { throw new Error("offline"); },
    async () => ({ id: group.id, announce: false }),
    async () => ({ ...group, id: "other@g.us" }),
  ]) {
    const routing = createRoutingPolicy({ discordToWhatsApp, fetchGroup });
    routing.replaceGroups([group]);
    await routing.refreshGroup(group.id);
    assert.equal(routing.toWhatsApp(group.id, "a"), false);
  }
});

test("a partial group event cannot hide an admin-only lookup result", async () => {
  const lookup = Promise.withResolvers();
  const routing = createRoutingPolicy({
    discordToWhatsApp: new Map([["a", group.id]]),
    fetchGroup: () => lookup.promise,
  });
  routing.replaceGroups([group]);
  const checking = routing.refreshGroup(group.id);
  routing.updateGroups([{ id: group.id, isCommunityAnnounce: false }]);
  lookup.resolve({ ...group, announce: true });
  await checking;
  assert.equal(routing.toWhatsApp(group.id, "a"), false);
});

test("a slow lookup cannot undo a new restriction or restore a disconnected session", async () => {
  for (const disconnect of [true, false]) {
    const deferred = Promise.withResolvers();
    const routing = createRoutingPolicy({
      discordToWhatsApp: new Map([["a", group.id]]),
      fetchGroup: () => deferred.promise,
    });
    routing.replaceGroups([group]);
    const lookup = routing.refreshGroup(group.id);
    if (disconnect) routing.replaceGroups([]);
    else routing.updateGroups([{ id: group.id, announce: true }]);
    deferred.resolve(group);
    await lookup;
    assert.equal(routing.toWhatsApp(group.id, "a"), false);
  }
});

test("contacts respect channel direction without group metadata requests", async (t) => {
  const chatId = "12345@lid";
  const fetchGroup = t.mock.fn();
  const routing = createRoutingPolicy({
    discordToWhatsApp: new Map([["a", chatId], ["b", chatId]]),
    getDirection: (_, id) => id === "a" ? "whatsapp-to-discord" : "both",
    fetchGroup,
  });
  await routing.refreshGroup(chatId);
  assert.equal(fetchGroup.mock.callCount(), 0);
  assert.equal(routing.toWhatsApp(chatId, "a"), false);
  assert.equal(routing.toWhatsApp(chatId, "b"), true);
});
