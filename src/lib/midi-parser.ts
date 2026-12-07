import { Difficulty } from "./types";

// 61-Key Virtual Piano standard mapping: C2 (MIDI 36) through C7 (MIDI 96)
// Matches play-piano-main (BASE = 36), VirtualPiano.net, RecursiveArts, and Roblox Piano
const VIRTUAL_PIANO_KEYS =
  "1!2@34$5%6^78*9(0qQwWeErtTyYuiIoOpPasSdDfgGhHjJklLzZxcCvVbBnm";

const MIN_MIDI_PITCH = 36; // C2 (BASE = 36)
const MAX_MIDI_PITCH = 96; // C7
const CHORD_WINDOW_MS = 30;
const MIN_HOLD_MS = 60;
const DEFAULT_TEMPO_US_PER_BEAT = 500_000; // 120 BPM

interface RawMidiNote {
  tick: number;
  endTick: number;
  pitch: number;
  channel: number;
  trackIndex: number;
}

interface TempoPoint {
  tick: number;
  usPerBeat: number;
  timeMs: number;
}

interface TimeSigPoint {
  tick: number;
  numerator: number;
  denominator: number;
}

export type MidiSimplifyMode = "full" | "balanced" | "melody";

export interface MidiTrackSummary {
  trackIndex: number;
  name: string;
  noteCount: number;
  minPitch: number;
  maxPitch: number;
  minNoteName: string;
  maxNoteName: string;
}

export interface MidiConversionOptions {
  selectedTrackIndices?: number[];
  simplifyMode?: MidiSimplifyMode;
}

export interface ParsedMidiDocument {
  rawNotes: RawMidiNote[];
  tracks: MidiTrackSummary[];
  tempoPoints: TempoPoint[];
  timeSigs: TimeSigPoint[];
  ppq: number;
  isSmpte: boolean;
  smpteMsPerTick: number;
  primaryBpm: number;
}

export interface MidiConversionResult {
  content: string;
  bpm: number;
  durationSec: number;
  totalNotes: number;
  totalEvents: number;
  chordCount: number;
  midiTimingsMs: number[];
  midiHoldMs: number[];
  midiBaseBpm: number;
  suggestedTitle: string;
  suggestedArtist: string;
  suggestedDifficulty: Difficulty;
  tracks: MidiTrackSummary[];
  selectedTrackIndices: number[];
  simplifyMode: MidiSimplifyMode;
}

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

function midiPitchToName(pitch: number): string {
  const name = NOTE_NAMES[((pitch % 12) + 12) % 12];
  const octave = Math.floor(pitch / 12) - 1;
  return `${name}${octave}`;
}

/**
 * Formats seconds as e.g. "1m 32s" or "45s".
 */
export function formatDurationSeconds(totalSec: number): string {
  const rounded = Math.max(0, Math.round(totalSec));
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  if (mins === 0) return `${secs}s`;
  return `${mins}m ${secs < 10 ? "0" : ""}${secs}s`;
}

/**
 * Maps a MIDI pitch (0-127) to a 61-key Virtual Piano character (C2..C7),
 * folding any out-of-range notes into the nearest valid octave.
 */
function midiPitchToVirtualKey(pitch: number, octaveShift: number): string {
  let shifted = pitch + octaveShift;
  while (shifted < MIN_MIDI_PITCH) shifted += 12;
  while (shifted > MAX_MIDI_PITCH) shifted -= 12;
  const idx = shifted - MIN_MIDI_PITCH;
  return VIRTUAL_PIANO_KEYS[idx] ?? "t";
}

/**
 * Picks the octave shift in [0, -12, +12, -24, +24] that keeps the most notes
 * natively inside [C2, C7], preferring smaller shifts on ties.
 */
function chooseBestOctaveShift(pitches: number[]): number {
  const candidates = [0, -12, 12, -24, 24];
  let bestShift = 0;
  let bestInRange = -1;

  for (const shift of candidates) {
    let inRange = 0;
    for (const p of pitches) {
      const s = p + shift;
      if (s >= MIN_MIDI_PITCH && s <= MAX_MIDI_PITCH) {
        inRange++;
      }
    }
    if (inRange > bestInRange) {
      bestInRange = inRange;
      bestShift = shift;
    }
  }

  return bestShift;
}

