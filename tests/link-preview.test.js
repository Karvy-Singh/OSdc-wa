const test = require("node:test");
const assert = require("node:assert/strict");

const { getWhatsAppLinkPreview } = require("../src/helpers/link-preview");

test("uses the Baileys matched URL, including a matched link without a scheme", () => {
  const preview = getWhatsAppLinkPreview("extendedTextMessage", {
    matchedText: "example.test/article?ref=wa",
    title: "Example article",
    description: "A useful summary",
    thumbnailDirectPath: "/remote-thumbnail",
  });

  assert.deepEqual(preview.embed, {
    url: "https://example.test/article?ref=wa",
    title: "Example article",
    description: "A useful summary",
  });
  assert.equal(preview.file, undefined);
});

test("rejects missing or unsafe preview URLs and previews without visible metadata", () => {
  for (const matchedText of [
    undefined,
    "//example.test",
    "/article",
    "https://",
    "javascript:example",
    "data:text/plain,hello",
    "https://user:password@example.test",
    "https://example.test\\article",
    "https://exam\nple.test",
    `https://example.test/${"x".repeat(2048)}`,
  ]) {
    assert.equal(getWhatsAppLinkPreview("extendedTextMessage", {
      text: "https://example.test",
      matchedText,
      title: "A title",
    }), undefined, JSON.stringify(matchedText)?.slice(0, 60));
  }
  assert.equal(getWhatsAppLinkPreview("extendedTextMessage", {
    matchedText: "https://example.test",
    title: " ",
    description: 42,
  }), undefined);
});

test("uses the advertisement source URL and contains untrusted display text", () => {
  const preview = getWhatsAppLinkPreview("imageMessage", {
    contextInfo: { externalAdReply: {
      title: "<@123> [Other destination](https://other.test)",
      sourceUrl: "https://example.test/landing",
      mediaUrl: "https://other.test/fake-canonical",
      thumbnailUrl: "https://other.test/thumbnail.jpg",
      body: "www.other.test @everyone",
    } },
  });

  assert.deepEqual(preview.embed, {
    title: "<\u200b@\u200b123>\u200b \\[Other destination](https:\u200b//other.test)",
    url: "https://example.test/landing",
    description: "www.\u200bother.test @\u200beveryone",
  });
  assert.equal(preview.file, undefined);
});

test("bounds display text and ignores an oversized or unsupported thumbnail", () => {
  const oversized = Buffer.alloc(64 * 1024 + 1);
  oversized.set([0xff, 0xd8, 0xff]);
  oversized.set([0xff, 0xd9], oversized.length - 2);

  for (const jpegThumbnail of [oversized, Buffer.from("not a JPEG"), "base64"]) {
    const preview = getWhatsAppLinkPreview("extendedTextMessage", {
      matchedText: "https://example.test/",
      title: "A" + "📍".repeat(256),
      description: "D".repeat(1400),
      jpegThumbnail,
    });
    assert.equal(preview.embed.title.length, 256);
    assert.ok(preview.embed.title.isWellFormed());
    assert.equal(preview.embed.description.length, 1200);
    assert.equal(preview.embed.thumbnail, undefined);
    assert.equal(preview.file, undefined);
  }
});
