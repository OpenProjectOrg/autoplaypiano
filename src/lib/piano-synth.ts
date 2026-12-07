import * as Tone from "tone";

// ============================================================================
// High-Fidelity Acoustic Concert Grand Piano Sound Engine
// Dual Tone.Sampler (Salamander Grand Piano A0-F#8, release: 20s + bass control)
// matching Play Piano & Recursive Arts Virtual Piano acoustic behavior.
// 100% offline using bundled local MP3 samples in /samples/piano/.
// ============================================================================

export type PianoSoundPreset = "grand" | "bright" | "electric" | "harpsichord";

export interface NoteInfo {
  char: string;
  noteName: string;
  scientificNote: string;
  freq: number;
  transposedFreq: number;
  isBlack: boolean;
  octave: number;
}

const VP_SAMPLE_KEYS =
  "1!2@34$5%6^78*9(0qQwWeErtTyYuiIoOpPasSdDfgGhHjJklLzZxcCvVbBnm";

const VP_BASE_MIDI = 36; // C2 (matches play-piano-main BASE=36, VirtualPiano.net, RecursiveArts, Roblox)
const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const BLACK_PITCH_CLASSES = new Set([1, 3, 6, 8, 10]);

// 61-Key Virtual Piano standard mapping (C2 to C7, Middle C = 't')
export const VIRTUAL_PIANO_KEY_DATA: Record<
  string,
  { noteName: string; scientificNote: string; baseFreq: number; isBlack: boolean; octave: number }
> = Object.fromEntries(
  Array.from(VP_SAMPLE_KEYS).map((char, idx) => {
    const midi = VP_BASE_MIDI + idx;
    const pc = midi % 12;
    const noteName = NOTE_NAMES[pc];
    const octave = Math.floor(midi / 12) - 1;
    const baseFreq = Math.round(440 * Math.pow(2, (midi - 69) / 12) * 100) / 100;
    return [
      char,
      {
        noteName,
        scientificNote: `${noteName}${octave}`,
        baseFreq,
        isBlack: BLACK_PITCH_CLASSES.has(pc),
        octave,
      },
    ];
  })
);

const SALAMANDER_SAMPLE_URLS: Record<string, string> = {
  A0: "A0.mp3",
  C1: "C1.mp3",
  "D#1": "Ds1.mp3",
  "F#1": "Fs1.mp3",
  A1: "A1.mp3",
  C2: "C2.mp3",
  "D#2": "Ds2.mp3",
  "F#2": "Fs2.mp3",
  A2: "A2.mp3",
  C3: "C3.mp3",
  "D#3": "Ds3.mp3",
  "F#3": "Fs3.mp3",
  A3: "A3.mp3",
  C4: "C4.mp3",
  "D#4": "Ds4.mp3",
  "F#4": "Fs4.mp3",
  A4: "A4.mp3",
  C5: "C5.mp3",
  "D#5": "Ds5.mp3",
  "F#5": "Fs5.mp3",
  A5: "A5.mp3",
  C6: "C6.mp3",
  "D#6": "Ds6.mp3",
  "F#6": "Fs6.mp3",
  A6: "A6.mp3",
  C7: "C7.mp3",
  "D#7": "Ds7.mp3",
  "F#7": "Fs7.mp3",
  A7: "A7.mp3",
  C8: "C8.mp3",
  "D#8": "Ds8.mp3",
  "F#8": "Fs8.mp3",
};

const PIANO_VELOCITY = 0.7;
const BASS_CUTOFF_MIDI = 48; // C3
const BASS_AUTO_RELEASE_MS = 1500;
const BASS_OVERLAP_MS = 30;

function midiToNoteName(midi: number): string {
  const name = NOTE_NAMES[((midi % 12) + 12) % 12];
  const octave = Math.floor(midi / 12) - 1;
  return `${name}${octave}`;
}

class PianoSynth {
  // Default is muted to prevent collision with Roblox audio output
  public isMuted: boolean = true;
  public sustain: boolean = true;
  public transpose: number = 0; // -12 to +12 semitones
  public preset: PianoSoundPreset = "grand";
  public volume: number = 1.0; // 0.0 to 1.0

