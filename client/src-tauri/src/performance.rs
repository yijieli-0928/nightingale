use std::fs::File;
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

const INST_GAIN: f32 = 0.8;
const VOCAL_GAIN: f32 = 1.0;

// ── Microphone capture ────────────────────────────────────────────────────

static STREAM_RATE: AtomicU32 = AtomicU32::new(0);
static RECORDING: AtomicBool = AtomicBool::new(false);

struct MicRecorder {
    file: BufWriter<File>,
    path: PathBuf,
    data_bytes: u32,
}

static RECORDER: Mutex<Option<MicRecorder>> = Mutex::new(None);
static LAST_RECORDING: Mutex<Option<PathBuf>> = Mutex::new(None);

pub(crate) fn set_stream_rate(rate: u32) {
    STREAM_RATE.store(rate, Ordering::Relaxed);
}

pub(crate) fn recording_enabled() -> bool {
    RECORDING.load(Ordering::Relaxed)
}

/// Called from the microphone input callback. Cheap no-op while not recording.
pub(crate) fn mic_tap(samples: &[f32]) {
    if !RECORDING.load(Ordering::Relaxed) {
        return;
    }
    let Ok(mut guard) = RECORDER.lock() else {
        return;
    };
    let Some(recorder) = guard.as_mut() else {
        return;
    };
    for sample in samples {
        let value = (sample.clamp(-1.0, 1.0) * 32767.0) as i16;
        if recorder.file.write_all(&value.to_le_bytes()).is_ok() {
            recorder.data_bytes += 2;
        }
    }
}

fn wav_writer_create(path: PathBuf, sample_rate: u32) -> std::io::Result<MicRecorder> {
    let mut file = BufWriter::new(File::create(&path)?);
    file.write_all(b"RIFF")?;
    file.write_all(&0u32.to_le_bytes())?; // placeholder: riff size
    file.write_all(b"WAVE")?;
    file.write_all(b"fmt ")?;
    file.write_all(&16u32.to_le_bytes())?;
    file.write_all(&1u16.to_le_bytes())?; // PCM
    file.write_all(&1u16.to_le_bytes())?; // mono
    file.write_all(&sample_rate.to_le_bytes())?;
    file.write_all(&(sample_rate * 2).to_le_bytes())?; // byte rate
    file.write_all(&2u16.to_le_bytes())?; // block align
    file.write_all(&16u16.to_le_bytes())?; // bits per sample
    file.write_all(b"data")?;
    file.write_all(&0u32.to_le_bytes())?; // placeholder: data size
    Ok(MicRecorder {
        file,
        path,
        data_bytes: 0,
    })
}

fn wav_writer_finalize(recorder: MicRecorder) -> std::io::Result<PathBuf> {
    let MicRecorder {
        mut file,
        path,
        data_bytes,
    } = recorder;
    file.flush()?;
    let mut f = file.into_inner().map_err(|e| e.into_error())?;
    f.seek(SeekFrom::Start(4))?;
    f.write_all(&(36 + data_bytes).to_le_bytes())?;
    f.seek(SeekFrom::Start(40))?;
    f.write_all(&data_bytes.to_le_bytes())?;
    f.flush()?;
    Ok(path)
}

fn read_wav_sample_rate(path: &std::path::Path) -> u32 {
    let mut buf = [0u8; 44];
    let Ok(mut f) = File::open(path) else {
        return 48000;
    };
    if f.read_exact(&mut buf).is_err() {
        return 48000;
    }
    u32::from_le_bytes([buf[24], buf[25], buf[26], buf[27]])
}

// ── Tauri commands ────────────────────────────────────────────────────────

