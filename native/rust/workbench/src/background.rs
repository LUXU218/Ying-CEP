use std::{
    borrow::Cow,
    cell::{Cell, RefCell},
    path::{Path, PathBuf},
    rc::Rc,
    sync::{
        Arc, Mutex,
        mpsc::{self, Receiver, RecvTimeoutError, Sender},
    },
    thread,
    time::{Duration, Instant},
};

use image::{ImageReader, RgbaImage, imageops};
use serde_json::Value;
use slint::{ComponentHandle, Image, Rgba8Pixel, SharedPixelBuffer, Timer, TimerMode};

use crate::{AppearanceSurface, Theme, Workbench};

#[cfg(windows)]
mod video;
#[cfg(windows)]
mod wic;

const FRAME_INTERVAL: Duration = Duration::from_millis(33);

#[derive(Clone, PartialEq, Eq)]
struct Source {
    path: PathBuf,
    video: bool,
}

#[derive(Clone, PartialEq)]
struct Recipe {
    source: Source,
    blur: f32,
    brightness: f32,
    saturation: f32,
    contrast: f32,
    glass_blur: f32,
}

type Pixels = SharedPixelBuffer<Rgba8Pixel>;

struct Frame {
    background: Pixels,
    glass: Option<Pixels>,
}

struct DisplayUpdate {
    revision: u64,
    frame: Result<Frame, String>,
}

enum Request {
    Set(u64, Option<Recipe>),
    Visible(bool),
}

type Latest = Arc<Mutex<Option<DisplayUpdate>>>;

struct Stream {
    requests: Sender<Request>,
    latest: Latest,
    revision: Rc<Cell<u64>>,
    visible: Rc<Cell<bool>>,
    last_visible: Rc<Cell<Option<bool>>>,
    timer: Rc<Timer>,
    recipe: Option<Recipe>,
}

pub(crate) struct Background {
    stream: RefCell<Option<Stream>>,
    visible: Cell<bool>,
}

impl Default for Background {
    fn default() -> Self {
        Self {
            stream: RefCell::new(None),
            visible: Cell::new(true),
        }
    }
}

impl Background {
    pub(crate) fn apply(&self, ui: &Workbench, state: &Value) {
        let text = |key| state[key].as_str().unwrap_or_default();
        let number = |key, fallback: f64| state[key].as_f64().unwrap_or(fallback) as f32;
        let video = !text("video").is_empty();
        let path = text(if video { "video" } else { "image" });
        let recipe = (!path.is_empty()).then(|| Recipe {
            source: Source {
                path: PathBuf::from(path),
                video,
            },
            blur: number("blur", 24.0).clamp(0.0, 60.0),
            brightness: number("brightness", 94.0).clamp(50.0, 160.0),
            saturation: number("saturation", 92.0).clamp(0.0, 200.0),
            contrast: number("contrast", 100.0).clamp(50.0, 160.0),
            glass_blur: number("glassBlur", 0.0).clamp(0.0, 60.0),
        });
        ui.set_background_fit(text("fit").into());
        ui.set_background_dim(number("dim", 0.22));
        let surface = ui.global::<AppearanceSurface>();
        surface.set_fit(text("fit").into());
        surface.set_dim(number("dim", 0.22));
        if let Some(plate) = state["plate"].as_f64() {
            ui.global::<Theme>().set_plate(plate as f32);
        }

        let mut slot = self.stream.borrow_mut();
        if recipe.is_none() {
            set_frame(ui, None);
            if let Some(stream) = slot.as_mut() {
                stream.timer.stop();
                stream.revision.set(stream.revision.get() + 1);
                stream.recipe = None;
                let _ = stream
                    .requests
                    .send(Request::Set(stream.revision.get(), None));
            }
            return;
        }
        if slot.is_none() {
            match Stream::new() {
                Ok(stream) => *slot = Some(stream),
                Err(error) => {
                    show_error(ui, format!("无法准备本地背景：{error}"));
                    return;
                }
            }
        }
        let stream = slot.as_mut().expect("background worker initialized");
        if stream.recipe == recipe {
            return;
        }
        if stream.recipe.as_ref().map(|item| &item.source)
            != recipe.as_ref().map(|item| &item.source)
        {
            set_frame(ui, None);
        }
        stream.visible.set(self.visible.get());
        stream.revision.set(stream.revision.get() + 1);
        stream.recipe = recipe.clone();
        if stream
            .requests
            .send(Request::Set(stream.revision.get(), recipe))
            .is_err()
        {
            show_error(ui, "本地背景读取已中断".into());
            *slot = None;
            return;
        }
        stream.start_timer(ui, video);
        if video && !self.visible.get() {
            stream.timer.stop();
        }
    }

