

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pino = require('pino');
const QRCode = require('qrcode');

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  BufferJSON
} = require('@whiskeysockets/baileys');

const ROOT = path.resolve(__dirname, '..');
const STORE = path.join(ROOT, 'sessions');

const TTL = Math.max(
  60_000,
  Number(process.env.SESSION_TTL_MS) || 600_000
);

const PAIR_DELAY = Math.max(
  1000,
  Number(process.env.PAIR_DELAY_MS) || 2500
);

const jobs = new Map();
const activeNumbers = new Map();

// تفعيل السجل التفصيلي
const logger = pino({
  level: process.env.LOG_LEVEL || 'info'
});

// ==============================
// Helpers
// ==============================

function id() {
  return crypto.randomBytes(12).toString('hex');
}

function token() {
  return crypto.randomBytes(32).toString('hex');
}

function ensureStore() {
  fs.mkdirSync(STORE, {
    recursive: true,
    mode: 0o700
  });

  try {
    fs.chmodSync(STORE, 0o700);
  } catch {}
}

function cleanNumber(raw) {
  const number = String(raw ?? '').replace(/[^0-9]/g, '');

  if (
    number.length < 8 ||
    number.length > 15 ||
    number.startsWith('0')
  ) {
    throw new Error(
      'أدخل رقم واتساب مع مفتاح الدولة، بدون + أو صفر البداية المحلي.'
    );
  }

  return number;
}

// ==============================
// Job management
// ==============================

function findJob(jobId) {
  const j = jobs.get(String(jobId));

  if (!j || j.expiresAt <= Date.now()) {
    return null;
  }

  return j;
}

function publicJob(j) {
  return {
    id: j.id,
    mode: j.mode,
    status: j.status,
    code: j.code || undefined,
    qr: j.qr || undefined,
    error: j.error || undefined,
    expiresAt: j.expiresAt
  };
}

function authorizeDownload(j, supplied) {
  if (
    !j ||
    j.status !== 'paired' ||
    j.downloaded ||
    typeof supplied !== 'string'
  ) {
    return false;
  }

  const a = Buffer.from(j.token);
  const b = Buffer.from(supplied);

  if (a.length !== b.length) {
    return false;
  }

  return crypto.timingSafeEqual(a, b);
}

async function getCredentials(j) {
  if (!j || !j.authState?.creds) {
    return null;
  }

  return JSON.stringify(
    j.authState.creds,
    BufferJSON.replacer,
    2
  );
}

async function finishDownload(j) {
  if (!j || j.downloaded) return;

  j.downloaded = true;

  await destroyJob(j, 'downloaded');
}

// ==============================
// Cleanup
// ==============================

async function destroyJob(j, reason) {
  if (!j || j.closed) return;

  j.closed = true;

  clearTimeout(j.expiryTimer);
  clearTimeout(j.pairTimer);

  if (j.number) {
    activeNumbers.delete(j.number);
  }

  try {
    if (j.sock) {
      j.sock.end(undefined);
    }
  } catch (e) {
    logger.error(
      { err: e, jobId: j.id },
      'Socket cleanup failed'
    );
  }

  try {
    if (j.dir && fs.existsSync(j.dir)) {
      fs.rmSync(j.dir, {
        recursive: true,
        force: true
      });
    }
  } catch (e) {
    logger.error(
      { err: e, jobId: j.id },
      'Session cleanup failed'
    );
  }

  jobs.delete(j.id);

  logger.info(
    { jobId: j.id, reason },
    'Session job destroyed'
  );
}

// ==============================
// Create session job
// ==============================

