/* Provider contract: start(paragraphs, settings, callbacks), pause(), resume(), stop().
   Providers call onParagraph(index), onEnd(), or onError(message); stop is silent.
   Providers report safe, user-facing errors without exposing credentials. */
(() => {
  function splitText(text, max = 180) {
    const parts = [];
    while (text.length > max) {
      let end = max;
      const candidate = text.slice(0, max);
      const punctuation = Math.max(...['。', '！', '？', '；', '.', '!', '?', ';', '，', ','].map(c => candidate.lastIndexOf(c)));
      if (punctuation >= max / 3) end = punctuation + 1;
      if (/[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end--;
      parts.push(text.slice(0, end));
      text = text.slice(end);
    }
    if (text) parts.push(text);
    return parts;
  }
  // Keep utterances short for browser engines, but join adjacent short paragraphs so
  // the engine does not have to restart at every paragraph boundary.
  function browserChunks(paragraphs, max = 180) {
    const chunks = [];
    let current = null;
    paragraphs.forEach((paragraph, index) => {
      const parts = splitText(paragraph.text, max);
      parts.forEach((part, partIndex) => {
        const separator = current && partIndex === 0
          ? (/[。！？；.!?;…]$/.test(current.text.trimEnd()) ? ' ' : '。 ') : '';
        if (!current || current.text.length + separator.length + part.length > max) {
          current = { text: '', marks: [] };
          chunks.push(current);
        } else current.text += separator;
        current.marks.push({ offset: current.text.length, index });
        current.text += part;
      });
    });
    return chunks;
  }
  class BrowserSpeechProvider {
    constructor(synth = speechSynthesis) { this.synth = synth; this.generation = 0; this.running = false; this.paused = false; }
    start(paragraphs, settings, callbacks) {
      if (this.running) this.stop();
      this.running = true;
      this.settings = settings;
      const generation = this.generation;
      const chunks = browserChunks(paragraphs);
      let cursor = 0;
      const next = () => {
        if (generation !== this.generation) return;
        if (cursor >= chunks.length) { this.running = false; callbacks.onEnd(); return; }
        const chunk = chunks[cursor++];
        const utterance = new SpeechSynthesisUtterance(chunk.text);
        utterance.lang = 'zh-CN';
        utterance.rate = Number(settings.rate) || 1;
        const voices = this.synth.getVoices();
        utterance.voice = voices.find(v => v.voiceURI === settings.voiceURI) || voices.find(v => /^zh(?:-|_)/i.test(v.lang)) || null;
        let started = false, highlighted = -1;
        const highlight = charIndex => {
          const mark = chunk.marks.filter(m => m.offset <= charIndex).at(-1) || chunk.marks[0];
          if (mark && mark.index !== highlighted) { highlighted = mark.index; callbacks.onParagraph(mark.index); }
        };
        utterance.onstart = () => { if (generation === this.generation) { started = true; highlight(0); } };
        utterance.onboundary = event => { if (generation === this.generation && started) highlight(event.charIndex); };
        utterance.onend = () => {
          if (generation !== this.generation) return;
          if (!started) { this.generation++; this.running = false; callbacks.onError('语音未能开始，请重试或检查浏览器语音设置'); return; }
          next();
        };
        utterance.onerror = event => { if (generation === this.generation) { this.generation++; this.running = false; callbacks.onError(event.error || '语音播放失败'); } };
        this.synth.speak(utterance);
      };
      next();
    }
    setRate(rate) { if (this.settings) this.settings.rate = rate; }
    pause() { this.paused = true; this.synth.pause(); }
    resume() { this.paused = false; this.synth.resume(); }
    stop() {
      this.generation++;
      if (this.running) { this.running = false; this.synth.cancel(); }
      // Canceling the queue can leave the browser synthesizer paused across starts.
      if (this.paused) this.resume();
    }
  }
  class TencentSpeechProvider {
    constructor({ preview = false } = {}) { this.preview = preview; this.generation = 0; this.audio = null; this.pending = []; this.url = null; this.paused = false; this.playAttempt = 0; }
    start(paragraphs, settings, callbacks) {
      this.stop();
      this.settings = settings;
      const generation = this.generation;
      const chunks = paragraphs.flatMap((p, index) => splitText(p.text, 120).filter(text => text.trim()).map(text => ({ text, index })));
      const pending = this.pending;
      // A short opening can finish before the next cloud response arrives. Prepare both
      // clips together so their handoff doesn't depend on the network.
      let openingBuffer = !this.preview && chunks.length > 1 && chunks[0].text.length <= 40 ? 2 : 1;
      let cursor = 0;
      const fail = message => { if (generation === this.generation) { this.stop(); callbacks.onError(message); } };
      this.error = fail;
      const requestNext = () => {
        const chunk = chunks[cursor++];
        const port = chrome.runtime.connect({ name: this.preview ? 'tencent-preview' : 'tencent-tts' });
        const entry = { chunk, port, result: null };
        pending.push(entry);
        const settle = (result, closePort) => {
          if (generation !== this.generation || !entry.port) return;
          entry.port = null;
          entry.result = result;
          if (closePort) port.disconnect();
          pump();
        };
        port.onDisconnect.addListener(() => settle({ error: '腾讯云连接中断，请重试' }, false));
        port.onMessage.addListener(result => settle(result, true));
        port.postMessage(this.preview ? { voiceType: settings.tencentVoice } : { text: chunk.text, voiceType: settings.tencentVoice });
      };
      const requestAhead = limit => {
        if (generation !== this.generation || this.paused || pending.some(entry => entry.result?.error)) return;
        while (pending.length < limit && cursor < chunks.length) requestNext();
      };
      const pump = () => {
        if (generation !== this.generation || this.paused || this.audio) return;
        requestAhead(openingBuffer);
        const next = pending[0];
        if (!next) { this.next = null; callbacks.onEnd(); return; }
        if (!next.result) return;
        const { chunk, result } = next;
        if (result.error) { fail(result.error); return; }
        if (openingBuffer > 1 && pending.some(entry => !entry.result)) return;
        pending.shift();
        openingBuffer = 1;
        try {
          const bytes = Uint8Array.from(atob(result.audio), c => c.charCodeAt(0));
          this.url = URL.createObjectURL(new Blob([bytes], { type: 'audio/mpeg' }));
          const audio = this.audio = new Audio(this.url);
          audio.playbackRate = Math.max(0.5, Math.min(2, Number(settings.rate) || 1));
          audio.onplaying = () => {
            if (generation !== this.generation) return;
            callbacks.onParagraph(chunk.index);
            // A short paragraph may not give the next clip enough time to synthesize.
            // Start that request during the preceding clip when possible.
            requestAhead(this.preview ? 1 : 2);
          };
          audio.onended = () => { if (generation !== this.generation) return; this.releaseAudio(); pump(); };
          audio.onerror = () => fail('腾讯云音频播放失败，请重试');
          this.playAudio();
        } catch (_) { fail('腾讯云音频数据无效，请重试'); }
      };
      this.next = pump;
      pump();
    }
    releaseAudio() {
      if (this.audio) { this.audio.pause(); this.audio.onplaying = this.audio.onended = this.audio.onerror = null; this.audio.removeAttribute('src'); this.audio.load(); this.audio = null; }
      if (this.url) { URL.revokeObjectURL(this.url); this.url = null; }
    }
    playAudio() {
      const generation = this.generation, attempt = ++this.playAttempt;
      this.audio.play().catch(() => {
        if (generation === this.generation && attempt === this.playAttempt && !this.paused) this.error?.('音频播放被浏览器阻止，请重试或检查浏览器播放权限');
      });
    }
    setRate(rate) { if (this.settings) this.settings.rate = rate; if (this.audio) this.audio.playbackRate = rate; }
    pause() { this.paused = true; this.playAttempt++; this.audio?.pause(); }
    resume() {
      this.paused = false;
      if (this.audio) { this.playAudio(); }
      else this.next?.();
    }
    stop() {
      this.generation++; this.playAttempt++; this.paused = false;
      const pending = this.pending; this.pending = [];
      for (const entry of pending) entry.port?.disconnect();
      this.releaseAudio(); this.next = null; this.error = null;
    }
  }
  globalThis.ZhihuVoiceSpeech = { BrowserSpeechProvider, TencentSpeechProvider, splitText };
})();