    pub(crate) fn set_visible(&self, visible: bool) {
        self.visible.set(visible);
        if let Some(stream) = self.stream.borrow().as_ref() {
            stream.visible.set(visible);
            if stream
                .recipe
                .as_ref()
                .is_some_and(|recipe| recipe.source.video)
            {
                if visible {
                    stream.timer.restart();
                } else {
                    stream.timer.stop();
                }
            }
            if !visible {
                stream.last_visible.set(Some(false));
                let _ = stream.requests.send(Request::Visible(false));
            }
        }
    }
}

impl Stream {
    fn new() -> std::io::Result<Self> {
        let (requests, input) = mpsc::channel();
        let latest = Arc::new(Mutex::new(None));
        let output = latest.clone();
        thread::Builder::new()
            .name("aelocalizer-background".into())
            .spawn(move || decode(input, output))?;
        Ok(Self {
            requests,
            latest,
            revision: Rc::new(Cell::new(0)),
            visible: Rc::new(Cell::new(true)),
            last_visible: Rc::new(Cell::new(None)),
            timer: Rc::new(Timer::default()),
            recipe: None,
        })
    }

    fn start_timer(&self, ui: &Workbench, video: bool) {
        let ui = ui.as_weak();
        let revision = self.revision.clone();
        let visible = self.visible.clone();
        let requests = self.requests.clone();
        let latest = self.latest.clone();
        let timer = Rc::downgrade(&self.timer);
        let last_visible = self.last_visible.clone();
        last_visible.set(None);
        // The timer posts at most one visibility change and never runs a decoder.
        self.timer
            .start(TimerMode::Repeated, Duration::from_millis(20), move || {
                let Some(ui) = ui.upgrade() else {
                    return;
                };
                let now_visible = !video || (visible.get() && window_visible(ui.window()));
                if last_visible.replace(Some(now_visible)) != Some(now_visible) {
                    let _ = requests.send(Request::Visible(now_visible));
                }
                if let Some(update) = latest.lock().ok().and_then(|mut slot| slot.take())
                    && update.revision == revision.get()
                {
                    let stop = !video || update.frame.is_err();
                    match update.frame {
                        Ok(frame) => set_frame(&ui, Some(frame)),
                        Err(error) => show_error(&ui, error),
                    }
                    if stop && let Some(timer) = timer.upgrade() {
                        timer.stop();
                    }
                }
            });
    }
}

fn set_frame(ui: &Workbench, frame: Option<Frame>) {
    let visible = frame.is_some();
    let (background, glass) = frame
        .map(|frame| {
            (
                Image::from_rgba8(frame.background),
                frame.glass.map(Image::from_rgba8),
            )
        })
        .unwrap_or_default();
    let surface = ui.global::<AppearanceSurface>();
    surface.set_glass_ready(glass.is_some());
    surface.set_glass_frame(glass.unwrap_or_default());
    ui.set_background_frame(background);
    ui.global::<Theme>().set_wallpaper(visible);
}

fn show_error(ui: &Workbench, message: String) {
    set_frame(ui, None);
    ui.set_notice(message.into());
    ui.set_notice_error(true);
}

fn window_visible(window: &slint::Window) -> bool {
    if !window.is_visible() {
        return false;
    }
    #[cfg(windows)]
    {
        use raw_window_handle::{HasWindowHandle, RawWindowHandle};
        use windows_sys::Win32::UI::WindowsAndMessaging::IsIconic;
        let handle = window.window_handle();
        if let Ok(handle) = handle.window_handle()
            && let RawWindowHandle::Win32(handle) = handle.as_raw()
        {
            return unsafe { IsIconic(handle.hwnd.get() as _) == 0 };
        }
    }
    true
}

struct Active {
    revision: u64,
    recipe: Recipe,
    current: Option<RgbaImage>,
    due: Instant,
    dirty: bool,
    failed: bool,
    #[cfg(windows)]
    decoder: Option<video::Decoder>,
    last_timestamp: Option<i64>,
}

impl Active {
    fn new(revision: u64, recipe: Recipe) -> Self {
        Self {
            revision,
            recipe,
            current: None,
            due: Instant::now(),
            dirty: true,
            failed: false,
            #[cfg(windows)]
            decoder: None,
            last_timestamp: None,
        }
    }