  // Tone.js Dual-Sampler Engine (Play Piano architecture)
  private volumeNode: Tone.Volume | null = null;
  private mainSampler: Tone.Sampler | null = null;
  private bassSampler: Tone.Sampler | null = null;
  private toneInitPromise: Promise<void> | null = null;
  private toneGeneration = 0;
  private deferredNotes: Set<string> = new Set();
  private bassReleaseTimers: Map<string, { at: number; timer: ReturnType<typeof setTimeout> }> =
    new Map();
  private mainReleaseTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();

  // Lightweight fallback Web Audio context (for electric / harpsichord presets)
  private fallbackCtx: AudioContext | null = null;
  private fallbackMaster: GainNode | null = null;
  private activeAudioNodes: Array<{ stop: () => void }> = [];
  private noteListeners: Array<(info: NoteInfo) => void> = [];

  private applyToneVolume() {
    if (!this.volumeNode) return;
    const db =
      this.volume <= 0 ? -Infinity : Math.min(0, Math.max(-50, 20 * Math.log10(this.volume)));
    this.volumeNode.volume.value = db;
  }

  public setVolume(vol: number) {
    this.volume = Math.max(0, Math.min(1, Number(vol) || 0));
    this.applyToneVolume();
    if (this.fallbackMaster && this.fallbackCtx) {
      this.fallbackMaster.gain.setValueAtTime(this.volume * 0.7, this.fallbackCtx.currentTime);
    }
  }

  public setSustain(enabled: boolean) {
    this.sustain = Boolean(enabled);
    if (!this.sustain && this.mainSampler) {
      for (const noteName of this.deferredNotes) {
        try {
          this.mainSampler.triggerRelease(noteName);
        } catch {
          // ignore
        }
      }
      this.deferredNotes.clear();
    }
  }

  private ensureToneSamplers(): Promise<void> {
    if (this.toneInitPromise) return this.toneInitPromise;

    this.toneInitPromise = new Promise<void>((resolve) => {
      try {
        const vol = new Tone.Volume(0).toDestination();
        this.volumeNode = vol;
        this.applyToneVolume();

        let mainLoaded = false;
        let bassLoaded = false;
        const maybeResolve = () => {
          if (mainLoaded && bassLoaded) resolve();
        };

        this.mainSampler = new Tone.Sampler({
          urls: SALAMANDER_SAMPLE_URLS,
          baseUrl: "/samples/piano/",
          release: 20,
          onload: () => {
            mainLoaded = true;
            maybeResolve();
          },
          onerror: () => {
            mainLoaded = true;
            maybeResolve();
          },
        }).connect(vol);

        this.bassSampler = new Tone.Sampler({
          urls: SALAMANDER_SAMPLE_URLS,
          baseUrl: "/samples/piano/",
          release: 0.8,
          onload: () => {
            bassLoaded = true;
            maybeResolve();
          },
          onerror: () => {
            bassLoaded = true;
            maybeResolve();
          },
        }).connect(vol);
      } catch {
        this.toneInitPromise = null;
        resolve();
      }
    });

    return this.toneInitPromise;
  }

  public preloadSamples() {
    if (typeof window === "undefined") return;
    void this.ensureToneSamplers();
  }

  private releaseBassNote(noteName: string) {
    const entry = this.bassReleaseTimers.get(noteName);
    if (entry) {
      clearTimeout(entry.timer);
      this.bassReleaseTimers.delete(noteName);
      try {
        this.bassSampler?.triggerRelease(noteName);
      } catch {
        // ignore
      }
    }
  }