/**
 * Extracts clean title & artist suggestions from a MIDI file name.
 */
function extractMetadataFromFilename(fileName: string): { title: string; artist: string } {
  const base = fileName
    .replace(/\.(mid|midi)$/i, "")
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!base) {
    return { title: "Imported MIDI", artist: "MIDI Import" };
  }

  const sepIdx = base.indexOf(" - ");
  if (sepIdx > 0 && sepIdx < base.length - 3) {
    const artistPart = base.slice(0, sepIdx).trim();
    const titlePart = base.slice(sepIdx + 3).trim();
    if (titlePart) {
      return { title: titlePart, artist: artistPart || "MIDI Import" };
    }
  }

  return { title: base, artist: "MIDI Import" };
}

/**
 * Estimates a difficulty level from event density and chord complexity.
 */
function suggestDifficultyFromEvents(
  eventCount: number,
  chordCount: number,
  durationSec: number
): Difficulty {
  const safeDuration = Math.max(durationSec, 1);
  const eventsPerSec = eventCount / safeDuration;
  const chordRatio = eventCount > 0 ? chordCount / eventCount : 0;

  if (eventsPerSec >= 4.2 || (eventsPerSec >= 3.0 && chordRatio >= 0.35)) {
    return "Hard";
  }
  if (eventsPerSec >= 2.1 || chordRatio >= 0.15) {
    return "Normal";
  }
  return "Easy";
}

class BinaryReader {
  private view: DataView;
  private bytes: Uint8Array;
  public pos = 0;

  constructor(buffer: ArrayBuffer) {
    this.view = new DataView(buffer);
    this.bytes = new Uint8Array(buffer);
  }

  get length(): number {
    return this.bytes.length;
  }

  readUint8(): number {
    if (this.pos >= this.bytes.length) {
      throw new Error("Unexpected end of MIDI file");
    }
    return this.bytes[this.pos++];
  }

  peekUint8(): number {
    if (this.pos >= this.bytes.length) {
      throw new Error("Unexpected end of MIDI file");
    }
    return this.bytes[this.pos];
  }

  readUint16BE(): number {
    if (this.pos + 2 > this.bytes.length) {
      throw new Error("Unexpected end of MIDI file");
    }
    const val = this.view.getUint16(this.pos, false);
    this.pos += 2;
    return val;
  }

  readUint32BE(): number {
    if (this.pos + 4 > this.bytes.length) {
      throw new Error("Unexpected end of MIDI file");
    }
    const val = this.view.getUint32(this.pos, false);
    this.pos += 4;
    return val;
  }

  readString(len: number): string {
    if (this.pos + len > this.bytes.length) {
      throw new Error("Unexpected end of MIDI file");
    }
    let out = "";
    for (let i = 0; i < len; i++) {
      out += String.fromCharCode(this.bytes[this.pos + i]);
    }
    this.pos += len;
    return out;
  }

  readBytes(len: number): Uint8Array {
    if (this.pos + len > this.bytes.length) {
      throw new Error("Unexpected end of MIDI file");
    }
    const slice = this.bytes.subarray(this.pos, this.pos + len);
    this.pos += len;
    return slice;
  }

  skip(len: number): void {
    this.pos = Math.min(this.bytes.length, this.pos + len);
  }

  readVarLen(): number {
    let value = 0;
    for (let i = 0; i < 4; i++) {
      const b = this.readUint8();
      value = (value << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) {
        return value;
      }
    }
    return value;
  }
}

/**
 * Decodes a Standard MIDI File (.mid / .midi) ArrayBuffer into reusable track,
 * tempo, time-signature, and note data so arrangement options can be toggled instantly.
 */