#[tauri::command]
pub(crate) fn start_perf_recording() -> Result<(), String> {
    // If a recording is already running (e.g. the user restarted the song and
    // start() fired twice), the old take must NOT keep running: the front-end
    // resets its startedAt clock, so a stale recording would leave the file
    // axis ahead of the frame axis and shift every mixed vocal earlier.
    // Finalize-and-discard the stale take, then start fresh.
    if RECORDING.load(Ordering::Relaxed) {
        if let Ok(mut guard) = RECORDER.lock() {
            if let Some(stale) = guard.take() {
                if let Ok(path) = wav_writer_finalize(stale) {
                    let _ = std::fs::remove_file(path);
                }
            }
        }
    }
    let dir = performances_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let rate = {
        let stored = STREAM_RATE.load(Ordering::Relaxed);
        if stored == 0 { 48000 } else { stored }
    };
    let path = dir.join(format!("tmp_{millis}_vocals.wav"));
    let recorder = wav_writer_create(path, rate).map_err(|e| e.to_string())?;
    *RECORDER.lock().map_err(|e| e.to_string())? = Some(recorder);
    RECORDING.store(true, Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
pub(crate) fn stop_perf_recording() -> Result<Option<String>, String> {
    RECORDING.store(false, Ordering::Relaxed);
    let recorder = RECORDER
        .lock()
        .map_err(|e| e.to_string())?
        .take();
    match recorder {
        Some(recorder) => {
            let path = wav_writer_finalize(recorder).map_err(|e| e.to_string())?;
            *LAST_RECORDING
                .lock()
                .map_err(|e| e.to_string())? = Some(path.clone());
            Ok(Some(path.to_string_lossy().into_owned()))
        }
        None => Ok(None),
    }
}

// ── Performance storage ───────────────────────────────────────────────────

#[derive(Serialize, Deserialize, Clone)]
pub(crate) struct PerfSummary {
    id: String,
    file_hash: String,
    score: f64,
    played_at: i64,
    duration_sec: f64,
    has_mixed: bool,
}

#[derive(Serialize)]
pub(crate) struct PerfDetail {
    id: String,
    file_hash: String,
    score: f64,
    played_at: i64,
    duration_sec: f64,
    frames: Vec<Vec<Option<f64>>>,
    mixed_path: Option<String>,
    vocal_path: Option<String>,
}

fn performances_dir() -> PathBuf {
    app_core::nightingale_dir().join("performances")
}

fn frames_path(dir: &PathBuf, id: &str) -> PathBuf {
    dir.join(format!("{id}_frames.json"))
}

fn summary_path(dir: &PathBuf, id: &str) -> PathBuf {
    dir.join(format!("{id}_summary.json"))
}

// ── Mixing ────────────────────────────────────────────────────────────────

fn decode_mp3_mono(path: &std::path::Path) -> Result<(Vec<f32>, u32), String> {
    let src = File::open(path).map_err(|e| e.to_string())?;
    let mss = MediaSourceStream::new(Box::new(src), Default::default());
    let mut hint = Hint::new();
    hint.with_extension("mp3");

    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| e.to_string())?;
    let mut format = probed.format;

    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or("no audio track in instrumental file")?
        .clone();
    let track_id = track.id;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| e.to_string())?;

    let mut out: Vec<f32> = Vec::new();
    let mut rate: u32 = 0;
    loop {
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            Err(SymphoniaError::IoError(err))
                if err.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(e) => return Err(e.to_string()),
        };
        if packet.track_id() != track_id {
            continue;
        }
        match decoder.decode(&packet) {
            Ok(decoded) => {
                let spec = *decoded.spec();
                rate = spec.rate;
                let channels = spec.channels.count().max(1);
                let mut sbuf = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
                sbuf.copy_interleaved_ref(decoded);
                for frame in sbuf.samples().chunks(channels) {
                    let sum: f32 = frame.iter().sum();
                    out.push(sum / channels as f32);
                }
            }
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(e) => return Err(e.to_string()),
        }
    }
    if rate == 0 {
        return Err("instrumental decode produced no audio".into());
    }
    Ok((out, rate))
}

fn resample_linear(input: &[f32], from: u32, to: u32) -> Vec<f32> {
    if from == to || input.is_empty() {
        return input.to_vec();
    }
    let ratio = f64::from(from) / f64::from(to);
    let out_len = ((input.len() as f64) / ratio) as usize;
    (0..out_len)
        .map(|i| {
            let pos = i as f64 * ratio;
            let i0 = pos.floor() as usize;
            let i1 = (i0 + 1).min(input.len() - 1);
            let frac = (pos - i0 as f64) as f32;
            input[i0] * (1.0 - frac) + input[i1] * frac
        })
        .collect()
}

fn normalize_peak(samples: &mut [f32]) {
    let peak = samples
        .iter()
        .fold(0.0f32, |acc, s| acc.max(s.abs()));
    if peak > 0.01 {
        let gain = (0.9 / peak).min(4.0);
        for s in samples.iter_mut() {
            *s *= gain;
        }
    }
}

