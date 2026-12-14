//! `jxl://` URI scheme: decodes JPEG XL files with jxl-rs and serves them as PNG.
//!
//! WebView2 (Windows) and WebKitGTK (Linux) cannot display JPEG XL, so the frontend points `<img>` elements for
//! `.jxl` files at this protocol instead of the asset protocol. macOS' WKWebView decodes JXL natively.

use std::collections::{HashMap, VecDeque};
use std::fs::File;
use std::io::BufReader;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::SystemTime;

use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{ExtendedColorType, ImageEncoder};
use jxl::api::{
    AlphaMode, Event, ExtraChannel, JxlColorType, JxlDataFormat, JxlDecoder, JxlDecoderOptions, JxlOutputBuffer,
    JxlParallelRunner, JxlParallelRunnerFun, JxlPixelFormat,
};
use rayon::prelude::*;
use tauri::http::{header, Request, Response, StatusCode};

/// Upper bound for the encoded PNGs kept in memory. The preview strip requests the neighbouring images, so with the
/// cache they are already decoded when the user swipes to them.
const CACHE_BUDGET_BYTES: usize = 512 * 1024 * 1024;

type DecodeResult = Result<Arc<Vec<u8>>, String>;

struct CacheEntry {
    modified: Option<SystemTime>,
    // concurrent requests for the same file (main image, preview strip, swipe ghost) wait on the first decode
    png: Arc<OnceLock<DecodeResult>>,
}

#[derive(Default)]
struct Cache {
    entries: HashMap<PathBuf, CacheEntry>,
    // least recently used first
    order: VecDeque<PathBuf>,
}

impl Cache {
    fn touch(&mut self, path: &Path) {
        if let Some(position) = self.order.iter().position(|p| p == path) {
            let path = self.order.remove(position).unwrap();
            self.order.push_back(path);
        }
    }

    fn evict(&mut self) {
        let size = |entry: &CacheEntry| match entry.png.get() {
            Some(Ok(png)) => png.len(),
            _ => 0,
        };
        let mut total: usize = self.entries.values().map(size).sum();
        // never evict the most recently used entry, that's the one just requested
        while total > CACHE_BUDGET_BYTES && self.order.len() > 1 {
            let path = self.order.pop_front().unwrap();
            if let Some(entry) = self.entries.remove(&path) {
                total -= size(&entry);
            }
        }
    }
}

fn cache() -> &'static Mutex<Cache> {
    static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

pub fn handle(request: Request<Vec<u8>>, responder: tauri::UriSchemeResponder) {
    // decoding takes a while, don't block the webview's protocol handler thread
    std::thread::spawn(move || {
        let response = match request_path(&request) {
            Some(path) => match get_png(&path) {
                Ok(png) => Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "image/png")
                    .header(header::CACHE_CONTROL, "no-cache")
                    .body(png.as_ref().clone()),
                Err(error) => {
                    eprintln!("could not decode {}: {error}", path.display());
                    Response::builder()
                        .status(StatusCode::INTERNAL_SERVER_ERROR)
                        .header(header::CONTENT_TYPE, "text/plain")
                        .body(error.into_bytes())
                }
            },
            None => Response::builder().status(StatusCode::BAD_REQUEST).body(Vec::new()),
        };
        responder.respond(response.unwrap());
    });
}

