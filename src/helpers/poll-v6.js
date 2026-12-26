// Baileys cannot read pollCreationMessageV6 (field 119) and drops the poll.
// It holds the same data as V3 (field 64), so relabel it before decoding.
const V6_TAG = [0xba, 0x07];
const V3_TAG = [0x82, 0x04];

function relabelPollV6(data) {
  let offset = 0;
  const readVarint = () => {
    let value = 0;
    let scale = 1;
    let byte;
    do {
      byte = data[offset++];
      value += (byte & 127) * scale;
      scale *= 128;
    } while (byte > 127);
    return value;
  };

  while (offset < data.length) {
    const start = offset;
    const wireType = readVarint() % 8;
    if (data[start] === V6_TAG[0] && data[start + 1] === V6_TAG[1]) {
      const copy = Uint8Array.from(data);
      copy.set(V3_TAG, start);
      return copy;
    }
    if (wireType === 0) readVarint();
    else if (wireType === 1) offset += 8;
    else if (wireType === 2) {
      const length = readVarint();
      offset += length;
    } else if (wireType === 5) offset += 4;
    else break;
  }
  return data;
}

function supportPollV6(proto) {
  const decode = proto.Message.decode.bind(proto.Message);
  proto.Message.decode = (data, ...rest) =>
    decode(data instanceof Uint8Array ? relabelPollV6(data) : data, ...rest);
}

module.exports = { supportPollV6 };