const FIELD_VALUE_LIMIT = 1024;
const FENCE_START = "```text\n";
const FENCE_END = "\n```";

function formatPlaceField(name, text) {
  if (typeof text !== "string" || !text.trim()) return [];

  // Literal text keeps supplied Markdown, mentions, and URLs inert.
  const literal = text.trim().replaceAll("`", "`\u200b");
  const limit = FIELD_VALUE_LIMIT - FENCE_START.length - FENCE_END.length;
  return [{
    name,
    value: FENCE_START + literal.slice(0, limit).toWellFormed() + FENCE_END,
  }];
}

function formatWhatsAppLocation(location) {
  if (!location || location.isLive) return undefined;

  const { degreesLatitude: latitude, degreesLongitude: longitude } = location;
  if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
      !Number.isFinite(longitude) || Math.abs(longitude) > 180) {
    return undefined;
  }

  const coordinates = `${latitude},${longitude}`;
  const mapUrl = new URL("https://www.google.com/maps/search/");
  mapUrl.searchParams.set("api", "1");
  mapUrl.searchParams.set("query", coordinates);

  return {
    title: "WhatsApp location",
    url: mapUrl.toString(),
    description: `Latitude: ${latitude}\nLongitude: ${longitude}`,
    fields: [
      ...formatPlaceField("Place", location.name),
      ...formatPlaceField("Address", location.address),
    ],
  };
}

module.exports = { formatWhatsAppLocation };
