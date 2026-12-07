pub mod db;
pub mod keyboard;
pub mod parser;

use db::{
    db_admin_update_role, db_delete_sheet, db_delete_user, db_get_all_sheets, db_get_all_users,
    db_get_user_by_id, db_login_user, db_register_user, db_reset_user_password, db_save_sheet,
    db_toggle_mfa, db_update_user_password, db_update_user_profile,
};

use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::thread::{self, sleep};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};

static IS_PLAYING: AtomicBool = AtomicBool::new(false);
static IS_PAUSED: AtomicBool = AtomicBool::new(false);
static SEEK_INDEX: AtomicIsize = AtomicIsize::new(-1);

#[derive(Clone, serde::Serialize)]
struct PlaybackStatus {
    is_playing: bool,
    is_paused: bool,
}

#[derive(Clone, serde::Serialize)]
struct CountdownPayload {
    remaining_sec: u32,
}

#[derive(Clone, serde::Serialize)]
struct TickPayload {
    current_index: usize,
    total_events: usize,
    note_display: String,
    hold_ms: Option<u64>,
}

#[derive(Clone, serde::Serialize)]
struct FinishedPayload {
    completed: bool,
    message: String,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct FetchedSheetData {
    pub title: String,
    pub artist: String,
    pub difficulty: String,
    pub bpm: u32,
    pub content: String,
    pub transpose: String,
}

#[tauri::command]
fn parse_sheet(
    raw_content: String,
    bpm: u32,
    midi_timings_ms: Option<Vec<u64>>,
    midi_base_bpm: Option<u32>,
    transpose: Option<i32>,
    midi_hold_ms: Option<Vec<u64>>,
) -> parser::SheetParseResult {
    parser::parse_virtual_piano_sheet_with_options(
        &raw_content,
        bpm,
        midi_timings_ms.as_deref(),
        midi_base_bpm,
        transpose.unwrap_or(0),
        midi_hold_ms.as_deref(),
    )
}

#[tauri::command]
fn stop_playback() -> bool {
    IS_PAUSED.store(false, Ordering::SeqCst);
    let was_playing = IS_PLAYING.swap(false, Ordering::SeqCst);
    was_playing
}

#[tauri::command]
fn pause_playback() -> bool {
    if IS_PLAYING.load(Ordering::SeqCst) {
        IS_PAUSED.store(true, Ordering::SeqCst);
        true
    } else {
        false
    }
}

#[tauri::command]
fn resume_playback() -> bool {
    if IS_PLAYING.load(Ordering::SeqCst) {
        IS_PAUSED.store(false, Ordering::SeqCst);
        true
    } else {
        false
    }
}

#[tauri::command]
fn seek_playback(index: usize) -> bool {
    SEEK_INDEX.store(index as isize, Ordering::SeqCst);
    true
}

#[tauri::command]
fn get_playback_status() -> PlaybackStatus {
    PlaybackStatus {
        is_playing: IS_PLAYING.load(Ordering::SeqCst),
        is_paused: IS_PAUSED.load(Ordering::SeqCst),
    }
}

#[tauri::command]
fn fetch_playpianosheets(url: String) -> Result<FetchedSheetData, String> {
    let clean_url = url.trim();
    if !clean_url.starts_with("http") {
        return Err("URL harus diawali dengan http:// atau https://".to_string());
    }

    let output = std::process::Command::new("curl.exe")
        .args(&[
            "-s",
            "-L",
            "-A",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            clean_url,
        ])
        .output()
        .map_err(|e| format!("Gagal menjalankan request: {}", e))?;

    let html = String::from_utf8_lossy(&output.stdout);
    if html.is_empty() {
        return Err("Halaman tidak merespons atau kosong".to_string());
    }

    // Extract title & artist from <title> tag
    let mut title = "Lagu PlayPianoSheets".to_string();
    let mut artist = "Unknown Artist".to_string();

    if let Some(start) = html.find("<title>") {
        let after = &html[start + 7..];
        if let Some(end) = after.find("</title>") {
            let full_title = &after[..end];
            if let Some(by_idx) = full_title.find(" by ") {
                title = full_title[..by_idx].trim().to_string();
                let rest = &full_title[by_idx + 4..];
                artist = rest.split(" Roblox").next().unwrap_or(rest).trim().to_string();
            } else {
                title = full_title.split(" Roblox").next().unwrap_or(full_title).trim().to_string();
            }
        }
    }

    Ok(FetchedSheetData {
        title,
        artist,
        difficulty: "Normal".to_string(),
        bpm: 120,
        content: "".to_string(),
        transpose: "+4".to_string(),
    })
}

#[tauri::command]
fn start_playback(
    app: tauri::AppHandle,
    events: Vec<parser::NoteEvent>,
    countdown_sec: u32,
    speed_multiplier: f64,
    start_index: Option<usize>,
    end_index: Option<usize>,
    looped: Option<bool>,
) -> Result<String, String> {
    if events.is_empty() {
        return Err("No notes to play".to_string());
    }

    if IS_PLAYING.swap(true, Ordering::SeqCst) {
        return Err("Playback is already running".to_string());
    }
    IS_PAUSED.store(false, Ordering::SeqCst);

    let speed = if speed_multiplier > 0.1 && speed_multiplier < 10.0 {
        speed_multiplier
    } else {
        1.0
    };

    let last_event_idx = events.len().saturating_sub(1);
    let range_end = end_index.unwrap_or(last_event_idx).min(last_event_idx);
    let start_idx = start_index.unwrap_or(0).min(range_end);
    let should_loop = looped.unwrap_or(false);

    thread::spawn(move || {
        // 1. Countdown loop
        let countdown = countdown_sec.clamp(0, 10);
        for sec in (1..=countdown).rev() {
            if !IS_PLAYING.load(Ordering::SeqCst) {
                let _ = app.emit("playback-finished", FinishedPayload {
                    completed: false,
                    message: "Dibatalkan saat countdown".to_string(),
                });
                return;
            }

            #[cfg(windows)]
            if keyboard::win_impl::is_esc_pressed() {
                IS_PLAYING.store(false, Ordering::SeqCst);
                IS_PAUSED.store(false, Ordering::SeqCst);
                let _ = app.emit("playback-finished", FinishedPayload {
                    completed: false,
                    message: "Dibatalkan via ESC".to_string(),
                });
                return;
            }

            let _ = app.emit("playback-countdown", CountdownPayload {
                remaining_sec: sec,
            });
            sleep(Duration::from_millis(1000));
        }

        // Final tick before play
        if !IS_PLAYING.load(Ordering::SeqCst) {
            let _ = app.emit("playback-finished", FinishedPayload {
                completed: false,
                message: "Dibatalkan sebelum mulai".to_string(),
            });
            return;
        }

        let _ = app.emit("playback-countdown", CountdownPayload {
            remaining_sec: 0,
        });
        sleep(Duration::from_millis(100));

        // 2. High-precision cumulative origin-anchored loop (matches play-piano-main/roblox.rs)
        #[cfg(windows)]
        let _timer_guard = keyboard::win_impl::HighResTimerGuard::new();

        let total = events.len();
        let mut offsets_ms = Vec::with_capacity(total + 1);
        let mut cum_ms = 0.0_f64;
        for ev in &events {
            offsets_ms.push(cum_ms);
            cum_ms += ev.delay_after_ms as f64;
        }
        offsets_ms.push(cum_ms);

        let mut completed = true;
        let mut idx = start_idx;
        let mut pass_origin =
            Instant::now() - Duration::from_secs_f64((offsets_ms[idx] / speed) / 1000.0);

        while idx <= range_end && idx < total {
            if !IS_PLAYING.load(Ordering::SeqCst) {
                completed = false;
                break;
            }

            // A. Handle pause state before note execution
            if IS_PAUSED.load(Ordering::SeqCst) {
                while IS_PAUSED.load(Ordering::SeqCst) {
                    if !IS_PLAYING.load(Ordering::SeqCst) {
                        completed = false;
                        break;
                    }

                    // Check if user sought to a new note while paused
                    let sought = SEEK_INDEX.swap(-1, Ordering::SeqCst);
                    if sought >= 0 && (sought as usize) < total {
                        idx = sought as usize;
                        let _ = app.emit("playback-tick", TickPayload {
                            current_index: idx,
                            total_events: total,
                            note_display: events[idx].display.clone(),
                            hold_ms: events[idx].hold_ms.map(|h| ((h as f64) / speed).round().max(40.0) as u64),
                        });
                    }

                    #[cfg(windows)]
                    if keyboard::win_impl::is_esc_pressed() {
                        IS_PLAYING.store(false, Ordering::SeqCst);
                        IS_PAUSED.store(false, Ordering::SeqCst);
                        completed = false;
                        break;
                    }
                    sleep(Duration::from_millis(15));
                }
                pass_origin =
                    Instant::now() - Duration::from_secs_f64((offsets_ms[idx] / speed) / 1000.0);
            }

            if !completed || !IS_PLAYING.load(Ordering::SeqCst) {
                break;
            }

            #[cfg(windows)]
            if keyboard::win_impl::is_esc_pressed() {
                IS_PLAYING.store(false, Ordering::SeqCst);
                IS_PAUSED.store(false, Ordering::SeqCst);
                completed = false;
                break;
            }

            let event = &events[idx];
            let scaled_hold = event
                .hold_ms
                .map(|h| ((h as f64) / speed).round().max(40.0) as u64);

            let _ = app.emit("playback-tick", TickPayload {
                current_index: idx,
                total_events: total,
                note_display: event.display.clone(),
                hold_ms: scaled_hold,
            });

            // Cumulative deadline anchored to pass_origin (zero per-note rounding drift)
            let next_offset_ms = if idx < range_end && idx + 1 < total {
                offsets_ms[idx + 1]
            } else {
                offsets_ms[idx] + (event.delay_after_ms as f64)
            };
            let mut next_note_deadline =
                pass_origin + Duration::from_secs_f64((next_offset_ms / speed) / 1000.0);

            let now_after_tick = Instant::now();
            if next_note_deadline + Duration::from_millis(50) < now_after_tick {
                let lag = now_after_tick.duration_since(next_note_deadline);
                pass_origin += lag;
                next_note_deadline = now_after_tick;
            }

            // Crisp 40ms hardware scan-code tap with 20ms mixed-chord SHIFT gap (matches roblox.rs)
            let gap_ms = ((event.delay_after_ms as f64) / speed).max(5.0);
            let hold_ms = 40.0_f64.min(gap_ms * 0.7).max(5.0);

            #[cfg(windows)]
            let active_targets: Vec<keyboard::win_impl::KeyTarget> = event
                .keys
                .iter()
                .filter_map(|&k| keyboard::win_impl::char_to_key_target(k))
                .collect();

            #[cfg(windows)]
            let (mut shifted_pending, shift_deadline, mut keys_released, key_up_deadline) =
                if !active_targets.is_empty() {
                    let has_plain = active_targets.iter().any(|t| !t.shift);
                    let has_shifted = active_targets.iter().any(|t| t.shift);
                    if has_plain && has_shifted {
                        keyboard::win_impl::press_plain_down(&active_targets);
                        let shift_gap = 20.0_f64.min(gap_ms * 0.3);
                        let s_deadline =
                            now_after_tick + Duration::from_secs_f64(shift_gap / 1000.0);
                        let up_deadline =
                            s_deadline + Duration::from_secs_f64(hold_ms / 1000.0);
                        (true, s_deadline, false, up_deadline)
                    } else {
                        keyboard::win_impl::press_targets_down(&active_targets);
                        let up_deadline =
                            now_after_tick + Duration::from_secs_f64(hold_ms / 1000.0);
                        (false, now_after_tick, false, up_deadline)
                    }
                } else {
                    (false, now_after_tick, true, now_after_tick)
                };

            #[cfg(not(windows))]
            let (mut shifted_pending, shift_deadline, mut keys_released, key_up_deadline) =
                (false, now_after_tick, true, now_after_tick);

            let mut was_paused_in_delay = false;

            loop {
                let now = Instant::now();

                #[cfg(windows)]
                if shifted_pending && now >= shift_deadline {
                    keyboard::win_impl::press_shifted_down(&active_targets);
                    shifted_pending = false;
                }

                #[cfg(windows)]
                if !keys_released && !shifted_pending && now >= key_up_deadline {
                    keyboard::win_impl::release_targets_up(&active_targets);
                    keys_released = true;
                }

                if !IS_PLAYING.load(Ordering::SeqCst) {
                    #[cfg(windows)]
                    if !keys_released {
                        keyboard::win_impl::release_targets_up(&active_targets);
                    }
                    completed = false;
                    break;
                }

                #[cfg(windows)]
                if keyboard::win_impl::is_esc_pressed() {
                    if !keys_released {
                        keyboard::win_impl::release_targets_up(&active_targets);
                    }
                    IS_PLAYING.store(false, Ordering::SeqCst);
                    IS_PAUSED.store(false, Ordering::SeqCst);
                    completed = false;
                    break;
                }

                if IS_PAUSED.load(Ordering::SeqCst) {
                    #[cfg(windows)]
                    if !keys_released {
                        keyboard::win_impl::release_targets_up(&active_targets);
                    }
                    was_paused_in_delay = true;

                    if idx + 1 < total {
                        idx += 1;
                        let _ = app.emit("playback-tick", TickPayload {
                            current_index: idx,
                            total_events: total,
                            note_display: events[idx].display.clone(),
                            hold_ms: events[idx].hold_ms.map(|h| ((h as f64) / speed).round().max(40.0) as u64),
                        });
                    }

                    while IS_PAUSED.load(Ordering::SeqCst) {
                        if !IS_PLAYING.load(Ordering::SeqCst) {
                            completed = false;
                            break;
                        }

                        let sought = SEEK_INDEX.swap(-1, Ordering::SeqCst);
                        if sought >= 0 && (sought as usize) < total {
                            idx = sought as usize;
                            let _ = app.emit("playback-tick", TickPayload {
                                current_index: idx,
                                total_events: total,
                                note_display: events[idx].display.clone(),
                                hold_ms: events[idx].hold_ms.map(|h| ((h as f64) / speed).round().max(40.0) as u64),
                            });
                        }

                        #[cfg(windows)]
                        if keyboard::win_impl::is_esc_pressed() {
                            IS_PLAYING.store(false, Ordering::SeqCst);
                            IS_PAUSED.store(false, Ordering::SeqCst);
                            completed = false;
                            break;
                        }
                        sleep(Duration::from_millis(15));
                    }
                    pass_origin =
                        Instant::now() - Duration::from_secs_f64((offsets_ms[idx] / speed) / 1000.0);
                    break;
                }

                if now >= next_note_deadline {
                    #[cfg(windows)]
                    if !keys_released {
                        keyboard::win_impl::release_targets_up(&active_targets);
                    }
                    break;
                }

                let mut next_wakeup = next_note_deadline;
                if shifted_pending && shift_deadline < next_wakeup {
                    next_wakeup = shift_deadline;
                } else if !keys_released && key_up_deadline < next_wakeup {
                    next_wakeup = key_up_deadline;
                }

                if let Some(left) = next_wakeup.checked_duration_since(now) {
                    if left > Duration::from_millis(2) {
                        sleep((left - Duration::from_millis(2)).min(Duration::from_millis(20)));
                    } else {
                        std::hint::spin_loop();
                    }
                }
            }

            if !completed || !IS_PLAYING.load(Ordering::SeqCst) {
                break;
            }

            if !was_paused_in_delay {
                idx += 1;
                if idx > range_end && should_loop {
                    idx = start_idx;
                    pass_origin = next_note_deadline
                        - Duration::from_secs_f64((offsets_ms[idx] / speed) / 1000.0);
                }
            }
        }

        IS_PLAYING.store(false, Ordering::SeqCst);
        IS_PAUSED.store(false, Ordering::SeqCst);

        let _ = app.emit("playback-finished", FinishedPayload {
            completed,
            message: if completed {
                "Selesai memainkan lagu!".to_string()
            } else {
                "Dihentikan".to_string()
            },
        });
    });

    Ok("Playback started".to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            // Initialize local SQLite database
            let db_path = match app.path().app_data_dir() {
                Ok(dir) => dir.join("autopiano.db"),
                Err(_) => std::path::PathBuf::from("autopiano.db"),
            };
            let conn = db::init_database(&db_path).expect("Failed to initialize SQLite database");
            app.manage(db::DbState(std::sync::Mutex::new(conn)));

            let handle = app.handle().clone();
            thread::spawn(move || loop {
                sleep(Duration::from_millis(35));

                #[cfg(windows)]
                {
                    if keyboard::win_impl::is_esc_pressed() {
                        if IS_PLAYING.load(Ordering::SeqCst) {
                            IS_PLAYING.store(false, Ordering::SeqCst);
                            IS_PAUSED.store(false, Ordering::SeqCst);
                            let _ = handle.emit("hotkey-esc-pressed", ());
                            sleep(Duration::from_millis(250));
                        }
                    }

                    if keyboard::win_impl::is_f6_pressed() {
                        if IS_PLAYING.load(Ordering::SeqCst) {
                            let was_paused = IS_PAUSED.load(Ordering::SeqCst);
                            IS_PAUSED.store(!was_paused, Ordering::SeqCst);
                            if was_paused {
                                let _ = handle.emit("playback-resumed", ());
                            } else {
                                let _ = handle.emit("playback-paused", ());
                            }
                        } else {
                            let _ = handle.emit("hotkey-f6-pressed", ());
                        }
                        sleep(Duration::from_millis(350));
                    }
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            parse_sheet,
            start_playback,
            stop_playback,
            pause_playback,
            resume_playback,
            seek_playback,
            get_playback_status,
            fetch_playpianosheets,
            db_get_all_sheets,
            db_save_sheet,
            db_delete_sheet,
            db_register_user,
            db_login_user,
            db_get_user_by_id,
            db_update_user_profile,
            db_update_user_password,
            db_reset_user_password,
            db_toggle_mfa,
            db_get_all_users,
            db_admin_update_role,
            db_delete_user
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