    fn render(&mut self) -> Result<Option<Frame>, String> {
        if (!self.dirty || self.current.is_none()) && !self.read_frame()? {
            return Ok(None);
        }
        self.dirty = false;
        Ok(self.current.as_ref().map(|frame| {
            let processed = adjust(frame, &self.recipe);
            let glass = (self.recipe.glass_blur > 0.0).then(|| {
                let size = processed.width().max(processed.height());
                let image = if size <= 480 {
                    Cow::Borrowed(processed.as_ref())
                } else {
                    let scale = 480.0 / size as f32;
                    let width = (processed.width() as f32 * scale).round().max(1.0) as u32;
                    let height = (processed.height() as f32 * scale).round().max(1.0) as u32;
                    Cow::Owned(imageops::thumbnail(processed.as_ref(), width, height))
                };
                let sigma = self.recipe.glass_blur * image.width() as f32 / 1920.0 * 0.5;
                pixels(&imageops::fast_blur(image.as_ref(), sigma))
            });
            Frame {
                background: pixels(&processed),
                glass,
            }
        }))
    }

    fn read_frame(&mut self) -> Result<bool, String> {
        if !self.recipe.source.video {
            self.current = Some(still_image(&self.recipe.source.path)?);
            return Ok(true);
        }
        #[cfg(not(windows))]
        return Err("当前系统无法播放本地视频背景".into());
        #[cfg(windows)]
        {
            if self.decoder.is_none() {
                self.decoder = Some(video::Decoder::open(&self.recipe.source.path)?);
            }
            let decoder = self.decoder.as_mut().expect("video decoder initialized");
            let mut delay = FRAME_INTERVAL;
            let changed = match decoder.next()? {
                video::Sample::Video { image, timestamp } => {
                    self.current = Some(image);
                    if let Some(last) = self.last_timestamp.replace(timestamp) {
                        let micros = (timestamp.saturating_sub(last) / 10).clamp(12_000, 1_000_000);
                        delay = Duration::from_micros(micros as u64);
                    }
                    true
                }
                video::Sample::End => {
                    if self.current.is_none() {
                        return Err("视频没有可显示的画面".into());
                    }
                    decoder.rewind()?;
                    self.last_timestamp = None;
                    false
                }
                video::Sample::Pending => false,
            };
            let now = Instant::now();
            self.due = if self.due + delay > now {
                self.due + delay
            } else {
                now + delay
            };
            Ok(changed)
        }
    }
}

fn pixels(image: &RgbaImage) -> Pixels {
    SharedPixelBuffer::clone_from_slice(image.as_raw(), image.width(), image.height())
}

fn still_image(path: &Path) -> Result<RgbaImage, String> {
    let mut reader = ImageReader::open(path)
        .and_then(ImageReader::with_guessed_format)
        .map_err(|error| format!("无法读取本地图片：{error}"))?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(256 * 1024 * 1024);
    reader.limits(limits);
    match reader.decode() {
        Ok(image) => Ok(image.thumbnail(1920, 1080).into_rgba8()),
        #[cfg(windows)]
        Err(image::ImageError::Unsupported(_)) => {
            wic::image(path).map_err(|error| format!("系统没有可用的图片解码器（{error}）"))
        }
        Err(error) => Err(format!("无法显示本地图片：{error}")),
    }
}

fn decode(input: Receiver<Request>, latest: Latest) {
    let mut active: Option<Active> = None;
    let mut visible = false;
    loop {
        let waiting = active.as_ref().filter(|job| {
            !job.failed
                && (!job.recipe.source.video || visible)
                && (job.dirty || job.recipe.source.video)
        });
        let message = match waiting {
            Some(job) => input.recv_timeout(job.due.saturating_duration_since(Instant::now())),
            None => input.recv().map_err(|_| RecvTimeoutError::Disconnected),
        };
        match message {
            Ok(Request::Set(revision, Some(recipe))) => {
                if let Some(job) = active
                    .as_mut()
                    .filter(|job| job.recipe.source == recipe.source && !job.failed)
                {
                    job.recipe = recipe;
                    job.revision = revision;
                    job.dirty = true;
                    job.due = Instant::now();
                } else {
                    active = Some(Active::new(revision, recipe));
                }
            }
            Ok(Request::Set(_, None)) => active = None,
            Ok(Request::Visible(next)) => {
                if next
                    && !visible
                    && let Some(job) = active.as_mut()
                {
                    job.due = Instant::now();
                    job.last_timestamp = None;
                }
                visible = next;
            }
            Err(RecvTimeoutError::Timeout) => {
                let Some(job) = active.as_mut() else {
                    continue;
                };
                let frame = match job.render() {
                    Ok(Some(frame)) => Ok(frame),
                    Ok(None) => continue,
                    Err(error) => {
                        job.failed = true;
                        Err(error)
                    }
                };
                if let Ok(mut slot) = latest.lock() {
                    *slot = Some(DisplayUpdate {
                        revision: job.revision,
                        frame,
                    });
                }
            }
            Err(RecvTimeoutError::Disconnected) => return,
        }
    }
}

