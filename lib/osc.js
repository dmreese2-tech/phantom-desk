'use strict';
// Small OSC 1.0 codec for X32 traffic: int32 (i), float32 (f), string (s),
// blob (b), and the T/F/N tags. Bundles are unpacked into their messages.

function pad4(n) { return (n + 3) & ~3; }

function encodeString(str) {
  const raw = Buffer.from(String(str), 'utf8');
  const buf = Buffer.alloc(pad4(raw.length + 1));
  raw.copy(buf);
  return buf;
}

function encode(msg) {
  const args = msg.args || [];
  const parts = [encodeString(msg.path)];
  // An X32 query is the bare path with no type tag string.
  if (args.length || msg.emptyTags) parts.push(encodeString(',' + args.map((a) => a.type).join('')));
  for (const a of args) {
    let b;
    if (a.type === 'i') { b = Buffer.alloc(4); b.writeInt32BE(a.value | 0, 0); }
    else if (a.type === 'f') { b = Buffer.alloc(4); b.writeFloatBE(Number(a.value), 0); }
    else if (a.type === 's') { b = encodeString(a.value); }
    else if (a.type === 'b') {
      const data = Buffer.isBuffer(a.value) ? a.value : Buffer.from(a.value);
      b = Buffer.alloc(4 + pad4(data.length));
      b.writeInt32BE(data.length, 0);
      data.copy(b, 4);
    } else if (a.type === 'T' || a.type === 'F' || a.type === 'N') { continue; }
    else throw new Error('Unsupported OSC type ' + a.type);
    parts.push(b);
  }
  return Buffer.concat(parts);
}

function readString(buf, off) {
  const end = buf.indexOf(0, off);
  if (end < 0) throw new Error('Unterminated OSC string');
  return { value: buf.toString('utf8', off, end), next: pad4(end + 1) };
}

// Returns an array of messages (a bundle can hold several).
function decode(buf) {
  if (buf.length >= 8 && buf.toString('ascii', 0, 7) === '#bundle') {
    let out = [];
    let off = 16;
    while (off + 4 <= buf.length) {
      const size = buf.readInt32BE(off);
      out = out.concat(decode(buf.subarray(off + 4, off + 4 + size)));
      off += 4 + size;
    }
    return out;
  }
  const p = readString(buf, 0);
  const args = [];
  if (p.next >= buf.length) return [{ path: p.value, args, tags: null }];
  const t = readString(buf, p.next);
  let off = t.next;
  const tags = t.value.charAt(0) === ',' ? t.value.slice(1) : '';
  for (const c of tags) {
    if (c === 'i') { args.push({ type: 'i', value: buf.readInt32BE(off) }); off += 4; }
    else if (c === 'f') { args.push({ type: 'f', value: buf.readFloatBE(off) }); off += 4; }
    else if (c === 's') { const s = readString(buf, off); args.push({ type: 's', value: s.value }); off = s.next; }
    else if (c === 'b') { const len = buf.readInt32BE(off); args.push({ type: 'b', value: buf.subarray(off + 4, off + 4 + len) }); off = pad4(off + 4 + len); }
    else if (c === 'T' || c === 'F' || c === 'N') { args.push({ type: c, value: c === 'T' }); }
    else break; // unknown type: stop rather than misread
  }
  return [{ path: p.value, args, tags }];
}

const I = (v) => ({ type: 'i', value: v });
const F = (v) => ({ type: 'f', value: v });
const S = (v) => ({ type: 's', value: v });
const B = (v) => ({ type: 'b', value: v });
const M = (path, args) => ({ path, args: args || [] });

module.exports = { encode, decode, I, F, S, B, M };
