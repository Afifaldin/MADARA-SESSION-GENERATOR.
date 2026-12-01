

'use strict';

const express = require('express');
const path = require('path');

const {
  createJob,
  findJob,
  publicJob,
  authorizeDownload,
  getCredentials,
  finishDownload
} = require('./src/sessions');

const app = express();

app.disable('x-powered-by');

app.use(express.json({ limit: '8kb' }));

// Security headers
app.use((req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.set('Pragma', 'no-cache');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'no-referrer');
  res.set(
    'Content-Security-Policy',
    "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'"
  );
  next();
});

// Static website
app.use(express.static(path.join(__dirname, 'public')));

// Health check
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'MADARA SESSION GENERATOR'
  });
});

// Create pairing-code session
app.post('/api/pair', async (req, res) => {
  try {
    const job = await createJob('pair', req.body?.number);
    const internal = findJob(job.id);

    if (!internal) {
      return res.status(500).json({
        error: 'تعذر إنشاء طلب الربط.'
      });
    }

    return res.status(201).json({
      ...job,
      token: internal.token
    });

  } catch (e) {
    console.error('Pair session creation failed:', e);

    return res.status(400).json({
      error: e.message || 'تعذر بدء طلب الربط.'
    });
  }
});

// Create QR session
app.post('/api/qr', async (_req, res) => {
  try {
    const job = await createJob('qr');
    const internal = findJob(job.id);

    if (!internal) {
      return res.status(500).json({
        error: 'تعذر إنشاء طلب QR.'
      });
    }

    return res.status(201).json({
      ...job,
      token: internal.token
    });

  } catch (e) {
    console.error('QR session creation failed:', e);

    return res.status(503).json({
      error: e.message || 'تعذر بدء طلب QR.'
    });
  }
});

// Check session status
app.get('/api/status/:id', (req, res) => {
  try {
    const job = findJob(req.params.id);

    if (!job) {
      return res.status(404).json({
        error: 'انتهت صلاحية الطلب أو غير موجود.'
      });
    }

    return res.json(publicJob(job));

  } catch (e) {
    console.error('Status check failed:', e);

    return res.status(500).json({
      error: 'تعذر التحقق من حالة الطلب.'
    });
  }
});

// Download session credentials
app.get('/api/download/:id', async (req, res) => {
  try {
    const job = findJob(req.params.id);

    if (!authorizeDownload(job, req.query.token)) {
      return res.status(403).json({
        error: 'الجلسة لم تكتمل أو رابط التنزيل غير صالح.'
      });
    }

    const data = await getCredentials(job);

    if (!data) {
      return res.status(409).json({
        error: 'ملف بيانات الجلسة لم يجهز بعد.'
      });
    }

    res.set('Content-Type', 'application/json; charset=utf-8');
    res.set(
      'Content-Disposition',
      'attachment; filename="creds.json"'
    );

    res.send(data);

    res.on('finish', () => {
      if (res.statusCode === 200) {
        finishDownload(job).catch(e => {
          console.error('Session cleanup after download failed:', e);
        });
      }
    });

  } catch (e) {
    console.error('Session download failed:', e);

    if (!res.headersSent) {
      return res.status(500).json({
        error: 'حدث خطأ أثناء تنزيل بيانات الجلسة.'
      });
    }
  }
});

// Website fallback
app.get('*', (_req, res) => {
  res.sendFile(
    path.join(__dirname, 'public', 'index.html')
  );
});

// Start server
const PORT = Number(process.env.PORT) || 10000;

app.listen(PORT, '0.0.0.0', () => {
  console.log(
    `MADARA SESSION GENERATOR listening on ${PORT}`
  );
});
