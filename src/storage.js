'use strict';
// Durable media storage for WISAL.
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
};
const MIME_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/mp4',
};

const MEDIA_NAME_RE = /^[A-Za-z0-9_-]{8,80}(\.[A-Za-z0-9]{1,8})?$/;

function detectMediaType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  const head6 = buf.subarray(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii');
    return brand === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  }
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/webm';
  return null;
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
  async saveFile(name, filePath, contentType, userId) {
    const buf = await fs.promises.readFile(filePath);
    await this.save(name, buf, contentType, userId);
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
  async saveFile(name, filePath) { await fs.promises.copyFile(filePath, this._p(name)); }
  async openReadStream(name, start, end) {
    const stream = fs.createReadStream(this._p(name), { start, end });
    return await new Promise((resolve, reject) => {
      const onOpen = () => { stream.removeListener('error', onErr); resolve(stream); };
      const onErr = e => { stream.removeListener('open', onOpen); reject(e); };
      stream.once('open', onOpen);
      stream.once('error', onErr);
    });
  }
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
  async saveFile(name, filePath, contentType) {
    const { PutObjectCommand } = require('@aws-sdk/client-s3');
    const st = await fs.promises.stat(filePath);
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket, Key: name, Body: fs.createReadStream(filePath),
      ContentLength: st.size, ContentType: contentType,
    }));
  }
  async openReadStream(name, start, end) {
    const { GetObjectCommand } = require('@aws-sdk/client-s3');
    try {
      const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: name, Range: `bytes=${start}-${end}` }));
      const body = r.Body;
      if (body && typeof body.pipe === 'function') return body;
      if (body && typeof body.transformToWebStream === 'function') {
        const { Readable } = require('stream');
        return Readable.fromWeb(body.transformToWebStream());
      }
      return null;
    } catch (e) {
      if (e && (e.$metadata?.httpStatusCode === 404 || e.name === 'NoSuchKey' || e.name === 'NotFound')) return null;
      throw e;
    }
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
  createStorage, detectMediaType, mimeFromName, isValidMediaName, newMediaName,
  EXT_BY_MIME, MEDIA_NAME_RE, DbStorage, LocalStorage,
};
