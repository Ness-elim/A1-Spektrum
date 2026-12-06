// Shared local Piper voice for text that has no pre-rendered clip.
window.unifiedGermanVoice = (() => {
  const base = './assets/unified-engine/';
  const cache = new Map();
  let engine, runtimeScript, receiving, idleTimer;

  function loadScript(name) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      function finish(error) {
        clearTimeout(timer);
        script.onload = script.onerror = null;
        script.remove();
        if (error) reject(error);
        else resolve();
      }
      const timer = setTimeout(() => finish(Error('Voice file timed out: ' + name)), 120000);
      script.onload = () => finish();
      script.onerror = () => finish(Error('Voice file unavailable: ' + name));
      script.src = base + name;
      document.head.append(script);
    });
  }
  window.receiveVoiceChunk = (name, encoded) => {
    if (receiving?.name !== name) return;
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    receiving.bytes = bytes;
  };

  // Runs in a dedicated worker so model loading and synthesis cannot block study controls.
  function runVoiceWorker() {
    const { ort, createPiperPhonemize } = loadVoiceRuntime();
    const buffers = {};
    let model, phonemizer, config, sentences;
    async function initialize() {
      phonemizer = await createPiperPhonemize({
        wasmBinary: buffers.phonemizer, getPreloadedPackage: () => buffers.dictionary.buffer,
        print(line) {
          const ids = JSON.parse(line).phoneme_ids;
          if (ids?.length) sentences.push(ids);
        }
      });
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.simd = false;
      ort.env.wasm.proxy = false;
      const wasm = URL.createObjectURL(new Blob([buffers.inference], { type: 'application/wasm' }));
      ort.env.wasm.wasmPaths = { 'ort-wasm.wasm': wasm };
      try {
        model = await ort.InferenceSession.create(buffers.model, { executionProviders: ['wasm'], enableCpuMemArena: false });
      } finally {
        URL.revokeObjectURL(wasm);
        for (const key of Object.keys(buffers)) delete buffers[key];
      }
    }
    async function render(text) {
      const pcm = [], silence = new Int16Array(Math.round(config.rate * .12));
      // Limit each inference to a short phrase, including long text pasted without punctuation.
      const phrases = text.match(/.{1,150}(?:[.!?](?=\s|$)|\s|$)|.{1,150}/gu) || [];
      for (const phrase of phrases) {
        sentences = [];
        phonemizer.callMain(['-l', config.language, '--input', JSON.stringify([{ text: phrase.trim() }]), '--espeak_data', '/espeak-ng-data']);
        for (const ids of sentences) {
          const input = new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]);
          const lengths = new ort.Tensor('int64', BigInt64Array.of(BigInt(ids.length)), [1]);
          const { noise_scale, length_scale, noise_w } = config.scales;
          const scales = new ort.Tensor('float32', Float32Array.of(noise_scale, length_scale, noise_w), [3]);
          const result = await model.run({ input, input_lengths: lengths, scales });
          const samples = result[model.outputNames[0]].data;
          let peak = .01;
          for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
          pcm.push(Int16Array.from(samples, value => Math.round(value * (32767 / peak))), silence);
        }
      }
      if (!pcm.length) throw Error('Empty pronunciation');
      const size = pcm.reduce((sum, part) => sum + part.byteLength, 0);
      const wav = new ArrayBuffer(44 + size), view = new DataView(wav);
      function label(index, value) {
        for (let i = 0; i < value.length; i++) view.setUint8(index + i, value.charCodeAt(i));
      }
      label(0, 'RIFF'); view.setUint32(4, 36 + size, true); label(8, 'WAVE'); label(12, 'fmt ');
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
      view.setUint32(24, config.rate, true); view.setUint32(28, config.rate * 2, true);
      view.setUint16(32, 2, true); view.setUint16(34, 16, true); label(36, 'data'); view.setUint32(40, size, true);
      const output = new Int16Array(wav, 44);
      let offset = 0;
      for (const part of pcm) { output.set(part, offset); offset += part.length; }
      return wav;
    }
    self.onmessage = async ({ data }) => {
      try {
        if (data.type === 'config') config = data.manifest;
        if (data.type === 'bytes') {
          const target = buffers[data.key] ||= new Uint8Array(config.files[data.key].size);
          target.set(data.bytes, data.offset);
        }
        if (data.type === 'start') { await initialize(); self.postMessage({ type: 'ready' }); }
        if (data.type === 'speak') {
          const wav = await render(data.text);
          self.postMessage({ type: 'audio', wav }, [wav]);
        }
      } catch (error) { self.postMessage({ type: 'error', message: String(error?.message || error) }); }
    };
  }

  function close(session, error) {
    if (engine !== session) return;
    clearTimeout(idleTimer);
    engine = null;
    session.worker?.terminate();
    session.reject(error);
    session.job?.reject(error);
  }
  function releaseLater(session) {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => close(session, Error('Voice idle')), 60000);
  }
  async function boot(session) {
    runtimeScript ||= loadScript('runtime.js').catch(error => { runtimeScript = null; throw error; });
    await runtimeScript;
    if (engine !== session) return;
    const src = URL.createObjectURL(new Blob([loadVoiceRuntime.toString(), '\n(', runVoiceWorker.toString(), ')();'], { type: 'text/javascript' }));
    try { session.worker = new Worker(src); } finally { URL.revokeObjectURL(src); }
    const worker = session.worker;
    worker.onerror = event => close(session, Error(event.message || 'Voice worker unavailable'));
    worker.onmessage = ({ data }) => {
      if (data.type === 'error') return close(session, Error(data.message));
      if (data.type === 'ready') { session.resolve(); releaseLater(session); }
      if (data.type === 'audio') {
        session.job?.resolve(new Blob([data.wav], { type: 'audio/wav' }));
        session.job = null;
        releaseLater(session);
      }
    };
    worker.postMessage({ type: 'config', manifest: unifiedVoiceManifest });
    for (const [key, { chunks, size }] of Object.entries(unifiedVoiceManifest.files)) {
      let offset = 0;
      for (const name of chunks) {
        if (engine !== session) return;
        const request = receiving = { name };
        try { await loadScript(name); } finally { if (receiving === request) receiving = null; }
        if (engine !== session) return;
        if (!request.bytes) throw Error('Empty voice file: ' + name);
        const bytes = request.bytes, length = bytes.length;
        worker.postMessage({ type: 'bytes', key, offset, bytes }, [bytes.buffer]);
        offset += length;
      }
      if (offset !== size) throw Error('Incomplete voice file: ' + key);
    }
    worker.postMessage({ type: 'start' });
  }
  async function synthesize(text, signal) {
    signal.throwIfAborted();
    if (cache.has(text)) return cache.get(text);
    if (!engine) {
      const session = engine = {};
      session.ready = new Promise((resolve, reject) => { session.resolve = resolve; session.reject = reject; });
      boot(session).catch(error => close(session, error));
    }
    const session = engine;
    await session.ready;
    signal.throwIfAborted();
    clearTimeout(idleTimer);
    const stop = () => close(session, signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    try {
      const result = await new Promise((resolve, reject) => {
        session.job = { resolve, reject };
        session.worker.postMessage({ type: 'speak', text });
      });
      cache.set(text, result);
      if (cache.size > 16) cache.delete(cache.keys().next().value);
      return result;
    } finally { signal.removeEventListener('abort', stop); }
  }
  return { synthesize };
})();