async function createJob(mode, rawNumber) {
  if (mode !== 'pair' && mode !== 'qr') {
    throw new Error('نوع الطلب غير صالح');
  }

  const number =
    mode === 'pair'
      ? cleanNumber(rawNumber)
      : null;

  if (number && activeNumbers.has(number)) {
    throw new Error(
      'هناك طلب ربط نشط لهذا الرقم. انتظر انتهاء الطلب الحالي.'
    );
  }

  ensureStore();

  const job = {
    id: id(),
    token: token(),

    mode,
    number,

    status: 'connecting',

    code: null,
    qr: null,
    error: null,

    expiresAt: Date.now() + TTL,

    downloaded: false,
    closed: false,

    sock: null,
    authState: null,

    pairTimer: null,
    expiryTimer: null,

    dir: path.join(STORE, id())
  };

  fs.mkdirSync(job.dir, {
    recursive: true,
    mode: 0o700
  });

  jobs.set(job.id, job);

  if (number) {
    activeNumbers.set(number, job.id);
  }

  job.expiryTimer = setTimeout(() => {
    destroyJob(job, 'expired').catch(() => {});
  }, TTL);

  job.expiryTimer.unref?.();

  try {
    // ==========================
    // Authentication
    // ==========================

    const authState = await useMultiFileAuthState(job.dir);

    job.authState = authState;

    // ==========================
    // WhatsApp Socket
    // ==========================

    const sock = makeWASocket({
      auth: authState.state,
      logger,

      printQRInTerminal: false,

      browser: [
        'MADARA SESSION GENERATOR',
        'Chrome',
        '1.0'
      ],

      connectTimeoutMs: 60_000,
      defaultQueryTimeoutMs: 60_000,

      syncFullHistory: false,
      markOnlineOnConnect: false
    });

    job.sock = sock;

    // حفظ تحديثات بيانات المصادقة
    sock.ev.on(
      'creds.update',
      authState.saveCreds
    );

    // ==========================
    // Pairing Code
    // ==========================

    let pairingRequested = false;

    async function requestCodeOnce() {
      if (
        pairingRequested ||
        job.closed ||
        job.status === 'paired' ||
        mode !== 'pair'
      ) {
        return;
      }

      pairingRequested = true;

      logger.info(
        { jobId: job.id },
        'Requesting WhatsApp pairing code'
      );

      try {
        const code = await sock.requestPairingCode(number);

        if (job.closed || job.status === 'paired') {
          return;
        }

        job.code = code;
        job.status = 'waiting';
        job.error = null;

        logger.info(
          { jobId: job.id },
          'Pairing code generated successfully'
        );

      } catch (e) {
        if (job.closed) return;

        job.status = 'error';
        job.code = null;

        job.error =
          'تعذر طلب رمز الربط. حاول مرة أخرى بعد قليل.';

        logger.error(
          {
            jobId: job.id,
            message: e?.message,
            stack: e?.stack,
            output: e?.output
          },
          'Pairing code request failed'
        );
      }
    }

    // ==========================
    // Connection Events
    // ==========================

    sock.ev.on('connection.update', async (update) => {
      if (job.closed) return;

      // QR mode
      if (update.qr && mode === 'qr') {
        try {
          job.qr = await QRCode.toDataURL(update.qr);

          if (!job.closed && job.status !== 'paired') {
            job.status = 'waiting';
            job.error = null;
          }

          logger.info(
            { jobId: job.id },
            'QR code generated'
          );

        } catch (e) {
          if (!job.closed) {
            job.status = 'error';
            job.error = 'تعذر توليد رمز QR.';
          }

          logger.error(
            {
              jobId: job.id,
              message: e?.message,
              stack: e?.stack
            },
            'QR generation failed'
          );
        }
      }

      // Pair mode
      if (
        update.connection === 'connecting' &&
        mode === 'pair'
      ) {
        if (!job.pairTimer && !pairingRequested) {
          job.pairTimer = setTimeout(() => {
            job.pairTimer = null;

            requestCodeOnce().catch((e) => {
              logger.error(
                {
                  jobId: job.id,
                  message: e?.message,
                  stack: e?.stack
                },
                'Pair code task failed'
              );
            });
          }, PAIR_DELAY);

          job.pairTimer.unref?.();
        }
      }

      // Connected
      if (update.connection === 'open') {
        clearTimeout(job.pairTimer);
        job.pairTimer = null;

        job.status = 'paired';
        job.code = null;
        job.qr = null;
        job.error = null;

        logger.info(
          { jobId: job.id },
          'WhatsApp connection opened successfully'
        );
      }

      // Disconnected
      if (update.connection === 'close') {
        clearTimeout(job.pairTimer);
        job.pairTimer = null;

        const disconnectError =
          update.lastDisconnect?.error;

        const disconnectCode =
          disconnectError?.output?.statusCode;

        const disconnectMessage =
          disconnectError?.message;

        const disconnectStack =
          disconnectError?.stack;

        const disconnectOutput =
          disconnectError?.output;

        if (!job.closed && job.status !== 'paired') {
          job.status = 'error';
          job.code = null;
          job.qr = null;

          if (
            disconnectCode === DisconnectReason.loggedOut
          ) {
            job.error =
              'تم إنهاء جلسة واتساب. حاول إنشاء جلسة جديدة.';
          } else {
            job.error =
              'انقطع اتصال واتساب. حاول مرة أخرى.';
          }
        }

        // سجل تفاصيل الانقطاع في Render
        logger.error(
          {
            jobId: job.id,
            disconnectCode,
            error: disconnectMessage,
            stack: disconnectStack,
            output: disconnectOutput,
            disconnectReason:
              disconnectError?.name
          },
          'WhatsApp connection closed'
        );
      }
    });

    logger.info(
      {
        jobId: job.id,
        mode
      },
      'WhatsApp session job created'
    );

    return publicJob(job);

  } catch (e) {
    await destroyJob(job, 'failed');

    logger.error(
      {
        message: e?.message,
        stack: e?.stack,
        output: e?.output
      },
      'Failed to create WhatsApp session'
    );

    throw new Error(
      e?.message || 'تعذر إنشاء جلسة واتساب'
    );
  }
}

// ==============================
// Exports
// ==============================

module.exports = {
  createJob,
  findJob,
  publicJob,
  authorizeDownload,
  getCredentials,
  finishDownload
};
