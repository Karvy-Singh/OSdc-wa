const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const sharp = require("sharp");

const { gifToMp4 } = require("../src/helpers/gif");

let hasFfmpeg = true;
try {
  execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
} catch {
  hasFfmpeg = false;
}

test("converts an animated GIF to an H.264 MP4", { skip: !hasFfmpeg && "ffmpeg not installed" }, async () => {
  const frame = (r, g, b) => sharp({
    create: { width: 33, height: 21, channels: 3, background: { r, g, b } },
  }).raw().toBuffer();
  const frames = Buffer.concat([await frame(255, 0, 0), await frame(0, 0, 255)]);
  const gif = await sharp(frames, { raw: { width: 33, height: 42, channels: 3, pageHeight: 21 } })
    .gif({ delay: [100, 100], loop: 0 })
    .toBuffer();

  const mp4 = await gifToMp4(gif);

  assert.equal(mp4.subarray(4, 8).toString(), "ftyp");
  assert.ok(mp4.includes(Buffer.from("avc1")));
});
