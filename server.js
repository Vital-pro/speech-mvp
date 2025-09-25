// server.js
// Master: Express + загрузка/конвертация + IPC к asr-worker (Vosk).
// Новое:
// - POST /api/upload-audio-async -> 202 + taskId, фоновая обработка, коллбек в Telegram (если указан TELEGRAM_CALLBACK_URL)
// - GET  /api/tasks/:id -> статус/результат (если коллбек не настроен)
// Лимиты: длительность до 15 сек (FFmpeg -t 15), файл ≤ 3 МБ.

const path = require('path'); // важно: path раньше, чем используем
const { fork } = require('child_process');

const express = require('express');
const cors = require('cors');
const morgan = require('morgan');

const fs = require('fs-extra');
const multer = require('multer');
const { execFile } = require('child_process');
const { randomUUID } = require('crypto');
const ffmpegPath = require('@ffmpeg-installer/ffmpeg').path;

// ENV (задашь позже): адрес бэкенда Telegram, куда отправлять результат
const TELEGRAM_CALLBACK_URL = process.env.TELEGRAM_CALLBACK_URL || ''; // например: 'https://your-telegram-backend.example.com/asr-callback'
const CALLBACK_HMAC_SECRET = process.env.CALLBACK_HMAC_SECRET || ''; // по желанию: секрет для подписи (добавим на следующем шаге)

const app = express();
app.use(morgan('dev'));
app.use(express.json({ limit: '256kb' }));
app.use(express.urlencoded({ extended: true }));
app.use(cors());

// ----- Пути -----
const PUBLIC_DIR = path.join(__dirname, 'public');
const TMP_DIR = path.join(__dirname, 'tmp');
fs.ensureDirSync(PUBLIC_DIR);
fs.ensureDirSync(TMP_DIR);

// ----- Статика -----
app.use(express.static(PUBLIC_DIR));

// ----- Health -----
app.get('/api/health', (req, res) => {
  res.json({ ok: true, message: 'Server is up' });
});

// ====== Грамматика (whitelist) ======
let currentGrammarList = []; // ["молоко","сыр чеддер","добавить помидоры"]

app.get('/api/grammar', (req, res) => {
  res.json({ ok: true, grammar: currentGrammarList });
});

app.post('/api/grammar', (req, res) => {
  try {
    let list = [];
    if (Array.isArray(req.body.grammar)) {
      list = req.body.grammar;
    } else if (typeof req.body.grammarText === 'string') {
      list = req.body.grammarText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
    } else {
      return res
        .status(400)
        .json({
          ok: false,
          error: 'Передайте grammar: string[] или grammarText: string',
        });
    }

    const cleaned = list
      .map((s) => s.normalize('NFC'))
      .map((s) => s.replace(/[^\p{L}\p{N}\s\-.,]/gu, '')) // буквы/цифры/пробел/дефис/точка/запятая
      .map((s) => s.trim())
      .filter(Boolean);

    if (cleaned.length > 5000) {
      return res
        .status(413)
        .json({ ok: false, error: 'Слишком большая грамматика (>5000 строк)' });
    }

    currentGrammarList = cleaned;
    try {
      worker.send({ cmd: 'setGrammar', grammar: currentGrammarList });
    } catch {}
    res.json({ ok: true, count: cleaned.length });
  } catch {
    res.status(500).json({ ok: false, error: 'Ошибка обработки грамматики' });
  }
});

// ====== Загрузка файлов (короткие записи до 3 МБ) ======
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, TMP_DIR),
    filename: (req, file, cb) => {
      const id = randomUUID();
      const mt = (file.mimetype || '').toLowerCase();
      let ext = '.webm';
      if (mt.includes('ogg')) ext = '.ogg';
      else if (mt.includes('mp4') || mt.includes('aac')) ext = '.mp4';
      cb(null, id + ext);
    },
  }),
  limits: {
    files: 1,
    fileSize: 3 * 1024 * 1024, // 3 МБ — жёсткий лимит
  },
  fileFilter: (req, file, cb) => {
    const mt = (file.mimetype || '').toLowerCase();
    const allow =
      mt.startsWith('audio/webm') ||
      mt.startsWith('audio/ogg') ||
      mt.startsWith('audio/mp4') ||
      mt.startsWith('audio/aac');
    if (!allow)
      return cb(new Error('Ожидается audio/webm|ogg|mp4|aac (≤3 МБ)'));
    cb(null, true);
  },
});