export function parseMidiDocument(buffer: ArrayBuffer): ParsedMidiDocument {
  const reader = new BinaryReader(buffer);

  if (reader.length < 14) {
    throw new Error("Berkas MIDI terlalu kecil atau tidak valid.");
  }

  const headerId = reader.readString(4);
  if (headerId !== "MThd") {
    throw new Error("Format berkas bukan MIDI standar (header MThd tidak ditemukan).");
  }

  const headerLen = reader.readUint32BE();
  if (headerLen < 6) {
    throw new Error("Header MIDI rusak (panjang header tidak valid).");
  }

  const format = reader.readUint16BE();
  const numTracks = reader.readUint16BE();
  const division = reader.readUint16BE();

  if (format > 2) {
    throw new Error(`Format MIDI tipe ${format} tidak didukung.`);
  }
  if (headerLen > 6) {
    reader.skip(headerLen - 6);
  }

  const isSmpte = (division & 0x8000) !== 0;
  let ppq = division & 0x7fff;
  let smpteMsPerTick = 0;

  if (isSmpte) {
    const rawFrames = (division >> 8) & 0xff;
    const fpsSigned = rawFrames >= 128 ? rawFrames - 256 : -rawFrames;
    const fps = Math.abs(fpsSigned) === 29 ? 29.97 : Math.abs(fpsSigned) || 25;
    const ticksPerFrame = division & 0xff || 40;
    smpteMsPerTick = 1000 / (fps * ticksPerFrame);
    ppq = 480;
  } else if (ppq === 0) {
    ppq = 480;
  }

  const rawNotes: RawMidiNote[] = [];
  const rawTempos: Array<{ tick: number; usPerBeat: number }> = [];
  const timeSigs: TimeSigPoint[] = [];
  const trackNames = new Map<number, string>();
  let maxEndTick = 0;

  for (let t = 0; t < numTracks && reader.pos < reader.length; t++) {
    // Skip any non-MTrk chunks defensively
    while (reader.pos + 8 <= reader.length) {
      const chunkId = reader.readString(4);
      const chunkLen = reader.readUint32BE();
      if (chunkId === "MTrk") {
        const trackEnd = Math.min(reader.length, reader.pos + chunkLen);
        let tick = 0;
        let runningStatus = 0;
        const activeNotes = new Map<string, RawMidiNote>();
        const sustainDownByChannel = new Map<number, boolean>();
        const sustainedNotesByChannel = new Map<number, RawMidiNote[]>();

        const releaseChannelSustained = (channel: number, releaseTick: number) => {
          const list = sustainedNotesByChannel.get(channel);
          if (!list || list.length === 0) return;
          for (const n of list) {
            n.endTick = Math.max(n.tick + 1, releaseTick);
          }
          sustainedNotesByChannel.set(channel, []);
        };

        while (reader.pos < trackEnd) {
          const delta = reader.readVarLen();
          tick += delta;
          if (tick > maxEndTick) maxEndTick = tick;

          let status = reader.peekUint8();
          if (status < 0x80) {
            if (runningStatus === 0) {
              reader.readUint8();
              continue;
            }
            status = runningStatus;
          } else {
            reader.readUint8();
            if (status < 0xf0) {
              runningStatus = status;
            }
          }

          if (status === 0xff) {
            if (reader.pos >= trackEnd) break;
            const metaType = reader.readUint8();
            const metaLen = reader.readVarLen();
            const metaEnd = Math.min(trackEnd, reader.pos + metaLen);

            if (metaType === 0x03 && metaLen > 0 && reader.pos + metaLen <= trackEnd) {
              const d = reader.readBytes(metaLen);
              const decoded = Array.from(d)
                .map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : ""))
                .join("")
                .trim();
              if (decoded && !trackNames.has(t)) {
                trackNames.set(t, decoded);
              }
            } else if (metaType === 0x51 && metaLen === 3 && reader.pos + 3 <= trackEnd) {
              const d = reader.readBytes(3);
              const usPerBeat = (d[0] << 16) | (d[1] << 8) | d[2];
              if (usPerBeat > 0) {
                rawTempos.push({ tick, usPerBeat });
              }
            } else if (metaType === 0x58 && metaLen >= 2 && reader.pos + 2 <= trackEnd) {
              const d = reader.readBytes(metaLen);
              const numerator = Math.max(1, d[0]);
              const denominator = Math.pow(2, d[1] || 2);
              timeSigs.push({ tick, numerator, denominator });
            } else if (metaType === 0x2f) {
              releaseChannelSustained(0, tick);
              reader.pos = trackEnd;
              break;
            }

            reader.pos = metaEnd;
          } else if (status === 0xf0 || status === 0xf7) {
            const sysexLen = reader.readVarLen();
            reader.pos = Math.min(trackEnd, reader.pos + sysexLen);
          } else {
            const cmd = status & 0xf0;
            const ch = status & 0x0f;
            if (reader.pos >= trackEnd) break;
            const d1 = reader.readUint8();
            const d2 =
              cmd === 0xc0 || cmd === 0xd0 || reader.pos >= trackEnd
                ? 0
                : reader.readUint8();

            // Skip General MIDI percussion channel 10 (0-indexed channel 9)
            if (ch === 9) continue;

            if (cmd === 0xb0 && d1 === 64) {
              // Sustain Pedal (CC 64)
              const isDown = d2 >= 64;
              sustainDownByChannel.set(ch, isDown);
              if (!isDown) {
                releaseChannelSustained(ch, tick);
              }
            } else if (cmd === 0x90 && d2 > 0) {
              const key = `${ch}:${d1}`;
              const existing = activeNotes.get(key);
              if (existing) {
                existing.endTick = tick;
              }
              const noteObj: RawMidiNote = {
                tick,
                endTick: tick + Math.round(ppq / 2),
                pitch: d1,
                channel: ch,
                trackIndex: t,
              };
              activeNotes.set(key, noteObj);
              rawNotes.push(noteObj);
            } else if (cmd === 0x80 || (cmd === 0x90 && d2 === 0)) {
              const key = `${ch}:${d1}`;
              const existing = activeNotes.get(key);
              if (existing) {
                if (sustainDownByChannel.get(ch)) {
                  const list = sustainedNotesByChannel.get(ch) ?? [];
                  list.push(existing);
                  sustainedNotesByChannel.set(ch, list);
                } else {
                  existing.endTick = Math.max(existing.tick + 1, tick);
                }
                activeNotes.delete(key);
              }
            }
          }
        }

        for (const ch of sustainedNotesByChannel.keys()) {
          releaseChannelSustained(ch, tick);
        }

        reader.pos = trackEnd;
        break;
      } else {
        reader.skip(chunkLen);
      }
    }
  }

  if (rawNotes.length === 0) {
    throw new Error("Tidak ditemukan nada piano yang dapat dimainkan dalam berkas MIDI ini.");
  }

  // Build per-track summaries for playable tracks
  const trackStats = new Map<number, { count: number; min: number; max: number }>();
  for (const n of rawNotes) {
    const stat = trackStats.get(n.trackIndex);
    if (!stat) {
      trackStats.set(n.trackIndex, { count: 1, min: n.pitch, max: n.pitch });
    } else {
      stat.count++;
      if (n.pitch < stat.min) stat.min = n.pitch;
      if (n.pitch > stat.max) stat.max = n.pitch;
    }
  }

  const tracks: MidiTrackSummary[] = Array.from(trackStats.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([trackIndex, stat]) => ({
      trackIndex,
      name: trackNames.get(trackIndex) || `Track ${trackIndex + 1}`,
      noteCount: stat.count,
      minPitch: stat.min,
      maxPitch: stat.max,
      minNoteName: midiPitchToName(stat.min),
      maxNoteName: midiPitchToName(stat.max),
    }));

  // Build sorted tempo map (collapsed for identical ticks)
  rawTempos.sort((a, b) => a.tick - b.tick);
  const tempoPoints: TempoPoint[] = [];
  if (rawTempos.length === 0 || rawTempos[0].tick > 0) {
    tempoPoints.push({
      tick: 0,
      usPerBeat: DEFAULT_TEMPO_US_PER_BEAT,
      timeMs: 0,
    });
  }
  for (const tp of rawTempos) {
    const prev = tempoPoints[tempoPoints.length - 1];
    if (prev && prev.tick === tp.tick) {
      prev.usPerBeat = tp.usPerBeat;
    } else if (prev) {
      const dt = tp.tick - prev.tick;
      const ms = prev.timeMs + (isSmpte ? dt * smpteMsPerTick : (dt / ppq) * (prev.usPerBeat / 1000));
      tempoPoints.push({ tick: tp.tick, usPerBeat: tp.usPerBeat, timeMs: ms });
    } else {
      tempoPoints.push({ tick: tp.tick, usPerBeat: tp.usPerBeat, timeMs: 0 });
    }
  }

  // Determine duration-weighted primary BPM
  let primaryBpm = 120;
  if (!isSmpte && tempoPoints.length > 0) {
    const lastTick = Math.max(maxEndTick, 1);
    let weightedUs = 0;
    let totalTicks = 0;
    for (let i = 0; i < tempoPoints.length; i++) {
      const segStart = tempoPoints[i].tick;
      const segEnd = i + 1 < tempoPoints.length ? tempoPoints[i + 1].tick : lastTick;
      const span = Math.max(0, segEnd - segStart);
      if (span > 0) {
        weightedUs += tempoPoints[i].usPerBeat * span;
        totalTicks += span;
      }
    }
    const effectiveUs = totalTicks > 0 ? weightedUs / totalTicks : tempoPoints[0].usPerBeat;
    primaryBpm = Math.min(300, Math.max(30, Math.round(60_000_000 / effectiveUs)));
  }

  timeSigs.sort((a, b) => a.tick - b.tick);

  return {
    rawNotes,
    tracks,
    tempoPoints,
    timeSigs,
    ppq,
    isSmpte,
    smpteMsPerTick,
    primaryBpm,
  };
}

