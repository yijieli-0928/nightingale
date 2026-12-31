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
    if RECORDING.load(Ordering::Relaxed) {
        return Ok(());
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
    mixed_path: &std::path::Path,
) -> Result<(), String> {
    let rate = read_wav_sample_rate(vocal_path);
    let mut vocal = decode_wav_mono(vocal_path)?;
    normalize_peak(&mut vocal);
    let (inst, inst_rate) = decode_mp3_mono(instrumental_path)?;
    let inst = resample_linear(&inst, inst_rate, rate);
    let n = vocal.len().max(inst.len());
    let mut out = vec![0.0f32; n];
    for i in 0..n {
        let v = vocal.get(i).copied().unwrap_or(0.0) * VOCAL_GAIN;
        let m = inst.get(i).copied().unwrap_or(0.0) * INST_GAIN;
        out[i] = (v + m).clamp(-1.0, 1.0);
    }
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
    if inst.is_file() {
        let mixed_dst = dir.join(format!("{id}_mixed.wav"));
        if mix_with_instrumental(&vocal_dst, &inst, &mixed_dst).is_ok() {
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