// ====== FFmpeg: конвертация + фильтры + обрезка до 15 сек (с fallback) ======
function convertToWav16kMono(srcPath, dstPath) {
  return new Promise((resolve, reject) => {
    const filter1 =
      'aresample=16000,' +
      'aformat=sample_fmts=s16:channel_layouts=mono,' +
      'highpass=f=80,' +
      'dynaudnorm=f=21:g=7,' + // нечётное окно
      'silenceremove=start_periods=1:start_duration=0.3:start_threshold=-40dB:' +
      'stop_periods=1:stop_duration=0.3:stop_threshold=-40dB';

    const args1 = [
      '-y',
      '-t',
      '15', // жёстко режем до 15 сек
      '-i',
      srcPath,
      '-af',
      filter1,
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'pcm_s16le',
      dstPath,
    ];

    execFile(ffmpegPath, args1, (error, _stdout, stderr) => {
      if (!error) return resolve(dstPath);

      const stderrText = String(stderr || error?.message || '').toLowerCase();
      const needFallback =
        stderrText.includes('dynaudnorm') ||
        stderrText.includes('invalid') ||
        stderrText.includes('error initializing filter');

      if (!needFallback) {
        return reject(new Error(`FFmpeg error: ${stderr || error.message}`));
      }

      const filter2 =
        'aresample=16000,' +
        'aformat=sample_fmts=s16:channel_layouts=mono,' +
        'highpass=f=80,' +
        'acompressor=threshold=-18dB:ratio=2:attack=20:release=250,' +
        'alimiter=limit=-1dB,' +
        'silenceremove=start_periods=1:start_duration=0.3:start_threshold=-40dB:' +
        'stop_periods=1:stop_duration=0.3:stop_threshold=-40dB';

      const args2 = [
        '-y',
        '-t',
        '15',
        '-i',
        srcPath,
        '-af',
        filter2,
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'pcm_s16le',
        dstPath,
      ];

      execFile(ffmpegPath, args2, (error2, _stdout2, stderr2) => {
        if (error2) {
          return reject(
            new Error(`FFmpeg error (fallback): ${stderr2 || error2.message}`)
          );
        }
        resolve(dstPath);
      });
    });
  });
}

// ====== IPC: поднимаем воркера Vosk ======
const worker = fork(path.join(__dirname, 'asr-worker.js'));
let workerReady = false;

worker.on('message', (msg) => {
  const { id, ok, result, error, ready } = msg || {};
  if (ready) {
    workerReady = true;
    console.log('[Master] ASR worker ready');
    return;
  }
  if (!id) return;
  const slot = pending.get(id);
  if (!slot) return;
  if (ok) slot.resolve(result);
  else slot.reject(new Error(error || 'ASR error'));
  pending.delete(id);
});

worker.on('exit', (code) => {
  workerReady = false;
  console.error('[Master] ASR worker exited with code:', code);
});

// ====== Промисы по id + ограничение параллелизма ======
let reqId = 0;
const pending = new Map();

const MAX_CONCURRENCY = 10;
let activeCount = 0;
const queue = []; // [{ run, resolve, reject }]

function runNext() {
  if (activeCount >= MAX_CONCURRENCY) return;
  const task = queue.shift();
  if (!task) return;
  activeCount++;
  (async () => {
    try {
      const result = await task.run();
      task.resolve(result);
    } catch (e) {
      task.reject(e);
    } finally {
      activeCount--;
      runNext();
    }
  })();
}

function withSemaphore(fn) {
  return new Promise((resolve, reject) => {
    queue.push({ run: fn, resolve, reject });
    runNext();
  });
}

const RECOG_TIMEOUT_MS = 30_000;

function recognizeInWorker(wavPath) {
  return withSemaphore(
    () =>
      new Promise((resolve, reject) => {
        const id = ++reqId;
        pending.set(id, { resolve, reject });

        const timer = setTimeout(() => {
          if (pending.has(id)) {
            pending.get(id).reject(new Error('ASR timeout'));
            pending.delete(id);
          }
        }, RECOG_TIMEOUT_MS);

        try {
          worker.send({ cmd: 'recognize', id, wavPath });
        } catch (e) {
          clearTimeout(timer);
          pending.delete(id);
          return reject(e);
        }

        const slot = pending.get(id);
        if (slot) {
          pending.set(id, {
            resolve: (v) => {
              clearTimeout(timer);
              resolve(v);
            },
            reject: (e) => {
              clearTimeout(timer);
              reject(e);
            },
          });
        }
      })
  );
}

