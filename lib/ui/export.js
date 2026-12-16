import zlib from 'node:zlib';

/** 纯 Node 内置自研 PNG 渲染：只读本插件数据模型，生成用量卡片（ASCII 标签）。 */
const FONT = {
  ' ': [0,0,0,0,0,0,0], '0': [0x3e,0x51,0x49,0x45,0x3e,0,0], '1': [0,0x42,0x7f,0x40,0,0,0], '2': [0x42,0x61,0x51,0x49,0x46,0,0],
  '3': [0x21,0x41,0x45,0x4b,0x31,0,0], '4': [0x18,0x14,0x12,0x7f,0x10,0,0], '5': [0x27,0x45,0x45,0x45,0x39,0,0],
  '6': [0x3c,0x4a,0x49,0x49,0x30,0,0], '7': [0x01,0x71,0x09,0x05,0x03,0,0], '8': [0x36,0x49,0x49,0x49,0x36,0,0],
  '9': [0x06,0x49,0x49,0x29,0x1e,0,0], 'A': [0x7e,0x11,0x11,0x11,0x7e,0,0], 'B': [0x7f,0x49,0x49,0x49,0x36,0,0],
  'C': [0x3e,0x41,0x41,0x41,0x22,0,0], 'D': [0x7f,0x41,0x41,0x22,0x1c,0,0], 'E': [0x7f,0x49,0x49,0x49,0x41,0,0],
  'F': [0x7f,0x09,0x09,0x09,0x01,0,0], 'G': [0x3e,0x41,0x49,0x49,0x7a,0,0], 'H': [0x7f,0x08,0x08,0x08,0x7f,0,0],
  'I': [0x00,0x41,0x7f,0x41,0x00,0,0], 'J': [0x20,0x40,0x41,0x3f,0x01,0,0], 'K': [0x7f,0x08,0x14,0x22,0x41,0,0],
  'L': [0x7f,0x40,0x40,0x40,0x40,0,0], 'M': [0x7f,0x02,0x0c,0x02,0x7f,0,0], 'N': [0x7f,0x04,0x08,0x10,0x7f,0,0],
  'O': [0x3e,0x41,0x41,0x41,0x3e,0,0], 'P': [0x7f,0x09,0x09,0x09,0x06,0,0], 'Q': [0x3e,0x41,0x51,0x21,0x5e,0,0],
  'R': [0x7f,0x09,0x19,0x29,0x46,0,0], 'S': [0x46,0x49,0x49,0x49,0x31,0,0], 'T': [0x01,0x01,0x7f,0x01,0x01,0,0],
  'U': [0x3f,0x40,0x40,0x40,0x3f,0,0], 'V': [0x1f,0x20,0x40,0x20,0x1f,0,0], 'W': [0x7f,0x20,0x18,0x20,0x7f,0,0],
  'X': [0x63,0x14,0x08,0x14,0x63,0,0], 'Y': [0x03,0x04,0x78,0x04,0x03,0,0], 'Z': [0x61,0x51,0x49,0x45,0x43,0,0],
  '.': [0,0x60,0x60,0,0,0,0], ':': [0,0x36,0x36,0,0,0,0], '%': [0x23,0x13,0x08,0x64,0x62,0,0], '/': [0x20,0x10,0x08,0x04,0x02,0,0],
  '-': [0,0x08,0x08,0x08,0x08,0,0], 'K': [0x7f,0x08,0x14,0x22,0x41,0,0], ',': [0,0x40,0x30,0,0,0,0],
};
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
export function encodePNG(width, height, rgb) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 3 + 1)] = 0;
    rgb.copy(raw, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
/** summary 来自 api.usage.summary()；返回 PNG Buffer。 */
export function renderUsagePNG(summary, { width = 900, height = 360 } = {}) {
  const rgb = Buffer.alloc(width * height * 3, 245);
  const setPixel = (x, y, r, g, b) => { if (x < 0 || y < 0 || x >= width || y >= height) return; const i = (y * width + x) * 3; rgb[i] = r; rgb[i + 1] = g; rgb[i + 2] = b; };
  const text = (x, y, str, scale = 2, color = [30, 41, 59]) => {
    let cx = x;
    for (const ch of String(str).toUpperCase()) {
      const glyph = FONT[ch] ?? FONT[' '];
      for (let col = 0; col < 6; col += 1) for (let row = 0; row < 7; row += 1) if ((glyph[col] >> row) & 1) for (let dx = 0; dx < scale; dx += 1) for (let dy = 0; dy < scale; dy += 1) setPixel(cx + col * scale + dx, y + row * scale + dy, ...color);
      cx += 6 * scale;
    }
  };
  // 背景圆角卡片
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) setPixel(x, y, 250, 251, 255);
  text(40, 30, 'RAN SCOPE USAGE', 4, [37, 99, 235]);
  const rawTotal = summary?.total;
  const t = rawTotal && typeof rawTotal === 'object' ? rawTotal : (summary && typeof summary === 'object' ? summary : {});
  const totalTokens = typeof rawTotal === 'number' ? rawTotal : (typeof t.total === 'number' ? t.total : 0);
  const rows = [
    ['TOTAL TOKENS', String(totalTokens).replace(/\B(?=(\d{3})+(?!\d))/g, ',')],
    ['CALLS', String(t.calls ?? 0)],
    ['INPUT', String(t.input ?? 0)], ['CACHED', String(t.cached ?? 0)],
    ['CACHE WRITE', String(t.cacheWrite ?? 0)], ['OUTPUT', String(t.output ?? 0)],
    ['CACHE HIT', t.cacheHitRate === null || t.cacheHitRate === undefined ? '-' : `${t.cacheHitRate}%`],
    ['EST COST', `${Number(t.cost ?? 0).toFixed(4)} ${summary?.currency ?? 'CNY'}`],
  ];
  rows.forEach((row, i) => { const y = 100 + i * 28; text(40, y, row[0], 2, [100, 116, 139]); text(320, y, row[1], 2); });
  text(40, height - 30, 'ESTIMATE ONLY - BILL IS AUTHORITATIVE', 1, [100, 116, 139]);
  return encodePNG(width, height, rgb);
}
