// Kleiner ZIP-Leser und -Schreiber ohne Fremdpaket (für Update-Pakete).
// Liest nur gewöhnliche ZIP-Dateien (gespeichert oder Deflate), keine Verschlüsselung, kein ZIP64.
import zlib from 'node:zlib';

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

export class ZipError extends Error {}

function safeName(name) {
  if (!name || name.includes('\0') || name.includes('\\')) return false;
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name)) return false;
  return !name.split('/').some((part) => part === '..');
}

// Liefert [{ name, data }] für alle Dateien (Ordner-Einträge werden übersprungen).
export function readZip(buf, { maxFiles = 5000, maxBytes = 300 * 1024 * 1024 } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new ZipError('Die Datei ist keine ZIP-Datei.');
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('Die Datei ist keine ZIP-Datei oder unvollständig hochgeladen.');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  let p = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || p === 0xffffffff) throw new ZipError('ZIP64-Dateien werden nicht unterstützt.');
  if (count > maxFiles) throw new ZipError(`Die ZIP-Datei enthält zu viele Dateien (${count}).`);
  if (p + cdSize > buf.length) throw new ZipError('Die ZIP-Datei ist beschädigt.');

  const out = [];
  const seen = new Set();
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CENTRAL) throw new ZipError('Die ZIP-Datei ist beschädigt.');
    const madeBy = buf.readUInt16LE(p + 4) >> 8;
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const attr = buf.readUInt32LE(p + 38);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;

    if (!safeName(name)) throw new ZipError(`Unzulässiger Dateiname in der ZIP-Datei: ${name}`);
    if (name.endsWith('/')) continue;
    if (flags & 1) throw new ZipError('Verschlüsselte ZIP-Dateien werden nicht unterstützt.');
    // Unix-Rechte im oberen Teil: symbolische Links sind nicht erlaubt.
    if (madeBy === 3 && ((attr >>> 16) & 0o170000) === 0o120000) throw new ZipError(`Verknüpfungen (Symlinks) sind nicht erlaubt: ${name}`);
    if (seen.has(name)) throw new ZipError(`Datei doppelt in der ZIP-Datei: ${name}`);
    seen.add(name);
    total += size;
    if (total > maxBytes) throw new ZipError('Die ZIP-Datei ist entpackt zu groß.');

    if (local + 30 > buf.length || buf.readUInt32LE(local) !== LOCAL) throw new ZipError('Die ZIP-Datei ist beschädigt.');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (start + compSize > buf.length) throw new ZipError('Die ZIP-Datei ist unvollständig.');
    const raw = buf.subarray(start, start + compSize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try {
        data = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) });
      } catch {
        throw new ZipError(`Datei in der ZIP-Datei ist beschädigt: ${name}`);
      }
    } else throw new ZipError(`Nicht unterstütztes Kompressionsverfahren in der ZIP-Datei (${method}).`);
    if (data.length !== size || zlib.crc32(data) !== crc) throw new ZipError(`Datei in der ZIP-Datei ist beschädigt: ${name}`);
    out.push({ name, data });
  }
  return out;
}

// Baut eine ZIP-Datei aus [{ name, data }] (für Tests und Werkzeuge).
export function writeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data: d } of entries) {
    const data = Buffer.isBuffer(d) ? d : Buffer.from(d);
    const nameBuf = Buffer.from(name, 'utf8');
    const comp = zlib.deflateRawSync(data);
    const crc = zlib.crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(LOCAL, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6); // UTF-8-Namen
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(CENTRAL, 0);
    ch.writeUInt16LE((3 << 8) | 20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    ch.writeUInt32LE(offset, 42);
    locals.push(lh, nameBuf, comp);
    centrals.push(ch, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(EOCD, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
