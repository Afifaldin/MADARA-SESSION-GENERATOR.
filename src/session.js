
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pino = require('pino');
const QRCode = require('qrcode');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, BufferJSON } = require('@whiskeysockets/baileys');

const ROOT = path.resolve(__dirname, '..');
const STORE = path.join(ROOT, 'sessions');
const TTL = Math.max(60_000, Number(process.env.SESSION_TTL_MS) || 600_000);
const jobs = new Map();
const activeNumbers = new Map();
const logger = pino({ level: process.env.LOG_LEVEL || 'silent' });

function id() { return crypto.randomBytes(12).toString('hex'); }
function token() { return crypto.randomBytes(32).toString('hex'); }
function ensureStore() { fs.mkdirSync(STORE, { recursive: true, mode: 0o700 }); try { fs.chmodSync(STORE, 0o700); } catch {} }
function cleanNumber(raw) {
  const number = String(raw ?? '').replace(/[^0-9]/g, '');
  if (number.length < 8 || number.length > 15 || number.startsWith('0')) throw new Error('أدخل رقم واتساب مع مفتاح الدولة، بدون + أو صفر البداية المحلي.');
  return number;
}
function findJob(jobId) { const j = jobs.get(String(jobId)); if (!j || j.expiresAt <= Date.now()) return null; return j; }
function publicJob(j) { return { id: j.id, mode: j.mode, status: j.status, code: j.code || undefined, qr: j.qr || undefined, error: j.error || undefined, expiresAt: j.expiresAt }; }
function authorizeDownload(j, supplied) { return !!j && j.status === 'paired' && !j.downloaded && typeof supplied === 'string' && crypto.timingSafeEqual(Buffer.from(j.token), Buffer.from(supplied)); }
async function getCredentials(j) { if (!j || !j.authState?.creds) return null; return JSON.stringify(j.authState.creds, BufferJSON.replacer, 2); }
async function finishDownload(j) { if (!j || j.downloaded) return; j.downloaded = true; await destroyJob(j, 'downloaded'); }
async function destroyJob(j, reason) {
  if (!j || j.closed) return; j.closed = true; clearTimeout(j.expiryTimer);
  if (j.number) activeNumbers.delete(j.number);
  try { if (j.sock) j.sock.end(undefined); } catch {}
  try { if (j.dir && fs.existsSync(j.dir)) fs.rmSync(j.dir, { recursive: true, force: true }); } catch {}
  jobs.delete(j.id);
}
async function createJob(mode, rawNumber) {
  if (mode !== 'pair' && mode !== 'qr') throw new Error('نوع الطلب غير صالح');
  const number = mode === 'pair' ? cleanNumber(rawNumber) : null;
  if (number && activeNumbers.has(number)) throw new Error('هناك طلب ربط نشط لهذا الرقم. انتظر انتهاء الطلب الحالي.');
  ensureStore();
  const job = { id: id(), token: token(), mode, number, status: 'connecting', code: null, qr: null, error: null, expiresAt: Date.now() + TTL, downloaded: false, closed: false, sock: null, authState: null, dir: path.join(STORE, id()) };
  fs.mkdirSync(job.dir, { recursive: true, mode: 0o700 });
  jobs.set(job.id, job); if (number) activeNumbers.set(number, job.id);
  job.expiryTimer = setTimeout(() => destroyJob(job, 'expired').catch(() => {}), TTL); job.expiryTimer.unref?.();
  try {
    const authState = await useMultiFileAuthState(job.dir); job.authState = authState;
    const sock = makeWASocket({ auth: authState.state, logger, printQRInTerminal: false, browser: ['MADARA SESSION GENERATOR', 'Chrome', '1.0'], connectTimeoutMs: 60_000, defaultQueryTimeoutMs: 60_000, syncFullHistory: false, markOnlineOnConnect: false });
    job.sock = sock;
    sock.ev.on('creds.update', authState.saveCreds);
    sock.ev.on('connection.update', async (update) => {
      if (job.closed) return;
      if (update.qr && mode === 'qr') { try { job.qr = await QRCode.toDataURL(update.qr); job.status = 'waiting'; } catch (e) { job.error = 'تعذر توليد رمز QR'; job.status = 'error'; } }
      if (update.connection === 'open') { job.status = 'paired'; job.code = null; job.qr = null; }
      if (update.connection === 'close') {
        const code = update.lastDisconnect?.error?.output?.statusCode;
        if (code !== DisconnectReason.loggedOut && !job.closed && job.status !== 'paired') { job.status = 'error'; job.error = 'انقطع الاتصال. أعد المحاولة.'; }
        else if (code === DisconnectReason.loggedOut && job.status !== 'paired') { job.status = 'error'; job.error = 'تم رفض أو إنهاء الربط من واتساب.'; }
      }
    });
    if (mode === 'pair') {
      job.code = await sock.requestPairingCode(number);
      if (!job.closed && job.status !== 'paired') job.status = 'waiting';
    }
    return publicJob(job);
  } catch (e) { await destroyJob(job, 'failed'); throw new Error(e?.message || 'تعذر إنشاء جلسة واتساب'); }
}
module.exports = { createJob, findJob, publicJob, authorizeDownload, getCredentials, finishDownload };
