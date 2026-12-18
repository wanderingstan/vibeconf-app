// speaker-tracker.js: tell voices apart on ONE audio stream (#839, #1002, #945).
//
// SPIKE. Several people around one laptop reach us as a single stream, whether
// that is the laptop's own mic (a call-less local session, #945) or that
// laptop's tile in a Meet (Meet merges a shared mic into one tile, #257). The
// stream can't name a speaker, so each speech segment is named by its voice:
//
//   SpeechGate final segment ──> embedding engine ──> SpeakerTracker.assign()
//                                (a voiceprint vector)   nearest known voice, or a new one
//
// This is online clustering: every voice keeps a running-mean centroid of its
// segments' embeddings (L2-normalised), a segment joins the closest voice when
// the cosine similarity clears `threshold`, and otherwise starts a new voice.
// It runs per segment as speech settles, so it adds one embedding (tens of ms)
// to the path a turn already takes, and never rewrites earlier labels.
//
// Voices start anonymous ("Speaker 1") and get a real name by enrollment
// (`enroll`, e.g. "say your name" at the start) or later (`rename`, e.g. the
// agent asks "who was that?"). Names are what turns carry downstream, so
// wait_for_speech, urgency and barge-in see a speaker like any other.
//
// Pure: no I/O and no engine. Embeddings are plain number arrays in, labels out,
// so the clustering is tested without a model.

const DEFAULTS = {
  // Cosine similarity a segment must reach to join an existing voice. Tuned on
  // the bench (scripts/diarize-bench.mjs); embedding models differ, so each
  // engine should bring its own value.
  threshold: 0.5,
  // A segment shorter than this can join a voice but never founds a new one:
  // a 1 s "yeah" gives a noisy voiceprint, and new voices from noise are the
  // classic online-clustering failure (one person split into five).
  minNewVoiceMs: 1500,
  // Hard cap on voices in one session. At the cap a segment joins its nearest.
  maxVoices: 8,
  // A centroid stops moving much after this many segments (a running mean with
  // a floor on its learning rate), so a voice can drift slowly (a cold, a mic
  // move) without one odd segment dragging it.
  maxWeight: 20,
};

function normalise(v) {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  return Float32Array.from(v, (x) => x / n);
}

function cosine(a, b) {
  let d = 0;
  for (let i = 0; i < a.length; i++) d += a[i] * b[i];
  return d; // both normalised
}

class SpeakerTracker {
  /** @param {Partial<typeof DEFAULTS>} [opts] */
  constructor(opts = {}) {
    this.opts = { ...DEFAULTS, ...opts };
    this._voices = []; // { id, name, centroid, weight, enrolled }
    this._nextId = 1;
  }

  get voices() {
    return this._voices.map(({ id, name, weight, enrolled }) => ({ id, name, segments: weight, enrolled }));
  }

  /**
   * Name the voice of one speech segment.
   * @param {ArrayLike<number>} embedding
   * @param {{durationMs?: number}} [seg]
   * @returns {{ id: number, name: string, score: number, isNew: boolean }}
   */
  assign(embedding, { durationMs = Infinity } = {}) {
    const e = normalise(embedding);
    let best = null;
    let bestScore = -Infinity;
    for (const v of this._voices) {
      const s = cosine(e, v.centroid);
      if (s > bestScore) { best = v; bestScore = s; }
    }
    const { threshold, minNewVoiceMs, maxVoices } = this.opts;
    const canFound = durationMs >= minNewVoiceMs && this._voices.length < maxVoices;
    if (best && (bestScore >= threshold || !canFound)) {
      this._absorb(best, e);
      return { id: best.id, name: best.name, score: bestScore, isNew: false };
    }
    if (!canFound) {
      // No voices yet and this segment is too short to found one.
      return { id: 0, name: UNKNOWN_SPEAKER, score: bestScore, isNew: false };
    }
    const v = this._found(e);
    return { id: v.id, name: v.name, score: best ? bestScore : 1, isNew: true };
  }

