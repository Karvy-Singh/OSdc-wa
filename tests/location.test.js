const test = require("node:test");
const assert = require("node:assert/strict");

const { formatWhatsAppLocation } = require("../src/helpers/location");

test("formats numeric coordinates including zero and the geographic bounds", () => {
  const embed = formatWhatsAppLocation({ degreesLatitude: 0, degreesLongitude: 0 });
  assert.equal(embed.description, "Latitude: 0\nLongitude: 0");
  assert.equal(embed.url, "https://www.google.com/maps/search/?api=1&query=0%2C0");
  assert.ok(formatWhatsAppLocation({ degreesLatitude: -90, degreesLongitude: 180 }));
  assert.ok(formatWhatsAppLocation({ degreesLatitude: 90, degreesLongitude: -180 }));
});

test("preserves small coordinates as decimals in the embed and map query", () => {
  const embed = formatWhatsAppLocation({
    degreesLatitude: 1e-7,
    degreesLongitude: -2.5e-8,
  });

  assert.equal(embed.description, "Latitude: 0.0000001\nLongitude: -0.000000025");
  assert.equal(new URL(embed.url).searchParams.get("query"), "0.0000001,-0.000000025");
});

test("rejects incomplete, invalid, and live location pins", () => {
  assert.equal(formatWhatsAppLocation(null), undefined);
  const valid = { degreesLatitude: 20, degreesLongitude: 30 };
  for (const overrides of [
    { degreesLatitude: undefined },
    { degreesLongitude: null },
    { degreesLongitude: "30" },
    { degreesLatitude: NaN },
    { degreesLatitude: 91 },
    { degreesLongitude: -181 },
    { degreesLongitude: Infinity },
    { isLive: true },
  ]) {
    assert.equal(formatWhatsAppLocation({ ...valid, ...overrides }), undefined);
  }
});

test("bounds place fields and contains Markdown inside literal text", () => {
  const embed = formatWhatsAppLocation({
    degreesLatitude: 10,
    degreesLongitude: 20,
    name: "```\n[Place](https://example.test) @everyone",
    address: "📍".repeat(600),
    url: "https://example.test",
  });

  assert.deepEqual(embed.fields[0], {
    name: "Place",
    value: "```text\n`\u200b`\u200b`\u200b\n[Place](https://example.test) @everyone\n```",
  });
  assert.equal(embed.fields[1].value.length, 1024);
  assert.ok(embed.fields[1].value.isWellFormed());
  assert.equal(new URL(embed.url).hostname, "www.google.com");

  const unnamed = formatWhatsAppLocation({
    degreesLatitude: 10,
    degreesLongitude: 20,
    name: " ",
    address: 123,
  });
  assert.deepEqual(unnamed.fields, []);
});
