// Test helper: builds valid Ogg Opus voice notes.
function checksum(page) {
  let crc = 0;
  for (const byte of page) {
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit += 1) crc = crc < 0 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
  }
  return crc >>> 0;
}

export function oggPage(packets, { flags = 0, serial = 1, sizes = packets.map((packet) => packet.length) } = {}) {
  const header = Buffer.alloc(27);
  header.write("OggS");
  header[5] = flags;
  header.writeUInt32LE(serial, 14);
  header[26] = sizes.length;
  const page = Buffer.concat([header, Buffer.from(sizes), ...packets]);
  page.writeUInt32LE(checksum(page), 22);
  return page;
}

export const opusHead = Buffer.from("4f707573486561640101380180bb0000000000", "hex");
export const opusTags = Buffer.concat([Buffer.from("OpusTags"), Buffer.alloc(8)]);
export const opusIntro = [oggPage([opusHead], { flags: 2 }), oggPage([opusTags])];

export function voiceNote(seconds) {
  const second = oggPage(Array.from({ length: 50 }, () => Buffer.from([0x48, 0])));
  return Buffer.concat([...opusIntro, ...Array(seconds).fill(second)]);
}
