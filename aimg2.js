/**
 * AIMG2 Browser Decoder v2  —  High-Efficiency Edition
 * ======================================================
 * Handles the full v2 feature set:
 *   • PNG-style row-filter reconstruction (FLAG_FILTERED, bit 3)
 *   • True delta frames   (FLAG_DELTA,    bit 0)
 *   • Keyframes           (FLAG_KEYFRAME, bit 2)
 *   • Blend modes         (0=source overwrite, 1=Porter-Duff over)
 *   • Disposal modes      (0=none, 1=clear, 2=restore-previous)
 *   • zlib decompression  (via DecompressionStream or pako fallback)
 *   • Accurate frame timing via requestAnimationFrame + timestamps
 *
 * Usage:
 *   const player = new AIMG2Player(canvasElement);
 *   await player.load(arrayBuffer);
 *   player.play();
 */

'use strict';

// ─── FRAM flags ───────────────────────────────────────────────────────────────
const FLAG_DELTA    = 0x0001;
const FLAG_ALPHA    = 0x0002;
const FLAG_KEYFRAME = 0x0004;
const FLAG_FILTERED = 0x0008;  // pixel data has PNG-style row filter bytes

// ─── CRC-32 ───────────────────────────────────────────────────────────────────
const _CRC = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
  _CRC[n] = c;
}
function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = _CRC[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

// ─── zlib inflate (DecompressionStream → pako fallback) ──────────────────────
async function inflate(compressed) {
  if (typeof DecompressionStream !== 'undefined') {
    try {
      const ds = new DecompressionStream('deflate');
      const writer = ds.writable.getWriter();
      const reader = ds.readable.getReader();
      writer.write(compressed);
      writer.close();
      const chunks = [];
      let len = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value); len += value.length;
      }
      const out = new Uint8Array(len);
      let off = 0;
      for (const c of chunks) { out.set(c, off); off += c.length; }
      return out;
    } catch {
      // fall through to pako
    }
  }
  if (typeof pako !== 'undefined') return pako.inflate(compressed);
  throw new Error('AIMG2: No zlib decompressor available. Include pako.min.js.');
}

// ─── DataView helpers ─────────────────────────────────────────────────────────
const u32be = (v, o) => v.getUint32(o, false);
const u16be = (v, o) => v.getUint16(o, false);
const u8    = (v, o) => v.getUint8(o);

// ─── Header parser ────────────────────────────────────────────────────────────
function parseHeader(view) {
  const magic = String.fromCharCode(u8(view,0), u8(view,1), u8(view,2), u8(view,3), u8(view,4));
  if (magic !== 'AIMG2') throw new Error(`Bad magic: "${magic}" (expected "AIMG2")`);
  const version = u8(view, 5);
  if (version !== 0x01) throw new Error(`Unsupported version 0x${version.toString(16)}`);
  return {
    magic, version,
    width:       u32be(view,  6),
    height:      u32be(view, 10),
    frameCount:  u32be(view, 14),
    loopCount:   u32be(view, 18),
    colorMode:   u8(view, 22),
    compression: u8(view, 23),
  };
}

// ─── Chunk iterator ───────────────────────────────────────────────────────────
function* chunks(buffer) {
  const view = new DataView(buffer);
  let off = 32; // skip fixed header
  while (off + 12 <= buffer.byteLength) {
    const type = String.fromCharCode(u8(view,off), u8(view,off+1), u8(view,off+2), u8(view,off+3));
    const len  = u32be(view, off + 4);
    if (off + 8 + len + 4 > buffer.byteLength) throw new Error(`Truncated chunk "${type}"`);
    const data = new Uint8Array(buffer, off + 8, len);

    // CRC check
    const crcBuf  = new Uint8Array(4 + len);
    crcBuf.set(new Uint8Array(buffer, off, 4), 0);
    crcBuf.set(data, 4);
    const stored  = u32be(view, off + 8 + len);
    if (crc32(crcBuf) !== stored)
      console.warn(`AIMG2: CRC mismatch in chunk "${type}" at offset ${off}`);

    yield { type, data };
    off += 8 + len + 4;
    if (type === 'END!') break;
  }
}

// ─── FRAM subheader parser ────────────────────────────────────────────────────
function parseFRAM(data) {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    delay:     u32be(v,  0),
    x:         u32be(v,  4),
    y:         u32be(v,  8),
    width:     u32be(v, 12),
    height:    u32be(v, 16),
    disposal:  u8(v, 20),
    blend:     u8(v, 21),
    flags:     u16be(v, 22),
    pixelData: data.subarray(24),
  };
}