/// Mean active loudness: RMS over 1 s windows, keeping only the louder half.
/// Silence between phrases would otherwise drag the mean down and inflate
/// the gain.
fn active_rms(samples: &[f32], rate: u32) -> f32 {
    let win = rate as usize;
    if win == 0 || samples.len() < win {
        return 0.0;
    }
    let m = samples.len() / win;
    let mut windows: Vec<f32> = (0..m)
        .map(|i| {
            let s = &samples[i * win..(i + 1) * win];
            s.iter().map(|x| (*x as f64) * (*x as f64)).sum::<f64>().sqrt() as f32
        })
        .collect();
    windows.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let kept = &windows[m / 2..];
    kept.iter().map(|x| (*x as f64) * (*x as f64)).sum::<f64>().sqrt() as f32
}

/// Mic level varies a lot between sessions (peak normalization alone leaves
/// the vocal far quieter than the mix). Match the user's active loudness to
/// a reference: the original singer's vocal stem when available (like-for-
/// like, scale 1.0), else the instrumental (scale 1.25 so vocals sit slightly
/// above it). Gain capped to keep noise from blowing up.
fn balance_vocal_loudness(vocal: &mut [f32], rate: u32, reference: &[f32], target_scale: f32) {
    let vr = active_rms(vocal, rate);
    let rr = active_rms(reference, rate);
    if vr > 1e-4 && rr > 1e-4 {
        let gain = ((rr * target_scale) / vr).clamp(1.0, 8.0);
        tracing::info!("[performance] loudness balance: vocal_rms={vr:.4} ref_rms={rr:.4} gain={gain:.2}");
        for s in vocal.iter_mut() {
            *s *= gain;
        }
    }
}

fn write_wav_mono(path: &std::path::Path, samples: &[f32], rate: u32) -> Result<(), String> {
    let mut recorder = wav_writer_create(path.to_path_buf(), rate).map_err(|e| e.to_string())?;
    recorder
        .file
        .write_all(
            &samples
                .iter()
                .flat_map(|s| {
                    let v = (s.clamp(-1.0, 1.0) * 32767.0) as i16;
                    v.to_le_bytes()
                })
                .collect::<Vec<u8>>(),
        )
        .map_err(|e| e.to_string())?;
    recorder.data_bytes = (samples.len() * 2) as u32;
    wav_writer_finalize(recorder).map_err(|e| e.to_string())?;
    Ok(())
}

