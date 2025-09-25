// asr-worker.js
// Процесс-воркер: загружает Vosk-модель, принимает задачи распознавания по IPC.
// Поддерживает грамматику (whitelist) — её присылает мастер через cmd: 'setGrammar'.

const vosk = require('vosk');
const fs = require('fs');
const wav = require('wav');
const path = require('path');

const MODEL_PATH = path.join(__dirname, 'models', 'vosk-model-ru-0.42');
const SAMPLE_RATE = 16000;

vosk.setLogLevel(0);

// Загружаем модель при старте (это может занять время)
if (!fs.existsSync(MODEL_PATH)) {
  console.error('[ASR Worker] Модель не найдена:', MODEL_PATH);
  process.exit(1);
}
const model = new vosk.Model(MODEL_PATH);
console.log('[ASR Worker] Модель загружена:', MODEL_PATH);

// Текущая грамматика (приходит от мастера)
let grammarList = []; // массив строк

// Сигнал мастеру, что воркер готов
process.send?.({ ready: true });

// Распознавание WAV 16k/mono/PCM16
function recognize(wavPath) {
  return new Promise((resolve, reject) => {
    const wfStream = fs.createReadStream(wavPath, { highWaterMark: 4096 });
    const reader = new wav.Reader();

    reader.on('format', (format) => {
      if (
        format.audioFormat !== 1 ||
        format.sampleRate !== SAMPLE_RATE ||
        format.channels !== 1
      ) {
        return reject(new Error('Неверный WAV формат, нужен 16kHz/mono/PCM16'));
      }

      let rec;
      if (Array.isArray(grammarList) && grammarList.length > 0) {
        const grammarJson = JSON.stringify(grammarList);
        rec = new vosk.Recognizer({
          model,
          sampleRate: SAMPLE_RATE,
          grammar: grammarJson,
        });
      } else {
        rec = new vosk.Recognizer({ model, sampleRate: SAMPLE_RATE });
      }

      rec.setWords(true);
      rec.setMaxAlternatives(5);

      reader.on('data', (data) => {
        rec.acceptWaveform(data);
      });

      reader.on('end', () => {
        try {
          const res = rec.finalResult(); // { text, result:[], alternatives:[] }
          rec.free();
          resolve(res);
        } catch (e) {
          reject(e);
        }
      });
    });

    reader.on('error', reject);
    wfStream.on('error', reject);

    wfStream.pipe(reader);
  });
}

// IPC обработчик
process.on('message', async (msg) => {
  try {
    if (msg?.cmd === 'setGrammar' && Array.isArray(msg.grammar)) {
      grammarList = msg.grammar.map((s) => String(s));
      // Можно логировать: console.log('[ASR Worker] Grammar set:', grammarList.length);
      return;
    }

    if (msg?.cmd === 'recognize' && msg.id && msg.wavPath) {
      try {
        const result = await recognize(msg.wavPath);
        process.send?.({ id: msg.id, ok: true, result });
      } catch (e) {
        process.send?.({
          id: msg.id,
          ok: false,
          error: e.message || String(e),
        });
      }
      return;
    }
  } catch (e) {
    // Фатальные ошибки в воркере
    console.error('[ASR Worker] Error:', e);
  }
});
