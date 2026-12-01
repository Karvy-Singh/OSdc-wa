const { execFile } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");

const run = promisify(execFile);

async function gifToMp4(gif) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "osdc-wa-gif-"));
  const input = path.join(dir, "in.gif");
  const output = path.join(dir, "out.mp4");
  try {
    await fs.writeFile(input, gif);
    await run(
      "ffmpeg",
      [
        "-loglevel", "error",
        "-i", input,
        "-an",
        "-c:v", "libx264",
        "-pix_fmt", "yuv420p",
        "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
        "-movflags", "+faststart",
        output,
      ],
      { timeout: 30_000 }
    );
    return await fs.readFile(output);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

module.exports = { gifToMp4 };