fn mix_with_instrumental(
    vocal_path: &std::path::Path,
    instrumental_path: &std::path::Path,
    vocals_stem_path: Option<&std::path::Path>,
    mixed_path: &std::path::Path,
    frames: &[Vec<Option<f64>>],
) -> Result<(), String> {
    let rate = read_wav_sample_rate(vocal_path);
    let mut vocal = decode_wav_mono(vocal_path)?;
    normalize_peak(&mut vocal);
    let (inst, inst_rate) = decode_mp3_mono(instrumental_path)?;
    let inst = resample_linear(&inst, inst_rate, rate);
    match vocals_stem_path.filter(|p| p.is_file()).map(decode_mp3_mono) {
        Some(Ok((stem, stem_rate))) => {
            let stem = resample_linear(&stem, stem_rate, rate);
            balance_vocal_loudness(&mut vocal, rate, &stem, 1.0);
        }
        _ => balance_vocal_loudness(&mut vocal, rate, &inst, 1.25),
    }
    let rate_f = rate as f64;

    // Re-align the vocal recording with the instrumental along the playback
    // time axis. Column 0 of each frame is the playback position, which does
    // NOT advance uniformly: the user can seek back to redo a passage, so the
    // recording (a continuous stream) must be re-mapped per frame instead of
    // being hard-aligned at sample 0.
    //
    // Real recording time per frame: newer sessions store it in column 4
    // (realTime). For archives without it, fall back to a uniform spread of
    // the recording duration across frames.
    let n = frames.len();
    if n < 2 {
        return Err("not enough pitch frames to align mixing".into());
    }
    let uniform_dt = vocal.len() as f64 / rate_f / n as f64;
    let real_t: Vec<f64> = if frames.iter().all(|f| f.len() >= 5 && f[4].is_some()) {
        frames.iter().map(|f| f[4].unwrap()).collect()
    } else {
        (0..n).map(|i| i as f64 * uniform_dt).collect()
    };

    let mut out = vec![0.0f32; vocal.len().max(inst.len())];

    // Build continuous segments between seek boundaries. Within a segment the
    // playback axis advances at 1x, so the whole segment is re-sampled with a
    // SINGLE stable ratio (real span / played span, ~1.0). Re-sampling per
    // frame instead would stretch each ~40 ms slice by a jittering ratio
    // (realTime comes from the wall clock) and audibly destroys the vocal.
    let mut seg_start = 0usize;
    let mut segs: Vec<(usize, usize)> = Vec::new();
    for i in 0..n - 1 {
        let t0 = frames[i][0].unwrap_or(0.0);
        let t1 = frames[i + 1][0].unwrap_or(t0);
        if t1 < t0 - 0.2 || t1 - t0 > 1.0 {
            segs.push((seg_start, i + 1));
            seg_start = i + 1;
        }
    }
    segs.push((seg_start, n - 1));

    // Seek-back: drop the superseded take in [t1, t0). Forward seek: drop any
    // vocal previously written in [t0, t1) (the passage was skipped).
    for i in 0..n - 1 {
        let t0 = frames[i][0].unwrap_or(0.0);
        let t1 = frames[i + 1][0].unwrap_or(t0);
        let (a, b) = if t1 < t0 - 0.2 {
            (t1, t0)
        } else if t1 - t0 > 1.0 {
            (t0, t1)
        } else {
            continue;
        };
        let a = (a * rate_f) as usize;
        let b = ((b * rate_f) as usize).min(out.len());
        if a < b {
            for s in &mut out[a..b] {
                *s = 0.0;
            }
        }
    }

    for (s, e) in &segs {
        let t_s = frames[*s][0].unwrap_or(0.0);
        let t_e = frames[*e][0].unwrap_or(t_s);
        let r_s = real_t[*s];
        let r_e = real_t[*e];
        if t_e <= t_s || r_e <= r_s {
            continue;
        }
        let da = (t_s * rate_f) as usize;
        let dst_len = ((t_e - t_s) * rate_f) as usize;
        let sa = (r_s * rate_f) as usize;
        let src_len = (((r_e - r_s) * rate_f) as usize)
            .min(vocal.len().saturating_sub(sa));
        if dst_len == 0 || src_len < 2 {
            continue;
        }
        for j in 0..dst_len {
            let idx = da + j;
            if idx >= out.len() {
                break;
            }
            let p = j as f64 / dst_len as f64 * (src_len - 1) as f64;
            let i0 = p as usize;
            let i1 = (i0 + 1).min(src_len - 1);
            let frac = (p - i0 as f64) as f32;
            out[idx] += (vocal[sa + i0] * (1.0 - frac) + vocal[sa + i1] * frac) * VOCAL_GAIN;
        }
    }

    // Tail after the last frame (post-song stop): place as-is.
    let rl = real_t[n - 1];
    let tl = frames[n - 1][0].unwrap_or(0.0);
    let sa = (rl * rate_f) as usize;
    let da = (tl * rate_f) as usize;
    let seg = vocal.len().saturating_sub(sa).min(out.len().saturating_sub(da));
    if seg > 0 && da < out.len() {
        for j in 0..seg {
            out[da + j] += vocal[sa + j] * VOCAL_GAIN;
        }
    }

    for i in 0..out.len() {
        let m = inst.get(i).copied().unwrap_or(0.0) * INST_GAIN;
        out[i] = (out[i] + m).clamp(-1.0, 1.0);
    }
    let out_len = inst.len().max(1);
    out.truncate(out_len);
    write_wav_mono(mixed_path, &out, rate)
}

fn decode_wav_mono(path: &std::path::Path) -> Result<Vec<f32>, String> {
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    // Locate the data chunk; fall back to offset 44 for plain PCM layout.
    let mut data_off = 44usize;
    let mut data_len = bytes.len().saturating_sub(44);
    if bytes.len() > 12 && &bytes[0..4] == b"RIFF" {
        let mut pos = 12usize;
        while pos + 8 <= bytes.len() {
            let id = &bytes[pos..pos + 4];
            let size = u32::from_le_bytes([
                bytes[pos + 4],
                bytes[pos + 5],
                bytes[pos + 6],
                bytes[pos + 7],
            ]) as usize;
            if id == b"data" {
                data_off = pos + 8;
                data_len = size.min(bytes.len().saturating_sub(data_off));
                break;
            }
            pos += 8 + size + (size & 1);
        }
    }
    let mut out = Vec::with_capacity(data_len / 2);
    let mut chunks = bytes[data_off..data_off + data_len].chunks_exact(2);
    for chunk in &mut chunks {
        out.push(i16::from_le_bytes([chunk[0], chunk[1]]) as f32 / 32767.0);
    }
    Ok(out)
}