/// `convertFileSrc(path, 'jxl')` puts the percent-encoded absolute path into the url path.
fn request_path(request: &Request<Vec<u8>>) -> Option<PathBuf> {
    let encoded = request.uri().path().strip_prefix('/')?;
    let decoded = percent_decode(encoded)?;
    Some(PathBuf::from(decoded))
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn get_png(path: &Path) -> DecodeResult {
    let modified = std::fs::metadata(path).and_then(|m| m.modified()).ok();
    let cell = {
        let mut cache = cache().lock().unwrap();
        let stale = cache.entries.get(path).is_some_and(|entry| entry.modified != modified);
        if stale || !cache.entries.contains_key(path) {
            cache.order.retain(|p| p != path);
            cache.order.push_back(path.to_path_buf());
            cache.entries.insert(
                path.to_path_buf(),
                CacheEntry {
                    modified,
                    png: Arc::new(OnceLock::new()),
                },
            );
        } else {
            cache.touch(path);
        }
        cache.entries[path].png.clone()
    };

    let result = cell.get_or_init(|| decode_to_png(path).map(Arc::new)).clone();

    let mut cache = cache().lock().unwrap();
    if result.is_err() {
        // don't cache failures, the file may still be in the middle of being written
        if cache
            .entries
            .get(path)
            .is_some_and(|entry| Arc::ptr_eq(&entry.png, &cell))
        {
            cache.entries.remove(path);
            cache.order.retain(|p| p != path);
        }
    } else {
        cache.evict();
    }
    result
}

struct RayonRunner;

impl JxlParallelRunner for RayonRunner {
    fn run(&mut self, num: usize, fun: &JxlParallelRunnerFun<'_>) -> jxl::error::Result<()> {
        (0..num).into_par_iter().try_for_each(fun)
    }

    fn num_threads(&self) -> usize {
        rayon::current_num_threads()
    }
}

fn decode_to_png(path: &Path) -> Result<Vec<u8>, String> {
    let file = File::open(path).map_err(|e| e.to_string())?;
    let mut input = BufReader::with_capacity(1 << 20, file);

    let mut options = JxlDecoderOptions::default();
    // PNG stores straight alpha
    options.alpha_mode = AlphaMode::Unpremultiplied;
    let mut decoder = JxlDecoder::new(options);
    let mut runner = RayonRunner;
    let jxl_err = |e: jxl::error::Error| e.to_string();

    if decoder.process(&mut input, None, Some(&mut runner)).map_err(jxl_err)? != Event::BasicInfo {
        return Err("truncated JPEG XL file".into());
    }
    let info = decoder.basic_info().unwrap().clone();
    let (width, height) = info.size;
    let grayscale = decoder.current_pixel_format().unwrap().color_type.is_grayscale();
    let alpha = info.extra_channels.iter().any(|c| c.ec_type == ExtraChannel::Alpha);
    let (color_type, png_color_type) = match (grayscale, alpha) {
        (true, false) => (JxlColorType::Grayscale, ExtendedColorType::L8),
        (true, true) => (JxlColorType::GrayscaleAlpha, ExtendedColorType::La8),
        (false, false) => (JxlColorType::Rgb, ExtendedColorType::Rgb8),
        (false, true) => (JxlColorType::Rgba, ExtendedColorType::Rgba8),
    };
    // 8 bit is plenty for display, also for 16 bit / float sources
    decoder
        .set_pixel_format(JxlPixelFormat {
            color_type,
            color_data_format: Some(JxlDataFormat::U8 { bit_depth: 8 }),
            extra_channel_format: vec![None; info.extra_channels.len()],
        })
        .map_err(jxl_err)?;
    // non-XYB images are output in their embedded color space, so hand the profile to the webview
    let icc_profile = decoder
        .output_color_profile()
        .and_then(|profile| profile.try_as_icc())
        .map(|profile| profile.into_owned());

    let bytes_per_row = width * color_type.samples_per_pixel();
    let mut pixels = vec![0u8; bytes_per_row * height];
    {
        let mut output = JxlOutputBuffer::new(&mut pixels, height, bytes_per_row);
        loop {
            match decoder
                .process(&mut input, Some(std::slice::from_mut(&mut output)), Some(&mut runner))
                .map_err(jxl_err)?
            {
                Event::FrameHeader => {}
                // animations: show the first frame
                Event::FrameComplete { .. } => break,
                _ => return Err("truncated JPEG XL file".into()),
            }
        }
    }

    let mut png = Vec::with_capacity(pixels.len() / 2);
    let mut encoder = PngEncoder::new_with_quality(&mut png, CompressionType::Fast, FilterType::Adaptive);
    if let Some(icc) = icc_profile {
        // an unsupported profile is not worth failing over, the image is just shown as sRGB then
        let _ = encoder.set_icc_profile(icc);
    }
    encoder
        .write_image(&pixels, width as u32, height as u32, png_color_type)
        .map_err(|e| e.to_string())?;
    Ok(png)
}
