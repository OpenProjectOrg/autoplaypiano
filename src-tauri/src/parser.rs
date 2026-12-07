use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NoteEvent {
    pub display: String,
    pub keys: Vec<char>,
    pub is_chord: bool,
    pub delay_after_ms: u64,
    #[serde(default)]
    pub hold_ms: Option<u64>,
    pub line_number: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SheetParseResult {
    pub events: Vec<NoteEvent>,
    pub total_notes: usize,
    pub estimated_duration_sec: f64,
}

const VIRTUAL_PIANO_KEYS: &str =
    "1!2@34$5%6^78*9(0qQwWeErtTyYuiIoOpPasSdDfgGhHjJklLzZxcCvVbBnm";

pub fn transpose_piano_char(c: char, semitones: i32) -> char {
    if semitones == 0 {
        return c;
    }
    if let Some(pos) = VIRTUAL_PIANO_KEYS.find(c) {
        let len = VIRTUAL_PIANO_KEYS.len() as i32;
        let mut shifted = (pos as i32) + semitones;
        while shifted < 0 {
            shifted += 12;
        }
        while shifted >= len {
            shifted -= 12;
        }
        VIRTUAL_PIANO_KEYS.as_bytes()[shifted as usize] as char
    } else {
        c
    }
}

pub fn parse_virtual_piano_sheet(raw_content: &str, bpm: u32) -> SheetParseResult {
    parse_virtual_piano_sheet_with_options(raw_content, bpm, None, None, 0, None)
}

pub fn parse_virtual_piano_sheet_with_options(
    raw_content: &str,
    bpm: u32,
    midi_timings_ms: Option<&[u64]>,
    _midi_base_bpm: Option<u32>,
    transpose: i32,
    midi_hold_ms: Option<&[u64]>,
) -> SheetParseResult {
    let mut events = Vec::new();
    let mut total_notes = 0;

    // Standard Virtual Piano & PlayPianoSheets timing calibration
    // At 120 BPM, standard quarter note = 500ms.
    // Standard Roblox / PlayPianoSheets notes (like Golden Hour arpeggios) flow at 1/4 or 1/3 of a beat (~125ms-145ms).
    let safe_bpm = bpm.clamp(30, 300);
    let quarter_note_ms = 60_000.0 / (safe_bpm as f64);
    
    // Normal step delay between notes separated by single space or consecutive
    let step_delay_ms = ((quarter_note_ms / 4.0) * 1.15).round() as u64; // ~144ms at 120 BPM
    let fast_delay_ms = (step_delay_ms as f64 * 0.65).round() as u64;    // ~94ms for unspaced runs
    let rest_delay_ms = step_delay_ms;                                    // for hyphens '-'
    let bar_delay_ms = (quarter_note_ms * 0.75).round() as u64;          // for '|' measure breaks

    let mut line_idx = 0usize;
    for line in raw_content.lines() {
        line_idx += 1;
        let trimmed = line.trim();
        if trimmed.starts_with('#') || trimmed.starts_with("//") {
            continue;
        }

        let mut chars = trimmed.chars().peekable();
        while let Some(&c) = chars.peek() {
            match c {
                '[' | '{' => {
                    chars.next(); // consume opening bracket
                    let close_char = if c == '[' { ']' } else { '}' };
                    let mut chord_keys = Vec::new();

                    while let Some(&ch) = chars.peek() {
                        if ch == close_char {
                            chars.next(); // consume closing bracket
                            break;
                        }
                        if is_valid_piano_key(ch) {
                            chord_keys.push(ch);
                        }
                        chars.next();
                    }

                    if !chord_keys.is_empty() {
                        total_notes += chord_keys.len();
                        let display_str = format!("[{}]", chord_keys.iter().collect::<String>());

                        // Determine delay after chord
                        let mut extra_delay = step_delay_ms;
                        let mut space_count = 0;

                        // Check if immediately followed by another character without spaces
                        if let Some(&next_c) = chars.peek() {
                            if is_valid_piano_key(next_c) || next_c == '[' || next_c == '{' {
                                extra_delay = fast_delay_ms;
                            }
                        }

                        while let Some(&next_c) = chars.peek() {
                            if next_c == ' ' {
                                space_count += 1;
                                chars.next();
                            } else if next_c == '-' || next_c == '~' {
                                extra_delay += rest_delay_ms;
                                chars.next();
                            } else if next_c == '|' {
                                extra_delay += bar_delay_ms;
                                chars.next();
                            } else {
                                break;
                            }
                        }

                        // Only extra spaces beyond the first separator add extra pause
                        if space_count > 1 {
                            extra_delay += rest_delay_ms * ((space_count - 1) as u64);
                        }

                        events.push(NoteEvent {
                            display: display_str,
                            keys: chord_keys,
                            is_chord: true,
                            delay_after_ms: extra_delay,
                            hold_ms: None,
                            line_number: line_idx,
                        });
                    }
                }
                ' ' => {
                    chars.next();
                    if let Some(last) = events.last_mut() {
                        last.delay_after_ms += rest_delay_ms;
                    }
                }
                '|' => {
                    chars.next();
                    if let Some(last) = events.last_mut() {
                        last.delay_after_ms += bar_delay_ms;
                    }
                }
                '-' | '~' => {
                    chars.next();
                    if let Some(last) = events.last_mut() {
                        last.delay_after_ms += rest_delay_ms;
                    }
                }
                _ => {
                    chars.next();
                    if is_valid_piano_key(c) {
                        total_notes += 1;
                        let mut extra_delay = step_delay_ms;
                        let mut space_count = 0;

                        // Check if immediately followed by another character without spaces
                        if let Some(&next_c) = chars.peek() {
                            if is_valid_piano_key(next_c) || next_c == '[' || next_c == '{' {
                                extra_delay = fast_delay_ms;
                            }
                        }

                        while let Some(&next_c) = chars.peek() {
                            if next_c == ' ' {
                                space_count += 1;
                                chars.next();
                            } else if next_c == '-' || next_c == '~' {
                                extra_delay += rest_delay_ms;
                                chars.next();
                            } else if next_c == '|' {
                                extra_delay += bar_delay_ms;
                                chars.next();
                            } else {
                                break;
                            }
                        }

                        // Only extra spaces beyond the first separator add extra pause
                        if space_count > 1 {
                            extra_delay += rest_delay_ms * ((space_count - 1) as u64);
                        }

                        events.push(NoteEvent {
                            display: c.to_string(),
                            keys: vec![c],
                            is_chord: false,
                            delay_after_ms: extra_delay,
                            hold_ms: None,
                            line_number: line_idx,
                        });
                    }
                }
            }
        }

        // Natural pause at phrase / line end
        if let Some(last) = events.last_mut() {
            last.delay_after_ms += step_delay_ms;
        }
    }

    // Apply exact MuseScore MIDI millisecond timings 1:1 (independent of BPM)
    let event_count = events.len();
    if let Some(timings) = midi_timings_ms {
        if timings.len() == event_count && !timings.is_empty() {
            for (idx, (event, &raw_ms)) in events.iter_mut().zip(timings.iter()).enumerate() {
                event.delay_after_ms = raw_ms.max(20);
                if let Some(holds) = midi_hold_ms {
                    if holds.len() == event_count {
                        event.hold_ms = Some(holds[idx].max(24));
                    }
                }
            }
        }
    }

    // Shift keys sent to SendInput when transpose is active (display stays aligned with sheet & synth)
    let safe_transpose = transpose.clamp(-12, 12);
    if safe_transpose != 0 {
        for event in &mut events {
            event.keys = event
                .keys
                .iter()
                .map(|&k| transpose_piano_char(k, safe_transpose))
                .collect();
        }
    }

    let total_ms: u64 = events.iter().map(|e| e.delay_after_ms).sum();
    let estimated_duration_sec = (total_ms as f64) / 1000.0;

    SheetParseResult {
        events,
        total_notes,
        estimated_duration_sec,
    }
}

pub fn is_valid_piano_key(c: char) -> bool {
    c.is_ascii_alphanumeric()
        || matches!(
            c,
            '!' | '@' | '#' | '$' | '%' | '^' | '&' | '*' | '(' | ')'
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn applies_exact_midi_timings_directly_from_musescore() {
        let sheet = "9 0 w | [5w] 7 9";
        let timings = vec![286, 286, 286, 286, 286, 857];
        let holds = vec![270, 270, 270, 1600, 270, 820];
        let parsed = parse_virtual_piano_sheet_with_options(
            sheet,
            120,
            Some(&timings),
            Some(105),
            0,
            Some(&holds),
        );
        assert_eq!(parsed.events.len(), 6);
        assert_eq!(parsed.events[0].delay_after_ms, 286);
        assert_eq!(parsed.events[5].delay_after_ms, 857);
        assert_eq!(parsed.events[3].hold_ms, Some(1600));
    }

    #[test]
    fn falls_back_to_text_timing_when_midi_length_mismatches() {
        let sheet = "a s d f";
        let mismatched = vec![500, 500];
        let with_mismatch = parse_virtual_piano_sheet_with_options(
            sheet,
            120,
            Some(&mismatched),
            Some(120),
            0,
            None,
        );
        let baseline = parse_virtual_piano_sheet(sheet, 120);
        assert_eq!(with_mismatch.events.len(), 4);
        assert_eq!(
            with_mismatch.events[0].delay_after_ms,
            baseline.events[0].delay_after_ms
        );
    }

    #[test]
    fn transposes_playback_keys_with_octave_folding() {
        assert_eq!(VIRTUAL_PIANO_KEYS.len(), 61);
        // '8' is C4 (index 12). +2 semitones -> D4 ('9'), +12 -> C5 ('t')
        let parsed_up2 =
            parse_virtual_piano_sheet_with_options("8 [80]", 120, None, None, 2, None);
        assert_eq!(parsed_up2.events[0].keys, vec!['9']);
        assert_eq!(parsed_up2.events[1].keys, vec!['9', 'Q']);
        assert_eq!(parsed_up2.events[1].display, "[80]");

        let parsed_oct = parse_virtual_piano_sheet_with_options("8", 120, None, None, 12, None);
        assert_eq!(parsed_oct.events[0].keys, vec!['t']);

        // '1' is C3 (index 0). -1 semitone wraps into C#3..B3 -> B3 ('7')
        let parsed_down1 = parse_virtual_piano_sheet_with_options("1", 120, None, None, -1, None);
        assert_eq!(parsed_down1.events[0].keys, vec!['7']);
    }
}
