const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { isContactJid, normalizeContactJid } = require("./bridge-control");

const DISCORD_ID_PATTERN = /^\d{17,20}$/;

function readLinks(file) {
  if (!fs.existsSync(file)) return [];
  if (process.platform !== "win32") fs.chmodSync(file, 0o600);
  let links;
  try {
    ({ links } = JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    // The original error can quote part of the file, which is private.
    throw new Error("ACCOUNT_LINKS_PATH is not a readable JSON file");
  }
  if (!links || typeof links !== "object" || Array.isArray(links)) {
    throw new Error("ACCOUNT_LINKS_PATH must contain a links object");
  }
  const used = new Set();
  return Object.entries(links).filter(([discordId, jids]) => {
    // A WhatsApp account can only belong to one Discord user.
    const valid = DISCORD_ID_PATTERN.test(discordId) &&
      Array.isArray(jids) && jids.length > 0 &&
      jids.every((jid) => isContactJid(jid) && !used.has(jid));
    // Links are private, so the log does not say whose it was.
    if (valid) jids.forEach((jid) => used.add(jid));
    else console.warn("Skipping an invalid account link");
    return valid;
  });
}

function writeLinks(file, links) {
  const temporaryPath = `${file}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const data = JSON.stringify({ links: Object.fromEntries(links) }, null, 2);
    fs.writeFileSync(temporaryPath, `${data}\n`, { mode: 0o600, flag: "wx" });
    fs.renameSync(temporaryPath, file);
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
}

// Remembers which WhatsApp account belongs to a Discord user. An account can
// have a phone number JID and a LID, so each user has a list of JIDs.
function openAccountLinks(file) {
  let links = new Map(readLinks(file));

  // The change only takes effect once it is saved.
  function save(next) {
    writeLinks(file, next);
    links = next;
  }

  function without(remove) {
    return new Map([...links].filter(([discordId, jids]) => !remove(discordId, jids)));
  }

  function remove(matches) {
    const next = without(matches);
    if (next.size === links.size) return false;
    save(next);
    return true;
  }

  return {
    get: (discordId) => links.get(discordId),
    findDiscordId(jid) {
      const contact = normalizeContactJid(jid);
      return [...links].find(([, jids]) => jids.includes(contact))?.[0];
    },
    // Both sides can only have one link, so older ones are replaced.
    link(discordId, jids) {
      const next = without((id, linked) => linked.some((jid) => jids.includes(jid)));
      save(next.set(discordId, jids));
    },
    unlinkDiscord: (discordId) => remove((id) => id === discordId),
    unlinkWhatsApp: (jids) => remove((id, linked) => linked.some((jid) => jids.includes(jid))),
  };
}

module.exports = { openAccountLinks };
