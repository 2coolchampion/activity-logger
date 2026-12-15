function check(valid: boolean) {
  if (!valid) throw Error('Invalid or unsupported JPEG XL');
}

// ISO 18181-1 SizeHeader and ImageMetadata, least significant bit first.
// The animation bit moves with the dimension encodings and aspect ratio.
function checkStill(bytes: Uint8Array) {
  check(bytes[0] === 0xff && bytes[1] === 0x0a);
  let bit = 16;
  function read(count: number) {
    let value = 0;
    for (let i = 0; i < count; i++, bit++) {
      const byte = bytes[bit >> 3];
      if (byte === undefined) throw Error('Incomplete JPEG XL header');
      value |= ((byte >> (bit & 7)) & 1) << i;
    }
    return value;
  }
  const small = read(1);
  const dimension = () => small ? 8 * (1 + read(5)) : 1 + read([9, 13, 18, 30][read(2)] ?? 0);
  const height = dimension();
  const ratio = read(3);
  const width = ratio ? Math.floor(height * ([0, 1, 1.2, 4 / 3, 1.5, 16 / 9, 1.25, 2][ratio] ?? 0)) : dimension();
  check(width * height <= 40000000);
  const allDefault = read(1);
  if (!allDefault && read(1)) {
    read(3); // orientation
    read(1); // intrinsic size present
    read(1); // preview present
    check(read(1) === 0); // have_animation
  }
  return width * height;
}

// Retain only the codestream prefix. Walk the entire container so a second
// codestream, missing final part or trailing partial box cannot pass.
export function stillJxl(size: number) {
  const signature = '\x00\x00\x00\x0cJXL \r\n\x87\n\x00\x00\x00\x14ftypjxl \x00\x00\x00\x00jxl ';
  const header = new Uint8Array(32);
  const view = new DataView(header.buffer);
  const prefix = new Uint8Array(32);
  let have = 0, needed = 2, offset = 0, remaining = 0, copied = 0;
  let code = false, last = false, part = 0, boxes = 0;
  return {
    push(chunk: Uint8Array) {
      let pos = 0;
      while (pos < chunk.length) {
        if (remaining) {
          const n = Math.min(remaining, chunk.length - pos);
          if (code && copied < prefix.length) {
            const take = Math.min(n, prefix.length - copied);
            prefix.set(chunk.subarray(pos, pos + take), copied);
            copied += take;
          }
          remaining -= n;
          offset += n;
          pos += n;
          continue;
        }
        const n = Math.min(needed - have, chunk.length - pos);
        header.set(chunk.subarray(pos, pos + n), have);
        pos += n;
        have += n;
        if (have < needed) break;
        if (!offset) {
          if (needed === 2 && view.getUint16(0) !== 0xff0a) {
            needed = signature.length;
            continue;
          }
          if (needed === 2) {
            prefix.set(header.subarray(0, have));
            copied = have;
            code = last = true;
            remaining = size - have;
          } else check(String.fromCharCode(...header) === signature);
        } else {
          const type = String.fromCharCode(...header.subarray(4, 8));
          if (type === 'jxlp' && needed === 8) {
            needed = 12;
            continue;
          }
          const length = view.getUint32(0) || size - offset;
          check(++boxes <= 4096 && length > have && length <= size - offset);
          remaining = length - have;
          code = type === 'jxlc' || type === 'jxlp';
          if (code) {
            check(!last);
            if (type === 'jxlc') {
              check(part === 0);
              last = true;
            } else {
              const index = view.getUint32(8);
              check((index & 0x7fffffff) === part++);
              last = index >= 0x80000000;
            }
          } else check(['Exif', 'xml ', 'brob', 'jbrd', 'jumb', 'jxll', 'jxli', 'free'].includes(type));
        }
        offset += have;
        have = 0;
        needed = 8;
      }
    },
    finish() {
      check(last && offset === size && !have && !remaining && copied >= 16);
      return checkStill(prefix.subarray(0, copied));
    },
  };
}
