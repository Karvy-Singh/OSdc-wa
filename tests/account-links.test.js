const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { openAccountLinks } = require("../src/helpers/account-links");
const { createLinkCommands, isLinkCommand } = require("../src/helpers/link-command");

const ALICE = { id: "111111111111111111", displayName: "Alice" };
const BOB = { id: "222222222222222222", displayName: "Bob" };
const PHONE = "15551234567@s.whatsapp.net";
const LID = "999888777@lid";

function setup(t, contents) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "osdc-links-"));
  t.after(() => fs.rmSync(directory, { force: true, recursive: true }));
  const file = path.join(directory, "private", "links.json");
  if (contents !== undefined) {
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, contents);
  }
  return file;
}

function commands(t) {
  const file = setup(t);
  const accountLinks = openAccountLinks(file);
  const clock = { now: 0 };
  const linkCommands = createLinkCommands({
    accountLinks,
    discordGuildId: "guild-a",
    now: () => clock.now,
  });
  let messages = 0;
  const { handleWhatsAppMessage } = linkCommands;
  linkCommands.handleWhatsAppMessage = (text, senderJids, id = `message-${messages++}`) =>
    handleWhatsAppMessage(text, senderJids, id);
  async function use(commandName, user = ALICE, overrides = {}) {
    const replies = [];
    await linkCommands.handleInteraction({
      isChatInputCommand: () => true,
      guildId: "guild-a",
      commandName,
      user,
      reply: async (reply) => replies.push(reply),
      ...overrides,
    });
    return replies[0];
  }
  const code = async (user) => (await use("link", user)).content.match(/!link (\w+)/)[1];
  return { accountLinks, clock, code, file, linkCommands, use };
}

test("links survive a restart and each account has one link", (t) => {
  const file = setup(t);
  const links = openAccountLinks(file);
  links.link(ALICE.id, [LID, PHONE]);
  assert.deepEqual(openAccountLinks(file).get(ALICE.id), [LID, PHONE]);
  for (const jid of [LID, PHONE, "999888777:3@lid"]) assert.equal(links.findDiscordId(jid), ALICE.id);
  for (const jid of ["1@lid", undefined]) assert.equal(links.findDiscordId(jid), undefined);

  // The same WhatsApp account moves to Bob, even if only one of its JIDs is known.
  links.link(BOB.id, [PHONE]);
  const reopened = openAccountLinks(file);
  assert.equal(reopened.get(ALICE.id), undefined);
  assert.deepEqual(reopened.get(BOB.id), [PHONE]);

  assert.equal(reopened.unlinkDiscord(ALICE.id), false);
  assert.equal(reopened.unlinkWhatsApp([PHONE]), true);
  assert.equal(openAccountLinks(file).get(BOB.id), undefined);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["links.json"]);
});