// ─── PNG row-filter reconstruction ───────────────────────────────────────────
// The encoder prepended a filter-type byte to every row.
// We undo the filter to get raw RGBA bytes.

const BPP = 4; // bytes per pixel (RGBA8)

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * Reconstruct raw RGBA pixels from PNG-filtered data.
 * filtered — Uint8Array with format: [filterByte][filteredRow] × h
 * w, h     — dimensions of this frame region
 * Returns a new Uint8Array of raw RGBA pixels, w*h*4 bytes.
 */
function reconstructFiltered(filtered, w, h) {
  const rowBytes = w * BPP;
  const raw      = new Uint8Array(h * rowBytes);
  const prevRow  = new Uint8Array(rowBytes); // zeroes = virtual row above first

  for (let row = 0; row < h; row++) {
    const filterType = filtered[row * (1 + rowBytes)];
    const src = filtered.subarray(row * (1 + rowBytes) + 1, row * (1 + rowBytes) + 1 + rowBytes);
    const dst = raw.subarray(row * rowBytes, (row + 1) * rowBytes);
    const prev = row > 0 ? raw.subarray((row - 1) * rowBytes, row * rowBytes) : prevRow;

    switch (filterType) {
      case 0: // None
        dst.set(src);
        break;
      case 1: // Sub
        for (let i = 0; i < rowBytes; i++)
          dst[i] = (src[i] + (i >= BPP ? dst[i - BPP] : 0)) & 0xFF;
        break;
      case 2: // Up
        for (let i = 0; i < rowBytes; i++)
          dst[i] = (src[i] + prev[i]) & 0xFF;
        break;
      case 3: // Average
        for (let i = 0; i < rowBytes; i++) {
          const a = i >= BPP ? dst[i - BPP] : 0;
          dst[i]  = (src[i] + Math.floor((a + prev[i]) / 2)) & 0xFF;
        }
        break;
      case 4: // Paeth
        for (let i = 0; i < rowBytes; i++) {
          const a = i >= BPP ? dst[i - BPP] : 0;
          const b = prev[i];
          const c = i >= BPP ? prev[i - BPP] : 0;
          dst[i]  = (src[i] + paeth(a, b, c)) & 0xFF;
        }
        break;
      default:
        dst.set(src); // unknown filter — treat as None
    }
  }
  return raw;
}

// ─── Apply a frame's pixels to the canvas buffer ─────────────────────────────
function applyFrame(canvasBuf, frame, canvasW) {
  const { x, y, width: fw, height: fh, blend, pixelData } = frame;
  const rowBytes = fw * BPP;

  for (let row = 0; row < fh; row++) {
    const srcBase = row * rowBytes;
    const dstBase = ((y + row) * canvasW + x) * BPP;

    if (blend === 0x01) {
      // Porter-Duff "over" alpha compositing
      for (let col = 0; col < fw; col++) {
        const s = srcBase + col * BPP;
        const d = dstBase + col * BPP;
        const sA = pixelData[s + 3] / 255;
        const dA = canvasBuf[d + 3] / 255;
        const outA = sA + dA * (1 - sA);
        if (outA > 0) {
          canvasBuf[d]     = ((pixelData[s]   * sA + canvasBuf[d]   * dA * (1 - sA)) / outA + 0.5) | 0;
          canvasBuf[d + 1] = ((pixelData[s+1] * sA + canvasBuf[d+1] * dA * (1 - sA)) / outA + 0.5) | 0;
          canvasBuf[d + 2] = ((pixelData[s+2] * sA + canvasBuf[d+2] * dA * (1 - sA)) / outA + 0.5) | 0;
          canvasBuf[d + 3] = (outA * 255 + 0.5) | 0;
        } else {
          canvasBuf[d] = canvasBuf[d+1] = canvasBuf[d+2] = canvasBuf[d+3] = 0;
        }
      }
    } else {
      // Blend 0: source overwrite — fast bulk copy per row
      canvasBuf.set(pixelData.subarray(srcBase, srcBase + rowBytes), dstBase);
    }
  }
}

// ─── Apply disposal mode ──────────────────────────────────────────────────────
function applyDisposal(canvasBuf, frame, canvasW, savedRegion) {
  const { x, y, width: fw, height: fh, disposal } = frame;
  if (disposal === 1) {
    // Clear to transparent
    for (let row = 0; row < fh; row++) {
      const base = ((y + row) * canvasW + x) * BPP;
      canvasBuf.fill(0, base, base + fw * BPP);
    }
  } else if (disposal === 2 && savedRegion) {
    // Restore to saved state
    for (let row = 0; row < fh; row++) {
      const base = ((y + row) * canvasW + x) * BPP;
      canvasBuf.set(savedRegion.subarray(row * fw * BPP, (row + 1) * fw * BPP), base);
    }
  }
}