// ── Save / list / read ────────────────────────────────────────────────────

#[tauri::command]
pub(crate) async fn save_performance(
    file_hash: String,
    score: f64,
    played_at: i64,
    frames: Vec<Vec<Option<f64>>>,
) -> Result<String, String> {
    let vocal_path = LAST_RECORDING
        .lock()
        .map_err(|e| e.to_string())?
        .take()
        .ok_or("no microphone recording was captured for this session")?;
    tokio::task::spawn_blocking(move || save_performance_blocking(file_hash, score, played_at, vocal_path, frames))
        .await
        .map_err(|e| e.to_string())?
}

fn save_performance_blocking(
    file_hash: String,
    score: f64,
    played_at: i64,
    vocal_path: PathBuf,
    frames: Vec<Vec<Option<f64>>>,
) -> Result<String, String> {
    if frames.is_empty() {
        return Err("no pitch frames recorded".into());
    }
    let dir = performances_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let id = format!(
        "{}_{}",
        played_at,
        file_hash.chars().take(8).collect::<String>()
    );

    let vocal_dst = dir.join(format!("{id}_vocals.wav"));
    if vocal_path != vocal_dst {
        std::fs::rename(&vocal_path, &vocal_dst).map_err(|e| e.to_string())?;
    }

    let mut has_mixed = false;
    let paths = app_core::get_audio_paths(&file_hash);
    let inst = PathBuf::from(&paths.instrumental);
    let vocals_stem = paths.vocals.as_ref().map(PathBuf::from);
    if inst.is_file() {
        let mixed_dst = dir.join(format!("{id}_mixed.wav"));
        if mix_with_instrumental(&vocal_dst, &inst, vocals_stem.as_deref(), &mixed_dst, &frames).is_ok() {
            has_mixed = true;
        } else {
            tracing::warn!("[performance] mixing failed for {id}");
        }
    }

    let duration_sec = frames
        .last()
        .and_then(|f| f.first().and_then(|v| *v))
        .unwrap_or(0.0);

    let summary = PerfSummary {
        id: id.clone(),
        file_hash: file_hash.clone(),
        score,
        played_at,
        duration_sec,
        has_mixed,
    };
    std::fs::write(
        summary_path(&dir, &id),
        serde_json::to_vec(&summary).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    std::fs::write(
        frames_path(&dir, &id),
        serde_json::to_vec(&frames).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;

    Ok(id)
}

#[tauri::command]
pub(crate) fn list_performances() -> Result<Vec<PerfSummary>, String> {
    let dir = performances_dir();
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Ok(out);
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with("_summary.json") {
            continue;
        }
        let Ok(bytes) = std::fs::read(entry.path()) else {
            continue;
        };
        if let Ok(summary) = serde_json::from_slice::<PerfSummary>(&bytes) {
            out.push(summary);
        }
    }
    out.sort_by(|a, b| b.played_at.cmp(&a.played_at));
    Ok(out)
}

#[tauri::command]
pub(crate) fn read_performance(id: String) -> Result<PerfDetail, String> {
    if id.contains("..") || id.contains('/') || id.contains('\\') {
        return Err("invalid performance id".into());
    }
    let dir = performances_dir();
    let summary_bytes = std::fs::read(summary_path(&dir, &id)).map_err(|e| e.to_string())?;
    let summary: PerfSummary =
        serde_json::from_slice(&summary_bytes).map_err(|e| e.to_string())?;
    let frames: Vec<Vec<Option<f64>>> = serde_json::from_slice(
        &std::fs::read(frames_path(&dir, &id)).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;

    let mixed = dir.join(format!("{id}_mixed.wav"));
    let vocal = dir.join(format!("{id}_vocals.wav"));
    Ok(PerfDetail {
        id: summary.id,
        file_hash: summary.file_hash,
        score: summary.score,
        played_at: summary.played_at,
        duration_sec: summary.duration_sec,
        frames,
        mixed_path: mixed
            .is_file()
            .then(|| mixed.to_string_lossy().into_owned()),
        vocal_path: vocal
            .is_file()
            .then(|| vocal.to_string_lossy().into_owned()),
    })
}
