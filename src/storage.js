'use strict';
// Durable media storage for SOCIA.
// Drivers:
//   db    -> PostgreSQL table media_files (durable, works with the existing Render Postgres)
//   s3    -> any S3-compatible bucket (Cloudflare R2, AWS S3, ...) via @aws-sdk/client-s3
//   local -> local folder (development/tests only; NOT durable on Render)
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const EXT_BY_MIME = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
  'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/webm': 'weba',
};
const MIME_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/mp4',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', m4a: 'audio/mp4', weba: 'audio/webm',
};

const MEDIA_NAME_RE = /^[A-Za-z0-9_-]{8,80}(\.[A-Za-z0-9]{1,8})?$/;

function detectMediaType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  const head6 = buf.subarray(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  const riff = buf.subarray(0, 4).toString('ascii') === 'RIFF';
  if (riff && buf.subarray(8, 12).toString('ascii') === 'WAVE') return 'audio/wav';
  if (buf.subarray(0, 4).toString('ascii') === 'OggS') return 'audio/ogg';
  if (buf.subarray(0, 4).toString('ascii') === 'fLaC') return null;
  if (buf.subarray(0, 3).toString('ascii') === 'ID3') return 'audio/mpeg';
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) !== 0 && (buf[2] & 0xf0) !== 0xf0 && (buf[2] & 0xf0) !== 0x00) return 'audio/mpeg';
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii');
    if (brand === 'M4A ' || brand === 'M4B ') return 'audio/mp4';
    return brand === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  }
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/webm';
  return null;
}

// Best-effort duration reader for ISO-BMFF (MP4/MOV/M4A): walks top-level boxes, finds moov→mvhd.
// Returns seconds (finite > 0) or null when the container cannot be parsed (e.g. WebM or a truncated fixture).
// Used to enforce Reels (7s–180s) and regular-video (≤900s) limits without any external binary.
function mp4DurationSeconds(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 32 || buf.subarray(4, 8).toString('ascii') !== 'ftyp') return null;
    let off = 0;
    while (off + 8 <= buf.length) {
      let size = buf.readUInt32BE(off);
      const type = buf.subarray(off + 4, off + 8).toString('ascii');
      let header = 8;
      if (size === 1) { if (off + 16 > buf.length) return null; const hi = buf.readUInt32BE(off + 8), lo = buf.readUInt32BE(off + 12); size = hi * 4294967296 + lo; header = 16; }
      else if (size === 0) size = buf.length - off;
      if (size < header) return null;
      if (type === 'moov') {
        const end = Math.min(buf.length, off + size);
        let p = off + header;
        while (p + 8 <= end) {
          const bsize = buf.readUInt32BE(p);
          const btype = buf.subarray(p + 4, p + 8).toString('ascii');
          if (bsize < 8 || p + bsize > end) break;
          if (btype === 'mvhd') {
            const version = buf[p + 8];
            if (version === 1) {
              if (bsize < 40) return null;
              const timescale = buf.readUInt32BE(p + 28);
              const dur = buf.readUInt32BE(p + 32) * 4294967296 + buf.readUInt32BE(p + 36);
              if (!timescale) return null;
              const s = dur / timescale; return Number.isFinite(s) && s > 0 ? s : null;
            }
            if (bsize < 28) return null;
            const timescale = buf.readUInt32BE(p + 20);
            const dur = buf.readUInt32BE(p + 24);
            if (!timescale) return null;
            const s = dur / timescale; return Number.isFinite(s) && s > 0 ? s : null;
          }
          p += bsize;
        }
        return null;
      }
      off += size;
    }
    return null;
  } catch (e) { return null; }
}

function mimeFromName(name) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(name || '');
  return m ? (MIME_BY_EXT[m[1].toLowerCase()] || null) : null;
}

function isValidMediaName(name) {
  return typeof name === 'string' && MEDIA_NAME_RE.test(name) && !name.includes('..');
}

function newMediaName() {
  return crypto.randomBytes(16).toString('hex');
}