test("the links file is only readable by the bridge user", { skip: process.platform === "win32" }, (t) => {
  const file = setup(t, JSON.stringify({ links: {} }));
  fs.chmodSync(file, 0o644);
  const links = openAccountLinks(file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  links.link(ALICE.id, [PHONE]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("invalid entries are skipped without logging them", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const links = openAccountLinks(setup(t, JSON.stringify({
    links: {
      [ALICE.id]: [PHONE],
      [BOB.id]: ["120000000000000000@g.us"],
      "333333333333333333": "15550000000@s.whatsapp.net",
      "444444444444444444": [],
      "not-an-id": [PHONE],
      "555555555555555555": [LID, PHONE],
    },
  })));

  assert.deepEqual(links.get(ALICE.id), [PHONE]);
  for (const id of [BOB.id, "333333333333333333", "444444444444444444", "not-an-id", "555555555555555555"]) {
    assert.equal(links.get(id), undefined);
  }
  assert.equal(warn.mock.callCount(), 5);
  assert.doesNotMatch(JSON.stringify(warn.mock.calls.map((call) => call.arguments)), /\d{5}/);
});

test("a damaged file is kept and its contents stay out of the error", (t) => {
  // Node quotes this part of the file in its own error message.
  const contents = `{"links": {"${ALICE.id}": [+${PHONE}]}}`;
  const file = setup(t, contents);
  assert.throws(() => openAccountLinks(file), (error) => !/\d{5}/.test(error.message));
  assert.equal(fs.readFileSync(file, "utf8"), contents);
});

test("a link that cannot be saved does not take effect", (t) => {
  const file = setup(t);
  const links = openAccountLinks(file);
  links.link(ALICE.id, [PHONE]);
  t.mock.method(fs, "renameSync", () => { throw new Error("disk full"); });
  assert.throws(() => links.unlinkDiscord(ALICE.id), /disk full/);
  assert.deepEqual(links.get(ALICE.id), [PHONE]);
});

test("a code links the WhatsApp account that sends it, once", async (t) => {
  const { accountLinks, code, linkCommands, use } = commands(t);
  const reply = await use("link");
  assert.equal(reply.flags, 64, "only the user can see the code");
  assert.equal(accountLinks.get(ALICE.id), undefined, "nothing is linked before the code is sent");

  const alice = await code();
  // WhatsApp adds a device number to the sender's JID.
  const answer = linkCommands.handleWhatsAppMessage(
    ` !LINK  ${alice.toLowerCase()} `, ["999888777:12@lid", PHONE, undefined]
  );
  assert.match(answer, /Linked to Alice/);
  assert.deepEqual(accountLinks.get(ALICE.id), [LID, PHONE]);

  assert.match(linkCommands.handleWhatsAppMessage(`!link ${alice}`, ["15550000000@s.whatsapp.net"]), /wrong or has expired/);
  assert.deepEqual(accountLinks.get(ALICE.id), [LID, PHONE]);
});

test("a code still works when it is pasted with its Discord formatting", async (t) => {
  const { accountLinks, code, linkCommands } = commands(t);
  for (const wrap of [(text) => `\`\`\`\n${text}\n\`\`\``, (text) => `\`${text}\``, (text) => `*${text}*`]) {
    const text = wrap(`!link ${await code()}`);
    assert.equal(isLinkCommand(text), true, text);
    assert.match(linkCommands.handleWhatsAppMessage(text, [PHONE]), /Linked to Alice/);
    assert.deepEqual(accountLinks.get(ALICE.id), [PHONE]);
    assert.match(linkCommands.handleWhatsAppMessage(wrap("!unlink"), [PHONE]), /no longer linked/);
  }
});

test("a code still works when the whole Discord reply is pasted, or with small typos", async (t) => {
  const { accountLinks, linkCommands, use } = commands(t);
  const pasted = [
    (reply) => reply,
    (reply, code) => `\u200e!link ${code}\u200f`,
    (reply, code) => `! link ${code}`,
    (reply, code) => `/link ${code}`,
  ];
  for (const paste of pasted) {
    const { content } = await use("link");
    const text = paste(content, content.match(/!link (\w+)/)[1]);
    assert.equal(isLinkCommand(text), true, text);
    assert.match(linkCommands.handleWhatsAppMessage(text, [PHONE]), /Linked to Alice/, text);
    assert.deepEqual(accountLinks.get(ALICE.id), [PHONE]);
    accountLinks.unlinkDiscord(ALICE.id);
  }
});

test("the bridge's own account can only unlink", async (t) => {
  const { accountLinks, code, linkCommands } = commands(t);
  assert.match(linkCommands.handleOwnMessage(`!link ${await code()}`, [PHONE], "own-1"), /cannot use !link/);
  assert.equal(accountLinks.get(ALICE.id), undefined);
  accountLinks.link(ALICE.id, [PHONE]);
  assert.match(linkCommands.handleOwnMessage("!unlink", [PHONE], "own-2"), /no longer linked/);
});

test("old, replaced and unknown codes do not link anything", async (t) => {
  const { accountLinks, clock, code, linkCommands } = commands(t);
  const replaced = await code();
  const expired = await code();
  clock.now = 5 * 60_000;
  for (const text of [`!link ${replaced}`, `!link ${expired}`, "!link ABCDEFGH", "!link"]) {
    assert.match(linkCommands.handleWhatsAppMessage(text, [PHONE]), /wrong or has expired/);
  }
  const noSender = await code();
  assert.match(linkCommands.handleWhatsAppMessage(`!link ${noSender}`, [undefined]), /wrong or has expired/);
  assert.equal(accountLinks.get(ALICE.id), undefined);
});

test("a code shown on Discord stops working, whoever typed it", async (t) => {
  const { accountLinks, code, linkCommands } = commands(t);
  const alice = await code(ALICE);
  const bob = await code(BOB);
  linkCommands.handleDiscordMessage({ author: BOB, content: `!link ${alice.toLowerCase()}` });
  for (const text of [`!link ${alice}`, `!link ${bob}`]) {
    assert.match(linkCommands.handleWhatsAppMessage(text, [PHONE]), /wrong or has expired/);
  }
  assert.equal(accountLinks.get(ALICE.id), undefined);
});

test("either side can unlink, and that also cancels an open code", async (t) => {
  const { accountLinks, code, linkCommands, use } = commands(t);
  linkCommands.handleWhatsAppMessage(`!link ${await code()}`, [PHONE]);
  assert.match(linkCommands.handleWhatsAppMessage("!unlink", [PHONE]), /no longer linked/);
  assert.equal(accountLinks.get(ALICE.id), undefined);
  assert.match(linkCommands.handleWhatsAppMessage("!unlink", [PHONE]), /no linked/);

  linkCommands.handleWhatsAppMessage(`!link ${await code()}`, [PHONE]);
  const open = await code();
  assert.match((await use("unlink")).content, /no longer linked/);
  assert.match(linkCommands.handleWhatsAppMessage(`!link ${open}`, [PHONE]), /wrong or has expired/);
  assert.match((await use("unlink")).content, /no linked/);
});

test("a command WhatsApp delivers twice only runs once", async (t) => {
  const { accountLinks, code, linkCommands } = commands(t);
  const send = (text, id) => linkCommands.handleWhatsAppMessage(text, [PHONE], id);
  const first = await code();
  assert.match(send(`!link ${first}`, "m1"), /Linked to Alice/);
  assert.equal(send(`!link ${first}`, "m1"), undefined);
  assert.match(send("!unlink", "m2"), /no longer linked/);
  assert.match(send(`!link ${await code()}`, "m3"), /Linked to Alice/);
  assert.equal(send("!unlink", "m2"), undefined);
  assert.deepEqual(accountLinks.get(ALICE.id), [PHONE]);
});

test("commands from other servers and other commands are ignored", async (t) => {
  const { use } = commands(t);
  assert.equal(await use("link", ALICE, { guildId: "other" }), undefined);
  assert.equal(await use("something-else"), undefined);
  assert.equal(await use("link", ALICE, { isChatInputCommand: () => false }), undefined);
});

test("a save error is reported without private details", async (t) => {
  const { code, linkCommands } = commands(t);
  const error = t.mock.method(console, "error", () => {});
  const open = await code();
  t.mock.method(fs, "renameSync", () => { throw new Error("disk full"); });
  assert.match(linkCommands.handleWhatsAppMessage(`!link ${open}`, [PHONE]), /went wrong/);
  assert.doesNotMatch(error.mock.calls[0].arguments.join(" "), /\d{5}/);
});

test("only a link command on its own counts as one", () => {
  for (const text of ["!link", "!link ABCD2345", "!LINK abcd2345", " !unlink "]) {
    assert.equal(isLinkCommand(text), true, text);
  }
  for (const text of [undefined, "", "link", "!linked", "!link one two", "!unlink me", "see !link", "/link", "```", "`!link` is a command",
    "we use\n!link\nhere", "first\n!link something\nlast"]) {
    assert.equal(isLinkCommand(text), false, String(text));
  }
});