fn adjust<'a>(image: &'a RgbaImage, recipe: &Recipe) -> Cow<'a, RgbaImage> {
    let mut frame = if recipe.blur > 0.0 {
        let scaled_sigma = recipe.blur * (image.width() as f32 / 1920.0).min(1.0) * 0.5;
        Cow::Owned(imageops::fast_blur(image, scaled_sigma))
    } else {
        Cow::Borrowed(image)
    };
    if recipe.brightness == 100.0 && recipe.saturation == 100.0 && recipe.contrast == 100.0 {
        return frame;
    }
    let saturation = recipe.saturation / 100.0;
    let contrast = recipe.contrast / 100.0;
    let brightness = (recipe.brightness - 100.0) * 2.55;
    for pixel in frame.to_mut().pixels_mut() {
        let [r, g, b, _] = pixel.0;
        let gray = 0.2126 * f32::from(r) + 0.7152 * f32::from(g) + 0.0722 * f32::from(b);
        for channel in &mut pixel.0[..3] {
            let saturated = gray + (f32::from(*channel) - gray) * saturation;
            *channel =
                ((saturated - 127.5) * contrast + 127.5 + brightness).clamp(0.0, 255.0) as u8;
        }
    }
    frame
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn neutral_adjustment_borrows_the_frame_and_color_edits_preserve_the_source() {
        let image = RgbaImage::from_pixel(2, 3, image::Rgba([30, 60, 90, 127]));
        let mut recipe = Recipe {
            source: Source { path: PathBuf::new(), video: false },
            brightness: 100.0,
            saturation: 100.0,
            contrast: 100.0,
            blur: 0.0,
            glass_blur: 20.0,
        };
        assert!(matches!(adjust(&image, &recipe), Cow::Borrowed(_)));
        recipe.brightness = 120.0;
        let result = adjust(&image, &recipe);
        assert_eq!(image[(0, 1)].0, [30, 60, 90, 127]);
        assert_eq!(result[(0, 1)].0, [81, 111, 141, 127]);
    }

    #[test]
    fn video_worker_delivers_current_frame_only_when_visible() {
        let Some(path) = std::env::var_os("AELOC_BACKGROUND_TEST_VIDEO") else {
            return;
        };
        let (send, receiver) = mpsc::channel();
        let latest = Latest::default();
        let output = latest.clone();
        let worker = thread::spawn(move || decode(receiver, output));
        let recipe = Recipe {
            source: Source {
                path: path.into(),
                video: true,
            },
            blur: 0.0,
            brightness: 100.0,
            saturation: 100.0,
            contrast: 100.0,
            glass_blur: 20.0,
        };
        send.send(Request::Set(1, Some(recipe.clone()))).unwrap();
        thread::sleep(Duration::from_millis(60));
        assert!(latest.lock().unwrap().is_none());
        send.send(Request::Visible(true)).unwrap();
        let limit = Instant::now() + Duration::from_secs(3);
        let first = loop {
            if let Some(update) = latest.lock().unwrap().take() {
                break update;
            }
            assert!(Instant::now() < limit);
            thread::sleep(Duration::from_millis(10));
        };
        let Frame { background, glass } = first.frame.unwrap();
        let glass = glass.expect("glass blur should render");
        assert!(background.width() > 0 && glass.width() > 0);
        assert!(
            (i64::from(background.width()) * i64::from(glass.height())
                - i64::from(glass.width()) * i64::from(background.height()))
            .abs()
                < i64::from(background.width())
        );
        assert_eq!(first.revision, 1);

        send.send(Request::Visible(false)).unwrap();
        send.send(Request::Set(2, Some(recipe))).unwrap();
        thread::sleep(Duration::from_millis(100));
        if let Some(update) = latest.lock().unwrap().take() {
            assert_eq!(update.revision, 1);
        }
        drop(send);
        worker.join().unwrap();
    }
}