/**
 * Converts a decoded MIDI document into Virtual Piano notation with optional
 * track filtering and chord simplification.
 */
export function convertMidiDocument(
  doc: ParsedMidiDocument,
  fileName: string = "song.mid",
  options: MidiConversionOptions = {}
): MidiConversionResult {
  const { rawNotes, tracks, tempoPoints, timeSigs, ppq, isSmpte, smpteMsPerTick, primaryBpm } = doc;

  const availableIndices = tracks.map((t) => t.trackIndex);
  const selectedTrackIndices =
    options.selectedTrackIndices && options.selectedTrackIndices.length > 0
      ? options.selectedTrackIndices.filter((idx) => availableIndices.includes(idx))
      : availableIndices;

  const selectedSet = new Set(
    selectedTrackIndices.length > 0 ? selectedTrackIndices : availableIndices
  );
  const simplifyMode: MidiSimplifyMode = options.simplifyMode ?? "full";

  const filteredNotes = rawNotes.filter((n) => selectedSet.has(n.trackIndex));
  if (filteredNotes.length === 0) {
    throw new Error("Pilih minimal satu track MIDI yang berisi nada.");
  }

  const tickToMs = (targetTick: number): number => {
    if (isSmpte) return targetTick * smpteMsPerTick;
    let active = tempoPoints[0];
    for (let i = 1; i < tempoPoints.length; i++) {
      if (tempoPoints[i].tick <= targetTick) {
        active = tempoPoints[i];
      } else {
        break;
      }
    }
    return active.timeMs + ((targetTick - active.tick) / ppq) * (active.usPerBeat / 1000);
  };

  // Convert notes to ms and group near-simultaneous notes into chords
  const timedNotes = filteredNotes
    .map((n) => ({
      tick: n.tick,
      timeMs: tickToMs(n.tick),
      endMs: tickToMs(Math.max(n.endTick, n.tick + 1)),
      pitch: n.pitch,
    }))
    .sort((a, b) => a.timeMs - b.timeMs || a.pitch - b.pitch);

  const octaveShift = chooseBestOctaveShift(timedNotes.map((n) => n.pitch));

  interface GroupedEvent {
    tick: number;
    timeMs: number;
    endMs: number;
    keys: string[];
    display: string;
    isChord: boolean;
  }

  const grouped: GroupedEvent[] = [];
  let i = 0;
  while (i < timedNotes.length) {
    const anchor = timedNotes[i];
    const cluster = [anchor];
    let j = i + 1;
    while (j < timedNotes.length && timedNotes[j].timeMs - anchor.timeMs <= CHORD_WINDOW_MS) {
      cluster.push(timedNotes[j]);
      j++;
    }

    // Sort cluster low-to-high and map to deduplicated Virtual Piano keys
    cluster.sort((a, b) => a.pitch - b.pitch);
    const seen = new Set<string>();
    const allKeys: string[] = [];
    let maxClusterEndMs = anchor.endMs;
    for (const note of cluster) {
      if (note.endMs > maxClusterEndMs) maxClusterEndMs = note.endMs;
      const vpKey = midiPitchToVirtualKey(note.pitch, octaveShift);
      if (!seen.has(vpKey)) {
        seen.add(vpKey);
        allKeys.push(vpKey);
      }
    }

    let keys = allKeys;
    if (simplifyMode === "melody" && allKeys.length > 1) {
      keys = [allKeys[allKeys.length - 1]];
    } else if (simplifyMode === "balanced" && allKeys.length > 2) {
      keys = [allKeys[0], allKeys[allKeys.length - 1]];
    }

    const isChord = keys.length > 1;
    grouped.push({
      tick: anchor.tick,
      timeMs: anchor.timeMs,
      endMs: maxClusterEndMs,
      keys,
      display: isChord ? `[${keys.join("")}]` : keys[0],
      isChord,
    });

    i = j;
  }

  // Compute per-event delays with cumulative rounding (zero long-term timing drift)
  // Matches play-piano-main/src/midi.ts MIN_MS = 60 and exact t/d preservation
  const midiTimingsMs: number[] = [];
  const midiHoldMs: number[] = [];
  let prevRoundedMs = grouped.length > 0 ? Math.round(grouped[0].timeMs) : 0;

  for (let idx = 0; idx < grouped.length; idx++) {
    const rawHold = Math.round(grouped[idx].endMs - grouped[idx].timeMs);
    const safeHold = Math.min(8000, Math.max(MIN_HOLD_MS, Number.isFinite(rawHold) ? rawHold : 200));
    midiHoldMs.push(safeHold);

    if (idx < grouped.length - 1) {
      const nextRoundedMs = Math.round(grouped[idx + 1].timeMs);
      const deltaMs = Math.max(15, nextRoundedMs - prevRoundedMs);
      midiTimingsMs.push(deltaMs);
      prevRoundedMs += deltaMs;
    } else {
      midiTimingsMs.push(safeHold);
    }
  }

  const totalDelayMs = midiTimingsMs.reduce((acc, v) => acc + v, 0);
  const durationSec = Math.round((totalDelayMs / 1000) * 10) / 10;

  // Format readable median-beat Virtual Piano notation matching play-piano-main eventsToLines
  void timeSigs;
  const positiveGaps = midiTimingsMs.slice(0, -1).filter((g) => g > 0).sort((a, b) => a - b);
  const medianGap = positiveGaps.length > 0 ? positiveGaps[Math.floor(positiveGaps.length / 2)] : 250;
  const beatMs = Math.max(120, medianGap);

  const lines: string[] = [];
  let currentLineTokens: string[] = [];

  for (let idx = 0; idx < grouped.length; idx++) {
    currentLineTokens.push(grouped[idx].display);

    if (idx < grouped.length - 1) {
      const gap = midiTimingsMs[idx];
      if (gap > beatMs * 4 || currentLineTokens.length >= 16) {
        lines.push(currentLineTokens.join(" "));
        currentLineTokens = [];
      } else if (gap > beatMs * 2) {
        currentLineTokens.push("-");
      }
    }
  }

  if (currentLineTokens.length > 0) {
    lines.push(currentLineTokens.join(" "));
  }

  const content = lines.join("\n").trim();
  const totalNotes = grouped.reduce((acc, g) => acc + g.keys.length, 0);
  const chordCount = grouped.filter((g) => g.isChord).length;
  const { title: suggestedTitle, artist: suggestedArtist } = extractMetadataFromFilename(fileName);
  const suggestedDifficulty = suggestDifficultyFromEvents(grouped.length, chordCount, durationSec);

  return {
    content,
    bpm: primaryBpm,
    durationSec,
    totalNotes,
    totalEvents: grouped.length,
    chordCount,
    midiTimingsMs,
    midiHoldMs,
    midiBaseBpm: primaryBpm,
    suggestedTitle,
    suggestedArtist,
    suggestedDifficulty,
    tracks,
    selectedTrackIndices,
    simplifyMode,
  };
}

/**
 * Parses and converts a Standard MIDI File (.mid / .midi) ArrayBuffer in one call.
 */
export function parseMidiFile(
  buffer: ArrayBuffer,
  fileName: string = "song.mid",
  options: MidiConversionOptions = {}
): MidiConversionResult {
  const doc = parseMidiDocument(buffer);
  return convertMidiDocument(doc, fileName, options);
}
