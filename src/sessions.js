

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pino = require('pino');
const QRCode = require('qrcode');

const ROOT = path.resolve(__dirname, '..');
const STORE = path.join(ROOT, 'sessions');
const TTL = Math.max(60000, Number(process.env.SESSION_TTL_MS) || 600000);
const PAIR_DELAY = Math.max(1500, Number(process.env.PAIR_DELAY_MS) || 3000);
const MAX_RECONNECTS = 5;

const jobs = new Map();
const activeNumbers = new Map();
const logger = pino({ level: process.env.LOG_LEVEL || 'info' });

let baileysPromise;

async function loadBaileys() {
  if (!baileysPromise) {
    baileysPromise = import('@whiskeysockets/baileys');
  }

  return baileysPromise;
}

function id() {
  return crypto.randomBytes(12).toString('hex');
}

function token() {
  return crypto.randomBytes(32).toString('hex');
}

function ensureStore() {
  fs.mkdirSync(STORE, { recursive: true, mode: 0o700 });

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

function findJob(jobId) {
  const job = jobs.get(String(jobId));

  if (!job || job.expiresAt <= Date.now()) {
    return null;
  }

  return job;
}

function publicJob(job) {
  return {
    id: job.id,
    mode: job.mode,
    status: job.status,
    code: job.code || undefined,
    qr: job.qr || undefined,
    error: job.error || undefined,
    expiresAt: job.expiresAt
  };
}

function authorizeDownload(job, supplied) {
  if (
    !job ||
    job.status !== 'paired' ||
    job.downloaded ||
    typeof supplied !== 'string'
  ) {
    return false;
  }

  const a = Buffer.from(job.token);
  const b = Buffer.from(supplied);

  return (
    a.length === b.length &&
    crypto.timingSafeEqual(a, b)
  );
}

async function getCredentials(job) {
  if (!job || !job.authState?.state?.creds) {
    return null;
  }

  const { BufferJSON } = await loadBaileys();

  return JSON.stringify(
    job.authState.state.creds,
    BufferJSON.replacer,
    2
  );
}

async function finishDownload(job) {
  if (!job || job.downloaded) return;

  job.downloaded = true;

  await destroyJob(job, 'downloaded');
}

async function destroyJob(job, reason) {
  if (!job || job.closed) return;

  job.closed = true;

  clearTimeout(job.expiryTimer);
  clearTimeout(job.pairTimer);
  clearTimeout(job.reconnectTimer);

  if (job.number) {
    activeNumbers.delete(job.number);
  }

  try {
    if (job.sock) {
      job.sock.end(undefined);
    }
  } catch (e) {
    logger.error(
      { err: e, jobId: job.id },
      'Socket cleanup failed'
    );
  }

  try {
    if (job.dir && fs.existsSync(job.dir)) {
      fs.rmSync(job.dir, {
        recursive: true,
        force: true
      });
    }
  } catch (e) {
    logger.error(
      { err: e, jobId: job.id },
      'Session cleanup failed'
    );
  }

  jobs.delete(job.id);

  logger.info(
    { jobId: job.id, reason },
    'Session job destroyed'
  );
}

async function createJob(mode, rawNumber) {
  if (mode !== 'pair' && mode !== 'qr') {
    throw new Error('نوع الطلب غير صالح');
  }

  const number = mode === 'pair'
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
    reconnectTimer: null,
    expiryTimer: null,
    reconnects: 0,
    pairingRequested: false,
    pairRequestInFlight: false,
    dir: path.join(STORE, id()),
    version: undefined,
    baileys: null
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
    const baileys = await loadBaileys();

    job.baileys = baileys;

    const authState = await baileys.useMultiFileAuthState(
      job.dir
    );

    job.authState = authState;

    await startSocket(job);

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
        stack: e?.stack
      },
      'Failed to create WhatsApp session'
    );

    throw new Error(
      e?.message || 'تعذر إنشاء جلسة واتساب'
    );
  }
}