  private triggerToneNote(targetMidi: number, durationSec: number) {
    if (!this.mainSampler || !this.bassSampler) return;
    const noteName = midiToNoteName(targetMidi);

    const holdMs = Math.max(40, Math.round(durationSec * 1000));

    if (targetMidi < BASS_CUTOFF_MIDI) {
      const nowMs = performance.now();
      for (const [prevNote, info] of this.bassReleaseTimers) {
        if (nowMs - info.at > BASS_OVERLAP_MS) {
          this.releaseBassNote(prevNote);
        }
      }
      const existing = this.bassReleaseTimers.get(noteName);
      if (existing) clearTimeout(existing.timer);
      const timer = setTimeout(
        () => this.releaseBassNote(noteName),
        Math.min(BASS_AUTO_RELEASE_MS, holdMs)
      );
      this.bassReleaseTimers.set(noteName, { at: nowMs, timer });
      this.bassSampler.triggerAttack(noteName, undefined, PIANO_VELOCITY);
      return;
    }

    // Cancel any pending release on the same pitch so rapid re-strikes aren't cut short
    this.deferredNotes.delete(noteName);
    const prevTimer = this.mainReleaseTimers.get(noteName);
    if (prevTimer) {
      clearTimeout(prevTimer);
      this.mainReleaseTimers.delete(noteName);
    }

    this.mainSampler.triggerAttack(noteName, undefined, PIANO_VELOCITY);
    const gen = this.toneGeneration;
    const relTimer = setTimeout(() => {
      if (this.mainReleaseTimers.get(noteName) === relTimer) {
        this.mainReleaseTimers.delete(noteName);
      }
      if (gen !== this.toneGeneration) return;
      if (this.sustain) {
        this.deferredNotes.add(noteName);
      } else {
        try {
          this.mainSampler?.triggerRelease(noteName);
        } catch {
          // ignore
        }
      }
    }, holdMs);
    this.mainReleaseTimers.set(noteName, relTimer);
  }

  private initFallbackCtx() {
    if (!this.fallbackCtx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.fallbackCtx = new AudioCtx();
      this.fallbackMaster = this.fallbackCtx.createGain();
      this.fallbackMaster.gain.setValueAtTime(this.volume * 0.7, this.fallbackCtx.currentTime);
      this.fallbackMaster.connect(this.fallbackCtx.destination);
    }
    if (this.fallbackCtx.state === "suspended") {
      void this.fallbackCtx.resume();
    }
  }

  public stopAll() {
    this.toneGeneration++;
    for (const timer of this.mainReleaseTimers.values()) {
      clearTimeout(timer);
    }
    this.mainReleaseTimers.clear();
    for (const entry of this.bassReleaseTimers.values()) {
      clearTimeout(entry.timer);
    }
    this.bassReleaseTimers.clear();
    this.deferredNotes.clear();

    try {
      this.mainSampler?.releaseAll();
      this.bassSampler?.releaseAll();
    } catch {
      // ignore
    }

    for (const item of this.activeAudioNodes) {
      try {
        item.stop();
      } catch {
        // node already ended
      }
    }
    this.activeAudioNodes = [];
  }

  public resumeAudio() {
    try {
      if (Tone.getContext().state !== "running") {
        void Tone.start();
      }
    } catch {
      // ignore
    }
    if (this.fallbackCtx && this.fallbackCtx.state === "suspended") {
      void this.fallbackCtx.resume();
    }
  }

  public addNoteListener(cb: (info: NoteInfo) => void) {
    this.noteListeners.push(cb);
    return () => {
      this.noteListeners = this.noteListeners.filter((fn) => fn !== cb);
    };
  }

  private notifyNote(info: NoteInfo) {
    for (const listener of this.noteListeners) {
      try {
        listener(info);
      } catch (err) {
        console.warn("Error in note listener:", err);
      }
    }
  }

  // Look up note info and calculate transposed frequency
  public getNoteInfo(char: string): NoteInfo {
    const data = VIRTUAL_PIANO_KEY_DATA[char] || {
      noteName: "A",
      scientificNote: "A4",
      baseFreq: 440.0,
      isBlack: false,
      octave: 4,
    };

    const factor = Math.pow(2, this.transpose / 12);
    const transposedFreq = data.baseFreq * factor;

    const baseIndex = NOTE_NAMES.indexOf(data.noteName);
    let transposedNoteName = data.noteName;
    let transposedOctave = data.octave;

    if (baseIndex !== -1 && this.transpose !== 0) {
      const rawIndex = baseIndex + this.transpose;
      const modIndex = ((rawIndex % 12) + 12) % 12;
      transposedNoteName = NOTE_NAMES[modIndex];
      transposedOctave += Math.floor(rawIndex / 12);
    }

    return {
      char,
      noteName: transposedNoteName,
      scientificNote: `${transposedNoteName}${transposedOctave}`,
      freq: data.baseFreq,
      transposedFreq,
      isBlack: data.isBlack,
      octave: transposedOctave,
    };
  }