// ====== Статус ASR ======
app.get('/api/asr-status', (req, res) => {
  res.json({
    ok: true,
    workerReady,
    active: activeCount,
    queued: queue.length,
    maxConcurrency: MAX_CONCURRENCY,
  });
});

// ====== Асинхронные задачи (in-memory storage для MVP) ======
const tasks = new Map(); // id -> { status: 'queued'|'processing'|'done'|'error', result?, error? }

// GET /api/tasks/:id — посмотреть статус/результат (если нет коллбека)
app.get('/api/tasks/:id', (req, res) => {
  const t = tasks.get(req.params.id);
  if (!t) return res.status(404).json({ ok: false, error: 'Task not found' });
  res.json({ ok: true, id: req.params.id, ...t });
});

// ====== Helpers ======
async function postCallback(url, payload) {
  // Node 18+ имеет глобальный fetch
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type':
        'application/json' /*, 'X-Signature': ... (добавим позже)*/,
    },
    body: JSON.stringify(payload),
  });
  return res.ok;
}

async function processTask(taskId, storedInputPath) {
  tasks.set(taskId, { status: 'processing' });

  const baseName = path.parse(storedInputPath).name;
  const wavPath = path.join(TMP_DIR, `${baseName}.wav`);

  try {
    // 1) Конвертация (15 сек + фильтры)
    await convertToWav16kMono(storedInputPath, wavPath);
    try {
      await fs.remove(storedInputPath);
    } catch {}

    // 2) Распознавание
    const result = await recognizeInWorker(wavPath);
    const text = result && result.text ? String(result.text).trim() : '';
    const alternatives = Array.isArray(result?.alternatives)
      ? result.alternatives
      : [];
    const words = Array.isArray(result?.result) ? result.result : [];

    try {
      await fs.remove(wavPath);
    } catch {}

    const payload = {
      ok: true,
      taskId,
      result: { text, alternatives, words },
    };

    // 3) Если есть TELEGRAM_CALLBACK_URL — отправим результат туда
    if (TELEGRAM_CALLBACK_URL) {
      try {
        await postCallback(TELEGRAM_CALLBACK_URL, payload);
      } catch {}
    }

    // 4) Сохраним (для GET /api/tasks/:id) — удобно при тестах/если коллбек не настроен
    tasks.set(taskId, { status: 'done', result: payload.result });
  } catch (e) {
    try {
      await fs.remove(storedInputPath);
    } catch {}
    try {
      await fs.remove(wavPath);
    } catch {}

    const errPayload = { ok: false, taskId, error: e.message || String(e) };
    if (TELEGRAM_CALLBACK_URL) {
      try {
        await postCallback(TELEGRAM_CALLBACK_URL, errPayload);
      } catch {}
    }
    tasks.set(taskId, { status: 'error', error: errPayload.error });
  }
}

// ====== Новый асинхронный эндпоинт ======
// Клиент получает 202 + taskId и может:
// - ждать коллбек в Telegram (если настроен TELEGRAM_CALLBACK_URL)
// - или опрашивать GET /api/tasks/:id
app.post(
  '/api/upload-audio-async',
  upload.single('audio'),
  async (req, res, next) => {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: 'Файл не получен' });
    }

    const taskId = randomUUID();
    tasks.set(taskId, { status: 'queued' });

    // Отвечаем сразу 202 Accepted
    res.status(202).json({ ok: true, taskId });

    // Фон: обработка (не ждём)
    processTask(taskId, req.file.path).catch(() => {});
  }
);

// ----- 404 для /api -----
app.use('/api', (req, res) => {
  res.status(404).json({ ok: false, error: 'Not found' });
});

// ----- Глобальный обработчик ошибок (последний) -----
app.use((err, req, res, next) => {
  console.error('UNCAUGHT ERROR:', err);
  res.status(500).json({ ok: false, error: 'Internal Server Error' });
});

const PORT = 3000;
app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