  /**
   * Teach the tracker a named voice from a segment known to be that person
   * (an enrollment phrase). Merges into the closest voice if it is clearly the
   * same person, so enrolling after someone already spoke names them backwards
   * in the tracker (earlier turns keep the label they were emitted with).
   */
  enroll(name, embedding) {
    const e = normalise(embedding);
    const existing = this._voices.find((v) => v.name === name);
    if (existing) { this._absorb(existing, e); existing.enrolled = true; return existing.id; }
    let best = null;
    let bestScore = -Infinity;
    for (const v of this._voices) {
      if (v.enrolled) continue;
      const s = cosine(e, v.centroid);
      if (s > bestScore) { best = v; bestScore = s; }
    }
    if (best && bestScore >= this.opts.threshold) {
      best.name = name; best.enrolled = true; this._absorb(best, e);
      return best.id;
    }
    const v = this._found(e, name);
    v.enrolled = true;
    return v.id;
  }

  /** Give an anonymous voice a name ("Speaker 2 is Dana"). */
  rename(id, name) {
    const v = this._voices.find((x) => x.id === id);
    if (!v) return false;
    v.name = name;
    v.enrolled = true;
    return true;
  }

  reset() { this._voices = []; this._nextId = 1; }

  _found(e, name) {
    const id = this._nextId++;
    const v = { id, name: name || `Speaker ${id}`, centroid: e, weight: 1, enrolled: false };
    this._voices.push(v);
    return v;
  }

  _absorb(v, e) {
    const w = Math.min(v.weight, this.opts.maxWeight);
    const c = Float32Array.from(v.centroid, (x, i) => (x * w + e[i]) / (w + 1));
    v.centroid = normalise(c);
    v.weight += 1;
  }
}

const UNKNOWN_SPEAKER = 'Someone';

/**
 * The `voices` hook AudioTranscription takes: embed a settled segment, then
 * name it. ONE tracker for the whole session, not one per stream, so a voice
 * keeps its label when a call app moves it to another audio slot (#839).
 * @param {{embed: (audio: Float32Array) => Promise<{embedding: ArrayLike<number>}>}} engine
 * @param {SpeakerTracker} tracker
 * @param {{rate?: number, minMs?: number, available?: () => boolean, onAssign?: Function}} [opts]
 *   while `available()` is false (model still downloading) the turn keeps the
 *   stream's name. Once the model is there, a turn it can't place (too short, or
 *   no voice matches and it's too short to start one) is "Someone", never the
 *   stream's name: on a shared mic that name is the laptop owner's, and the
 *   first live test (2026-12-17) gave Stan two names for one voice that way.
 */
function voiceNamer(engine, tracker, { rate = 16000, minMs = 700, available = () => true, onAssign = () => {} } = {}) {
  return {
    tracker,
    async name(stream, audio) {
      const durationMs = (audio.length / rate) * 1000;
      // `available` false = the model is still downloading: the turn goes out
      // under the stream's name now rather than waiting on a 55 MB download.
      if (!available()) return null;
      if (durationMs < minMs) return UNKNOWN_SPEAKER;
      const { embedding } = await engine.embed(audio);
      const r = tracker.assign(embedding, { durationMs });
      onAssign({ ...r, stream, durationMs });
      return r.name;
    },
    /**
     * How alike the voices in two stretches of audio are (cosine, -1..1), for
     * spotting a handoff inside one segment; null while the model is loading.
     * Leaves the tracker alone: neither stretch is a turn yet.
     */
    async compare(a, b) {
      if (!available()) return null;
      const [x, y] = await Promise.all([engine.embed(a), engine.embed(b)]);
      return cosine(normalise(x.embedding), normalise(y.embedding));
    },
    threshold: tracker.opts.threshold,
  };
}

module.exports = { SpeakerTracker, voiceNamer, UNKNOWN_SPEAKER, DEFAULTS, cosine, normalise };