class DbStorage {
  constructor(pool) { this.pool = pool; this.driver = 'db'; }
  async save(name, buffer, contentType, userId) {
    await this.pool.query(
      `INSERT INTO media_files(name, user_id, content_type, size, data)
       VALUES($1,$2,$3,$4,$5)
       ON CONFLICT(name) DO UPDATE SET content_type=EXCLUDED.content_type, size=EXCLUDED.size, data=EXCLUDED.data`,
      [name, userId || null, contentType, buffer.length, buffer]);
  }
  async stat(name) {
    const { rows } = await this.pool.query('SELECT content_type, size FROM media_files WHERE name=$1', [name]);
    if (!rows[0]) return null;
    return { contentType: rows[0].content_type, size: Number(rows[0].size) };
  }
  async readRange(name, start, end) {
    const { rows } = await this.pool.query(
      'SELECT substring(data from $2 for $3) AS chunk FROM media_files WHERE name=$1',
      [name, start + 1, end - start + 1]);
    return rows[0] && rows[0].chunk ? rows[0].chunk : null;
  }
}

class LocalStorage {
  constructor(dir) { this.dir = dir; this.driver = 'local'; fs.mkdirSync(dir, { recursive: true }); }
  _p(name) { return path.join(this.dir, name); }
  async save(name, buffer) { await fs.promises.writeFile(this._p(name), buffer); }
  async stat(name) {
    try {
      const st = await fs.promises.stat(this._p(name));
      if (!st.isFile()) return null;
      return { contentType: mimeFromName(name) || 'application/octet-stream', size: st.size };
    } catch { return null; }
  }
  async readRange(name, start, end) {
    let fh;
    try {
      fh = await fs.promises.open(this._p(name), 'r');
      const len = end - start + 1;
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, start);
      return buf.subarray(0, bytesRead);
    } catch { return null; }
    finally { if (fh) await fh.close().catch(() => {}); }
  }
}

class S3Storage {
  constructor(opts) {
    const { S3Client } = require('@aws-sdk/client-s3');
    this.driver = 's3';
    this.bucket = opts.bucket;
    this.client = new S3Client({
      region: opts.region || 'auto',
      endpoint: opts.endpoint || undefined,
      forcePathStyle: !!opts.forcePathStyle,
      credentials: opts.accessKeyId && opts.secretAccessKey
        ? { accessKeyId: opts.accessKeyId, secretAccessKey: opts.secretAccessKey }
        : undefined,
    });
  }
  async save(name, buffer, contentType) {
    const { PutObjectCommand } = require('@aws-sdk/client-s3');
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: name, Body: buffer, ContentType: contentType }));
  }
  async stat(name) {
    const { HeadObjectCommand } = require('@aws-sdk/client-s3');
    try {
      const r = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: name }));
      return { contentType: r.ContentType || mimeFromName(name) || 'application/octet-stream', size: Number(r.ContentLength || 0) };
    } catch (e) {
      if (e && (e.$metadata?.httpStatusCode === 404 || e.name === 'NotFound' || e.name === 'NoSuchKey')) return null;
      throw e;
    }
  }
  async readRange(name, start, end) {
    const { GetObjectCommand } = require('@aws-sdk/client-s3');
    try {
      const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: name, Range: `bytes=${start}-${end}` }));
      return Buffer.from(await r.Body.transformToByteArray());
    } catch (e) {
      if (e && (e.$metadata?.httpStatusCode === 404 || e.name === 'NoSuchKey' || e.name === 'NotFound')) return null;
      throw e;
    }
  }
}

function createStorage({ pool, uploadDir, env = process.env }) {
  const explicit = (env.STORAGE_DRIVER || '').trim().toLowerCase();
  const bucket = env.S3_BUCKET || '';
  let driver = explicit;
  if (!driver) driver = bucket ? 's3' : (env.DATABASE_URL ? 'db' : 'local');
  if (driver === 's3') {
    if (!bucket) throw new Error('STORAGE_DRIVER=s3 requires S3_BUCKET');
    return new S3Storage({
      bucket,
      region: env.S3_REGION,
      endpoint: env.S3_ENDPOINT,
      forcePathStyle: String(env.S3_FORCE_PATH_STYLE || '') === 'true',
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    });
  }
  if (driver === 'local') return new LocalStorage(uploadDir);
  if (driver === 'db') {
    if (!pool) throw new Error('STORAGE_DRIVER=db requires DATABASE_URL');
    return new DbStorage(pool);
  }
  throw new Error('Unknown STORAGE_DRIVER: ' + driver);
}

module.exports = {
  createStorage, detectMediaType, mp4DurationSeconds, mimeFromName, isValidMediaName, newMediaName,
  EXT_BY_MIME, MEDIA_NAME_RE, DbStorage, LocalStorage, S3Storage,
};
