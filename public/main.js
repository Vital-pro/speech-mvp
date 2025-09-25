// public/main.js
// Обновлено для асинхронного эндпоинта /api/upload-audio-async
// + авто-стоп 15 сек
// + проверка размера ≤ 3 МБ
// + опрос статуса задачи по /api/tasks/:id

// ========= Проверка /api/health =========
const btn = document.getElementById('btn');
const out = document.getElementById('out');

btn?.addEventListener('click', async () => {
  out.textContent = 'Запрос...';
  try {
    const res = await fetch('/api/health');
    const data = await res.json();
    out.textContent = JSON.stringify(data, null, 2);
  } catch (e) {
    out.textContent = 'Ошибка запроса: ' + e.message;
  }
});

// ========= Запись аудио =========
const recStatus = document.getElementById('rec-status');
const recToggle = document.getElementById('rec-toggle');
const recInfo = document.getElementById('rec-info');
const player = document.getElementById('player');
const sendBtn = document.getElementById('send-server');
const serverAnswer = document.getElementById('server-answer');

let mediaRecorder = null;
let chunks = [];
let lastBlob = null;
let startTs = 0;
let stopTimer = null;

const MAX_REC_MS = 15_000; // авто-стоп через 15 сек (как на сервере)
const MAX_SIZE_BYTES = 3 * 1024 * 1024; // ≤ 3 МБ

function setStatus(text) {
  if (recStatus) recStatus.textContent = 'Статус: ' + text;
}

function pickSupportedMime() {
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/ogg',
    'audio/mp4', // для iOS/Safari
    'audio/aac',
  ];
  if (!('MediaRecorder' in window)) return '';
  for (const t of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(t)) return t;
    } catch {}
  }
  return '';
}

recToggle?.addEventListener('click', async () => {
  // Если уже пишем — остановим
  if (mediaRecorder && mediaRecorder.state === 'recording') {
    mediaRecorder.stop();
    recToggle.disabled = true;
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        channelCount: 1,
      },
    });

    const mimeType = pickSupportedMime();
    if (!mimeType) {
      setStatus(
        'браузер не поддерживает запись (webm/ogg/mp4). Нужен современный браузер/HTTPS.'
      );
      return;
    }

    chunks = [];
    lastBlob = null;
    sendBtn.disabled = true;
    serverAnswer.textContent = '';

    mediaRecorder = new MediaRecorder(stream, { mimeType });

    mediaRecorder.onstart = () => {
      startTs = Date.now();
      setStatus('запись идёт...');
      recToggle.textContent = '⏹️ Остановить';
      stopTimer = setTimeout(() => {
        if (mediaRecorder && mediaRecorder.state === 'recording')
          mediaRecorder.stop();
      }, MAX_REC_MS);
    };

    mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };

    mediaRecorder.onstop = () => {
      if (stopTimer) {
        clearTimeout(stopTimer);
        stopTimer = null;
      }

      const durSec = ((Date.now() - startTs) / 1000).toFixed(1);
      lastBlob = new Blob(chunks, { type: mediaRecorder.mimeType });

      // Проверка размера на клиенте (сервер всё равно режет до 3 МБ)
      if (lastBlob.size > MAX_SIZE_BYTES) {
        setStatus(
          'файл слишком большой (> 3 МБ). Запишите короче (до 15 сек).'
        );
        sendBtn.disabled = true;
      } else {
        sendBtn.disabled = false;
      }

      const url = URL.createObjectURL(lastBlob);
      player.style.display = 'block';
      player.src = url;

      const sizeKb = (lastBlob.size / 1024).toFixed(1);
      recInfo.textContent = `Формат: ${mediaRecorder.mimeType} | Длительность: ${durSec} c | Размер: ${sizeKb} КБ`;

      setStatus('запись завершена');
      recToggle.textContent = '🎙️ Начать запись';
      recToggle.disabled = false;

      try {
        mediaRecorder.stream.getTracks().forEach((t) => t.stop());
      } catch {}
    };

    mediaRecorder.start();
  } catch (err) {
    if (err?.name === 'NotAllowedError') {
      setStatus(
        'доступ к микрофону запрещён. Разрешите в настройках браузера/сайта.'
      );
    } else if (err?.name === 'NotFoundError') {
      setStatus('микрофон не найден или занят другой программой.');
    } else if (
      location.protocol !== 'https:' &&
      location.hostname !== 'localhost' &&
      location.hostname !== '127.0.0.1'
    ) {
      setStatus(
        'нужен HTTPS (или localhost) для доступа к микрофону. Используйте Cloudflare Tunnel.'
      );
    } else {
      setStatus('ошибка доступа к микрофону: ' + (err.message || err));
    }
    console.error(err);
  }
});

// ========= Асинхронная отправка + опрос задачи =========
async function pollTask(taskId, { intervalMs = 1000, maxMs = 40_000 } = {}) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    try {
      const res = await fetch(`/api/tasks/${taskId}`);
      const data = await res.json();
      serverAnswer.textContent = JSON.stringify(data, null, 2);

      if (data && data.status === 'done') return data;
      if (data && data.status === 'error')
        throw new Error(data.error || 'ASR error');

      // иначе ждём и опрашиваем дальше
      await new Promise((r) => setTimeout(r, intervalMs));
    } catch (e) {
      // краткая задержка и ещё попытка (на случай сетевых флуктуаций)
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }
  throw new Error('Таймаут ожидания результата задачи');
}

sendBtn?.addEventListener('click', async () => {
  if (!lastBlob) {
    serverAnswer.textContent = 'Нет записанного аудио.';
    return;
  }
  if (lastBlob.size > MAX_SIZE_BYTES) {
    serverAnswer.textContent =
      'Файл слишком большой (> 3 МБ). Запишите короче (до 15 сек).';
    return;
  }

  serverAnswer.textContent = 'Загрузка...';

  try {
    let fname = 'voice.webm';
    if (lastBlob.type.includes('ogg')) fname = 'voice.ogg';
    else if (lastBlob.type.includes('mp4') || lastBlob.type.includes('aac'))
      fname = 'voice.mp4';

    const form = new FormData();
    form.append('audio', lastBlob, fname);

    // ВАЖНО: теперь шлём на асинхронный эндпоинт
    const res = await fetch('/api/upload-audio-async', {
      method: 'POST',
      body: form,
    });

    if (res.status === 404) {
      serverAnswer.textContent =
        'Сервер не знает /api/upload-audio-async. Проверьте, что server.js обновлён.';
      return;
    }

    if (res.status === 413) {
      serverAnswer.textContent =
        'Сервер отклонил файл: слишком большой. Укоротите запись.';
      return;
    }

    if (res.status !== 202) {
      const errData = await res.json().catch(() => ({}));
      serverAnswer.textContent =
        'Ошибка сервера: ' + JSON.stringify(errData || {}, null, 2);
      return;
    }

    const { taskId } = await res.json();
    if (!taskId) {
      serverAnswer.textContent = 'Не получили taskId от сервера.';
      return;
    }

    serverAnswer.textContent = `Задача поставлена. taskId: ${taskId}\nОжидаем результат...`;

    // Опрос статуса задачи
    const final = await pollTask(taskId, { intervalMs: 1000, maxMs: 40_000 });
    serverAnswer.textContent = JSON.stringify(final, null, 2);
  } catch (e) {
    serverAnswer.textContent = 'Ошибка: ' + e.message;
  }
});