async function startSocket(job) {
  if (job.closed) return;

  const {
    default: makeWASocket,
    DisconnectReason,
    fetchLatestWaWebVersion
  } = job.baileys;

  // جلب إصدار WhatsApp Web الحي قبل إنشاء الاتصال
  let liveVersion;

  try {
    if (typeof fetchLatestWaWebVersion !== 'function') {
      throw new Error(
        'fetchLatestWaWebVersion is not available in this Baileys version'
      );
    }

    const result = await fetchLatestWaWebVersion();

    if (
      !result ||
      !Array.isArray(result.version) ||
      result.version.length !== 3 ||
      !result.version.every(Number.isInteger)
    ) {
      throw new Error(
        'Invalid WhatsApp Web version response'
      );
    }

    liveVersion = result.version;
    job.version = liveVersion;

    logger.info(
      {
        jobId: job.id,
        waVersion: liveVersion,
        isLatest: result.isLatest
      },
      'Using live WhatsApp Web version'
    );

  } catch (e) {
    logger.error(
      {
        jobId: job.id,
        message: e?.message,
        stack: e?.stack
      },
      'Failed to fetch live WhatsApp Web version'
    );

    throw new Error(
      'تعذر جلب إصدار واتساب الحالي. تحقق من اتصال الخادم وحاول مجددًا.'
    );
  }

  if (job.closed) return;

  const options = {
    auth: job.authState.state,
    logger,
    version: liveVersion,
    browser: ['Ubuntu', 'Chrome', '20.0.04'],
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    syncFullHistory: false,
    markOnlineOnConnect: false
  };

  const sock = makeWASocket(options);

  job.sock = sock;

  sock.ev.on('creds.update', () => {
    job.authState.saveCreds().catch(e => {
      logger.error(
        { jobId: job.id, err: e },
        'Credentials save failed'
      );
    });
  });

  async function requestCodeOnce() {
    if (
      job.closed ||
      job.mode !== 'pair' ||
      job.pairingRequested ||
      job.pairRequestInFlight ||
      job.status === 'paired'
    ) {
      return;
    }

    job.pairRequestInFlight = true;

    try {
      if (job.authState.state.creds.registered) {
        return;
      }

      const code = await sock.requestPairingCode(
        job.number
      );

      if (job.closed || job.status === 'paired') {
        return;
      }

      job.pairingRequested = true;
      job.code = code;
      job.status = 'waiting';
      job.error = null;

      logger.info(
        { jobId: job.id },
        'Pairing code generated'
      );

    } catch (e) {
      if (!job.closed) {
        job.status = 'error';
        job.code = null;
        job.error =
          'تعذر طلب رمز الربط. حاول مرة أخرى بعد قليل.';
      }

      logger.error(
        {
          jobId: job.id,
          message: e?.message,
          stack: e?.stack,
          output: e?.output
        },
        'Pairing code request failed'
      );

    } finally {
      job.pairRequestInFlight = false;
    }
  }

  sock.ev.on('connection.update', async update => {
    if (job.closed || job.sock !== sock) {
      return;
    }

    if (update.qr && job.mode === 'qr') {
      try {
        job.qr = await QRCode.toDataURL(update.qr);

        if (!job.closed && job.status !== 'paired') {
          job.status = 'waiting';
          job.error = null;
        }

      } catch (e) {
        job.status = 'error';
        job.error = 'تعذر توليد رمز QR.';

        logger.error(
          { jobId: job.id, message: e?.message },
          'QR generation failed'
        );
      }
    }

    if (
      job.mode === 'pair' &&
      (update.qr || update.connection === 'connecting')
    ) {
      if (
        !job.pairingRequested &&
        !job.pairRequestInFlight &&
        !job.pairTimer
      ) {
        job.pairTimer = setTimeout(() => {
          job.pairTimer = null;

          requestCodeOnce().catch(e => {
            logger.error(
              { jobId: job.id, err: e },
              'Pair code task failed'
            );
          });

        }, update.qr ? 500 : PAIR_DELAY);

        job.pairTimer.unref?.();
      }
    }

    if (update.connection === 'open') {
      clearTimeout(job.pairTimer);
      job.pairTimer = null;

      job.status = 'paired';
      job.code = null;
      job.qr = null;
      job.error = null;

      logger.info(
        { jobId: job.id },
        'WhatsApp connection opened'
      );
    }

    if (update.connection === 'close') {
      clearTimeout(job.pairTimer);
      job.pairTimer = null;

      const err = update.lastDisconnect?.error;
      const code = err?.output?.statusCode;

      logger.warn(
        {
          jobId: job.id,
          disconnectCode: code,
          message: err?.message,
          stack: err?.stack,
          output: err?.output
        },
        'WhatsApp socket closed'
      );

      if (
        code === DisconnectReason.restartRequired &&
        job.authState.state.creds.registered &&
        job.reconnects < MAX_RECONNECTS
      ) {
        job.reconnects++;

        job.status = 'connecting';
        job.code = null;
        job.qr = null;
        job.error = null;

        const delay = Math.min(
          1000 * job.reconnects,
          5000
        );

        job.reconnectTimer = setTimeout(() => {
          startSocket(job).catch(e => {
            logger.error(
              { jobId: job.id, err: e },
              'Restart-required reconnect failed'
            );

            if (!job.closed) {
              job.status = 'error';
              job.error =
                'تعذرت إعادة الاتصال بواتساب. حاول إنشاء جلسة جديدة.';
            }
          });
        }, delay);

        job.reconnectTimer.unref?.();

        return;
      }

      if (!job.closed && job.status !== 'paired') {
        job.status = 'error';
        job.code = null;
        job.qr = null;

        job.error =
          code === DisconnectReason.loggedOut
            ? 'تم إنهاء جلسة واتساب. حاول إنشاء جلسة جديدة.'
            : 'انقطع اتصال واتساب. حاول مرة أخرى.';
      }
    }
  });
}

module.exports = {
  createJob,
  findJob,
  publicJob,
  authorizeDownload,
  getCredentials,
  finishDownload
};
