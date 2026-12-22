use std::path::{Path, PathBuf};

use aelocalizer_platform::settings;
use serde_json::{Map, Value, json};

use crate::{
    Error,
    wallpaper_media::{MediaKind, local_media},
};

const VIEW_KEYS: [(&str, &str, f64, f64, f64); 6] = [
    ("blur", "bg_blur", 24.0, 0.0, 60.0),
    ("brightness", "bg_brightness", 94.0, 50.0, 160.0),
    ("saturation", "bg_saturation", 92.0, 0.0, 200.0),
    ("contrast", "bg_contrast", 100.0, 50.0, 160.0),
    ("dim", "bg_dim", 0.22, 0.05, 0.95),
    ("glassBlur", "glass_blur", 0.0, 0.0, 60.0),
];

struct Preset {
    name: &'static str,
    picture: [f64; 5],
    plate: f64,
}

const PRESETS: [Preset; 4] = [
    Preset { name: "clear", picture: [0.0, 100.0, 100.0, 100.0, 0.12], plate: 0.80 },
    Preset { name: "soft", picture: [12.0, 94.0, 92.0, 100.0, 0.20], plate: 0.85 },
    Preset { name: "frosted", picture: [34.0, 88.0, 88.0, 98.0, 0.26], plate: 0.88 },
    Preset { name: "reading", picture: [24.0, 80.0, 72.0, 96.0, 0.46], plate: 0.95 },
];

pub(crate) struct WallpaperUi {
    root: PathBuf,
}

impl WallpaperUi {
    pub fn new(root: &Path) -> Self {
        Self { root: root.into() }
    }

    pub fn state(&self) -> Value {
        let values = settings::load(&self.root);
        let text = |key| values.get(key).and_then(Value::as_str).unwrap_or_default();
        let file = |key| {
            let path = text(key);
            if Path::new(path).is_file() { path } else { "" }
        };
        let image = file("bg_image");
        let video = file("bg_video");
        let kind = if !video.is_empty() {
            "video"
        } else if !image.is_empty() {
            "image"
        } else {
            "none"
        };
        let mut state = json!({
            "image": image,
            "video": video,
            "kind": kind,
            "fit": fit(text("bg_fit")),
        });
        for (name, key, default, min, max) in VIEW_KEYS {
            state[name] = json!(number(values.get(key), default, min, max));
        }
        state["preset"] = json!(
            PRESETS.iter().find(|preset| {
                VIEW_KEYS.iter().zip(preset.picture)
                    .all(|((name, ..), val)| state[*name] == json!(val))
            }).map(|preset| preset.name).unwrap_or_default()
        );
        state
    }

    pub fn set_local(&self, path: &Path) -> Result<Value, Error> {
        let (path, kind) = local_media(path)?;
        match kind {
            MediaKind::Image => self.save_media(&path, Path::new(""))?,
            MediaKind::Video => self.save_media(Path::new(""), &path)?,
        }
        Ok(self.state())
    }

    pub fn clear(&self) -> Result<Value, Error> {
        self.save_media(Path::new(""), Path::new(""))?;
        Ok(self.state())
    }

    pub fn adjust(&self, name: &str, value: &Value) -> Result<Value, Error> {
        let (key, setting) = adjustment(name, value)?;
        self.save(Map::from_iter([(key.into(), setting)]))?;
        Ok(self.state())
    }

    pub fn preset(&self, name: &str) -> Result<Value, Error> {
        let preset = PRESETS.iter().find(|preset| preset.name == name)
            .ok_or(Error::Input("未知的壁纸预设"))?;
        self.save(
            VIEW_KEYS.iter().zip(preset.picture)
                .map(|((_, key, ..), value)| ((*key).to_owned(), json!(value)))
                .chain([("plate".into(), json!(preset.plate))]).collect(),
        )?;
        let mut state = self.state();
        state["plate"] = json!(preset.plate);
        Ok(state)
    }

    fn save_media(&self, image: &Path, video: &Path) -> Result<(), Error> {
        self.save(Map::from_iter([("bg_image".into(), json!(image)), ("bg_video".into(), json!(video))]))
    }

    fn save(&self, values: Map<String, Value>) -> Result<(), Error> {
        settings::merge(&self.root, &values).then_some(()).ok_or(Error::Input("保存壁纸设置失败"))
    }
}

fn number(value: Option<&Value>, default: f64, min: f64, max: f64) -> f64 {
    value.and_then(Value::as_f64).unwrap_or(default).clamp(min, max)
}

fn fit(value: &str) -> &'static str {
    if value == "contain" {
        "contain"
    } else {
        "cover"
    }
}

fn adjustment(name: &str, value: &Value) -> Result<(&'static str, Value), Error> {
    if name == "fit" {
        return match value.as_str() {
            Some("contain" | "cover") => Ok(("bg_fit", value.clone())),
            _ => Err(Error::Input("未知的壁纸填充方式")),
        };
    }
    let (_, key, _, min, max) = VIEW_KEYS.iter().copied().find(|(name_key, ..)| *name_key == name)
        .ok_or(Error::Input("未知的壁纸参数"))?;
    let value = value.as_f64().ok_or(Error::Input("壁纸参数必须是数字"))?;
    Ok((key, json!(value.clamp(min, max))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn local_file_selection_replaces_only_the_active_media() {
        let folder = tempfile::tempdir().unwrap();
        let wallpaper = WallpaperUi::new(folder.path());
        let video = folder.path().join("video.mp4");
        let image = folder.path().join("photo.png");
        let invalid = folder.path().join("invalid.png");
        let header = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\0\x01\0\0\0\x01\x08\x02\0\0\0\0\0\0\0";
        fs::write(&video, []).unwrap();
        fs::write(&image, header).unwrap();
        fs::write(&invalid, b"bad image").unwrap();

        assert_eq!(
            wallpaper.adjust("fit", &json!("contain")).unwrap()["kind"],
            "none"
        );
        assert_eq!(wallpaper.set_local(&video).unwrap()["kind"], "video");
        assert!(wallpaper.set_local(&invalid).is_err());
        assert_eq!(wallpaper.state()["kind"], "video");
        let state = wallpaper.set_local(&image).unwrap();
        assert_eq!(state["kind"], "image");
        assert_eq!(state["video"], "");
        assert_eq!(state["fit"], "contain");
        let state = wallpaper.clear().unwrap();
        assert_eq!(state["kind"], "none");
        assert_eq!(state["fit"], "contain");
    }
}