  public playNote(
    c: string,
    durationSec: number = 0.5,
    forceSound: boolean = false
  ) {
    if (this.isMuted && !forceSound) return;

    const noteInfo = this.getNoteInfo(c);
    this.notifyNote(noteInfo);

    const keyIdx = VP_SAMPLE_KEYS.indexOf(c);
    if ((this.preset === "grand" || this.preset === "bright") && keyIdx !== -1) {
      const targetMidi = Math.min(108, Math.max(21, VP_BASE_MIDI + keyIdx + this.transpose));
      const samplersLoaded = Boolean(this.mainSampler?.loaded) && Boolean(this.bassSampler?.loaded);

      if (samplersLoaded) {
        if (Tone.getContext().state !== "running") {
          void Tone.start();
        }
        this.triggerToneNote(targetMidi, durationSec);
        return;
      }

      const gen = this.toneGeneration;
      void (async () => {
        await this.ensureToneSamplers();
        if (Tone.getContext().state !== "running") {
          await Tone.start();
        }
        if (gen === this.toneGeneration && this.mainSampler?.loaded) {
          this.triggerToneNote(targetMidi, durationSec);
        }
      })();
      return;
    }

    // Fallback synthesis for "electric" / "harpsichord" presets
    try {
      this.initFallbackCtx();
      if (!this.fallbackCtx || !this.fallbackMaster) return;

      const now = this.fallbackCtx.currentTime;
      const freq = noteInfo.transposedFreq;
      const voiceGain = this.fallbackCtx.createGain();
      const effectiveDecay = this.sustain
        ? Math.max(durationSec * 2.5, 2.2)
        : Math.max(durationSec, 0.55);

      voiceGain.gain.setValueAtTime(0.0001, now);
      voiceGain.gain.linearRampToValueAtTime(0.24, now + 0.006);
      voiceGain.gain.exponentialRampToValueAtTime(0.0002, now + effectiveDecay);
      voiceGain.connect(this.fallbackMaster);

      const profile =
        this.preset === "harpsichord"
          ? [
              { mult: 1.0, gain: 0.7, type: "sawtooth" as OscillatorType },
              { mult: 2.0, gain: 0.45, type: "triangle" as OscillatorType },
            ]
          : [
              { mult: 1.0, gain: 0.9, type: "sine" as OscillatorType },
              { mult: 2.0, gain: 0.25, type: "sine" as OscillatorType },
            ];

      const oscs: OscillatorNode[] = [];
      for (const h of profile) {
        const osc = this.fallbackCtx.createOscillator();
        const hg = this.fallbackCtx.createGain();
        osc.type = h.type;
        osc.frequency.setValueAtTime(freq * h.mult, now);
        hg.gain.setValueAtTime(h.gain, now);
        osc.connect(hg);
        hg.connect(voiceGain);
        osc.start(now);
        osc.stop(now + effectiveDecay);
        oscs.push(osc);
      }

      const nodeItem = {
        stop: () => {
          for (const o of oscs) {
            try {
              o.stop();
            } catch {
              // ignore
            }
          }
        },
      };
      this.activeAudioNodes.push(nodeItem);
      setTimeout(() => {
        this.activeAudioNodes = this.activeAudioNodes.filter((n) => n !== nodeItem);
      }, effectiveDecay * 1000 + 80);
    } catch (err) {
      console.warn("Web Audio synthesis error:", err);
    }
  }

  public playChord(keys: string[], durationSec: number = 0.6, forceSound: boolean = false) {
    if (this.isMuted && !forceSound) return;
    for (const k of keys) {
      this.playNote(k, durationSec, forceSound);
    }
  }
}

export const pianoSynth = new PianoSynth();