// ─── AIMG2Player ─────────────────────────────────────────────────────────────
class AIMG2Player {
  constructor(canvas) {
    this.canvas      = canvas;
    this.ctx         = canvas.getContext('2d');
    this.header      = null;
    this.frames      = [];
    this.meta        = null;
    this._playing    = false;
    this._loopsDone  = 0;
    this._frameIdx   = 0;
    this._rafHandle  = null;
    this._nextTime   = 0;
    this._canvasBuf  = null;
    this._imageData  = null;
  }

  /** Load an AIMG2 ArrayBuffer or Uint8Array. Decodes all frames. */
  async load(input) {
    const buffer = input instanceof Uint8Array
      ? input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength)
      : input;

    const view = new DataView(buffer);
    this.header = parseHeader(view);

    const { width: W, height: H, compression } = this.header;
    const useZlib = compression === 0x01;

    this.canvas.width  = W;
    this.canvas.height = H;
    this._canvasBuf = new Uint8Array(W * H * 4);
    this._imageData = this.ctx.createImageData(W, H);
    this.frames = [];

    for (const chunk of chunks(buffer)) {
      if (chunk.type === 'META') {
        try { this.meta = JSON.parse(new TextDecoder().decode(chunk.data)); }
        catch { /* ignore bad metadata */ }

      } else if (chunk.type === 'FRAM') {
        const f = parseFRAM(chunk.data);

        // 1. Decompress
        let pd = f.pixelData;
        if (useZlib && pd.length > 0) pd = await inflate(pd);

        // 2. Undo PNG row-filters if present
        if (f.flags & FLAG_FILTERED) {
          pd = reconstructFiltered(pd, f.width, f.height);
        }

        this.frames.push({ ...f, pixelData: pd });

      } else if (chunk.type === 'END!') break;
    }

    // Render first frame so canvas isn't blank
    this._frameIdx = 0;
    this._canvasBuf.fill(0);
    this._renderFrame(0);
  }

  play() {
    if (this._playing || !this.frames.length) return;
    this._playing   = true;
    this._loopsDone = 0;
    this._nextTime  = performance.now();
    this._tick();
  }

  pause() {
    this._playing = false;
    if (this._rafHandle) { cancelAnimationFrame(this._rafHandle); this._rafHandle = null; }
  }

  toggle() { this._playing ? this.pause() : this.play(); }

  /** Jump to a frame by replaying from 0 (ensures correct composited state). */
  seekTo(index) {
    if (!this.frames.length) return;
    index = ((index % this.frames.length) + this.frames.length) % this.frames.length;
    this._canvasBuf.fill(0);
    for (let i = 0; i <= index; i++) this._renderFrame(i);
    this._frameIdx = index;
  }

  // ── Private ──

  _renderFrame(index) {
    const frame = this.frames[index];
    if (!frame) return;

    // Save region if disposal=2 (restore previous)
    let saved = null;
    if (frame.disposal === 2) {
      const W = this.header.width;
      saved = new Uint8Array(frame.width * frame.height * BPP);
      for (let row = 0; row < frame.height; row++) {
        const base = ((frame.y + row) * W + frame.x) * BPP;
        saved.set(this._canvasBuf.subarray(base, base + frame.width * BPP), row * frame.width * BPP);
      }
    }

    applyFrame(this._canvasBuf, frame, this.header.width);
    this._flush();
    applyDisposal(this._canvasBuf, frame, this.header.width, saved);
  }

  _flush() {
    this._imageData.data.set(this._canvasBuf);
    this.ctx.putImageData(this._imageData, 0, 0);
  }

  _tick() {
    if (!this._playing) return;
    this._rafHandle = requestAnimationFrame(now => {
      if (!this._playing) return;
      if (now < this._nextTime) { this._tick(); return; }

      this._frameIdx++;
      if (this._frameIdx >= this.frames.length) {
        this._frameIdx = 0;
        this._loopsDone++;
        const max = this.header.loopCount;
        if (max !== 0 && this._loopsDone >= max) { this._playing = false; return; }
        this._canvasBuf.fill(0); // reset canvas for new loop
      }

      const delay = this.frames[this._frameIdx]?.delay ?? 100;
      this._nextTime = now + delay;
      this._renderFrame(this._frameIdx);
      this._tick();
    });
  }
}

// ─── Export ───────────────────────────────────────────────────────────────────
if (typeof window !== 'undefined') window.AIMG2Player = AIMG2Player;
if (typeof module !== 'undefined') module.exports = { AIMG2Player };
