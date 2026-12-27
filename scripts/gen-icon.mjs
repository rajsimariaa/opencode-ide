// Generates a simple 1024x1024 RGBA PNG (dark rounded square with a cyan
// terminal-style caret) used as the source for `tauri icon`.
// Uses only Node built-ins (zlib) so no dependencies are needed.
import { deflateSync } from "node:zlib";
import { writeFileSync } from "node:fs";

const SIZE = 1024;

function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c;
    }
  }
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

// Draw: rounded dark background, cyan caret block, prompt bar.
const px = Buffer.alloc(SIZE * SIZE * 4);
const R = 180; // corner radius
const BG = [24, 24, 27, 255]; // zinc-900
const ACCENT = [34, 211, 238, 255]; // cyan-400
const BAR = [63, 63, 70, 255]; // zinc-700

function insideRoundRect(x, y) {
  const cx = x < R ? R : x >= SIZE - R ? SIZE - R - 1 : x;
  const cy = y < R ? R : y >= SIZE - R ? SIZE - R - 1 : y;
  const dx = x - cx,
    dy = y - cy;
  return dx * dx + dy * dy <= R * R;
}

for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    const i = (y * SIZE + x) * 4;
    let c = [0, 0, 0, 0];
    if (insideRoundRect(x, y)) {
      c = BG;
      // Prompt bar
      if (y > 720 && y < 800 && x > 140 && x < 884) c = BAR;
      // Caret block ">_": bar + two vertical strokes forming a chevron
      const inCaret =
        (x > 300 && x < 380 && y > 340 && y < 640) || // vertical bar
        (x >= 380 && x < 660 && y > 340 && y < 420) || // top arm
        (x >= 380 && x < 660 && y > 560 && y < 640); // bottom arm
      if (inCaret) c = ACCENT;
    }
    px[i] = c[0];
    px[i + 1] = c[1];
    px[i + 2] = c[2];
    px[i + 3] = c[3];
  }
}

// PNG scanlines: filter byte 0 + RGBA
const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
for (let y = 0; y < SIZE; y++) {
  raw[y * (SIZE * 4 + 1)] = 0;
  px.copy(raw, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // color type RGBA

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr),
  chunk("IDAT", deflateSync(raw, { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
]);

writeFileSync(process.argv[2] ?? "app-icon.png", png);
console.log("wrote", process.argv[2] ?? "app-icon.png", png.length, "bytes");
