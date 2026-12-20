const { parentPort, workerData } = require("node:worker_threads");
const sharp = require("sharp");
const { renderLottieFrames, frameImage } = require("./lottie");

async function renderSticker() {
  // Discord serves JSON. Do not expand archives from the CDN.
  const text = new TextDecoder().decode(workerData);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("Invalid Discord Lottie JSON");
  }
  if (
    !Array.isArray(data?.layers) ||
    ![data.w, data.h, data.fr, data.ip, data.op].every(Number.isFinite) ||
    data.w <= 0 || data.h <= 0 || data.fr <= 0 || data.op <= data.ip
  ) {
    throw new Error("Invalid Discord Lottie dimensions or timing");
  }
  if ((data.op - data.ip) / data.fr > 10) {
    throw new Error("Discord Lottie sticker exceeds 10 seconds");
  }

  const animation = await renderLottieFrames({ data, text });
  let count = animation.frameCount;
  for (const quality of [76, 65, 48]) {
    // Round timestamps, not individual delays, to preserve total loop duration.
    const time = i => Math.round(i * animation.durationMs / count);
    const delay = Array.from({ length: count }, (_, i) => time(i + 1) - time(i));
    const sticker = await frameImage(animation, count)
      .resize(512, 512, { fit: "contain", background: "#00000000" })
      .webp({
        quality, loop: 0, delay, effort: 2,
        alphaQuality: count > 1 ? Math.min(70, quality) : 100,
      })
      .toBuffer();
    // WebP can merge identical frames, so use the encoded page count.
    const { pages } = await sharp(sticker, { animated: true }).metadata();
    const isAnimated = pages > 1;
    const limit = (isAnimated ? 500 : 100) * 1024;
    if (sticker.length <= limit) return { sticker, isAnimated };
    // Allow 5% headroom for larger differences between sampled frames.
    if (count > 2) count = Math.max(2, Math.floor(count * limit / sticker.length * 0.95));
  }
  throw new Error("Rendered Lottie sticker is too large for WhatsApp");
}

renderSticker().then(
  (result) => parentPort.postMessage(result),
  (error) => parentPort.postMessage({ error })
);
