//! 设置与 DPAPI 密钥共用设置文件锁，避免另一个 AE 实例读到提交中的配对。

use std::{fs, io, path::Path};

use aelocalizer_platform::{secrets::{self, KeyStore}, settings};
use aelocalizer_translation::AiConfig;
use serde_json::{Map, Value, json};

use crate::Error;

#[path = "../../src/storage.rs"]
mod storage;
use storage::{atomic_write, lock_file, read_json, read_optional};

const KEY_SERVICE: &str = "ai_key_service";
const BACKUP_SERVICE: &str = "ai_key_backup_service";

fn service(config: &AiConfig) -> Value {
    json!({ "ai_provider": config.provider, "ai_base_url": config.resolved().base_url })
}

fn matches_service(binding: Option<&Value>, config: &AiConfig) -> bool {
    match binding {
        Some(Value::Object(values)) if values.get("ai_provider").is_some_and(Value::is_string)
            && values.get("ai_base_url").is_some_and(Value::is_string) => {
            AiConfig::from_workbench_settings(values, String::new()).same_endpoint(config)
        }
        // 旧版密钥没有独立的归属字段，首次保存时按当时的服务设置登记。
        None => true,
        _ => false,
    }
}

fn read_pair(root: &Path, values: &Map<String, Value>) -> AiConfig {
    let mut config = AiConfig::from_workbench_settings(values, String::new());
    if matches_service(values.get(KEY_SERVICE), &config) {
        config.api_key = KeyStore::new(root).load_key();
    } else {
        eprintln!("翻译密钥与当前服务地址不匹配，已停用密钥");
    }
    config
}

pub(super) fn read_import(root: &Path) -> Result<AiConfig, Error> {
    let path = root.join(settings::FILE_NAME);
    let values = read_json(&path)?.ok_or(Error::Input("该目录没有 AeLocalizer 翻译设置"))?;
    let config = read_pair(root, &values);
    // 迁入只读旧目录时不创建锁文件。读取密钥期间设置若被替换，拒绝拼接两次保存的结果。
    if !config.api_key.is_empty() && read_json(&path)? != Some(values) {
        return Err(Error::Input("旧目录的翻译设置已变化，请重新迁入"));
    }
    Ok(config)
}

pub(super) fn load(root: &Path, saved: &Map<String, Value>) -> AiConfig {
    let config = AiConfig::from_workbench_settings(saved, String::new());
    let load_pair = || -> io::Result<AiConfig> {
        if !root.join(secrets::FILE_NAME).try_exists()? {
            return Ok(config.clone());
        }
        let _lock = lock_file(root, "settings.json.lock")?;
        let values = read_json(&root.join(settings::FILE_NAME))?
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "缺少密钥对应的翻译设置"))?;
        Ok(read_pair(root, &values))
    };
    load_pair().unwrap_or_else(|error| {
        eprintln!("读取翻译设置失败，已停用密钥：{error}");
        config
    })
}

fn backup_matches(values: &Map<String, Value>, config: &AiConfig) -> bool {
    AiConfig::from_workbench_settings(values, String::new()).same_endpoint(config)
        && matches_service(values.get(BACKUP_SERVICE), config)
        && matches_service(values.get(KEY_SERVICE), config)
}

pub(super) fn can_restore(root: &Path, config: &AiConfig) -> bool {
    if !KeyStore::new(root).has_previous() { return false; }
    backup_matches(&settings::load(root), config)
}

pub(super) fn restore(root: &Path, config: &AiConfig) -> Result<String, Error> {
    let _lock = lock_file(root, "settings.json.lock")?;
    let values = read_json(&root.join(settings::FILE_NAME))?
        .ok_or(Error::Input("找不到原密钥对应的服务设置"))?;
    if !backup_matches(&values, config) {
        return Err(Error::Input("翻译服务地址已变化，请切回原服务后再恢复密钥"));
    }
    let key = KeyStore::new(root).restore_previous();
    if key.is_empty() { return Err(Error::Input("没有可恢复的旧密钥或恢复失败")); }
    Ok(key)
}

fn restore_file(path: &Path, original: Option<&[u8]>) -> io::Result<()> {
    if read_optional(path)?.as_deref() == original { return Ok(()); }
    match original {
        Some(bytes) => atomic_write(path, bytes),
        None => fs::remove_file(path),
    }
}

/// 返回是否因服务变化停止复用密钥。只有整组写入成功后调用方才替换内存配置。
pub(super) fn save(
    root: &Path, current: &AiConfig, next: &mut AiConfig, key: Option<&str>, cep_mode: bool,
) -> Result<bool, Error> {
    let _lock = lock_file(root, "settings.json.lock")?;
    let path = root.join(settings::FILE_NAME);
    let active = root.join(secrets::FILE_NAME);
    let backup = root.join(format!("{}{}", secrets::FILE_NAME, secrets::BACKUP_SUFFIX));
    let old_settings = read_optional(&path)?;
    let mut values: Map<String, Value> = match &old_settings {
        Some(bytes) => serde_json::from_slice(bytes)?,
        None => Map::new(),
    };
    let disk = AiConfig::from_workbench_settings(&values, String::new());
    let changed = !current.same_endpoint(next) || !disk.same_endpoint(next)
        || !matches_service(values.get(KEY_SERVICE), next);
    let store = KeyStore::new(root);
    let key = key.map(str::trim);
    let clear = key == Some("");
    let replace = key.filter(|key| !key.is_empty());
    let old_key = read_optional(&active)?;
    let old_backup = read_optional(&backup)?;
    let detach = changed && !clear && old_key.is_some();

    let rotate = !changed && old_key.is_some() && replace.is_some_and(|key| {
        let previous = store.load_key();
        !previous.is_empty() && key != previous
    });
    if clear {
        values.remove(BACKUP_SERVICE);
    } else if detach || rotate {
        let original = values.get(KEY_SERVICE).cloned().unwrap_or_else(|| service(&disk));
        values.insert(BACKUP_SERVICE.into(), original);
    } else if old_backup.is_some() && !values.contains_key(BACKUP_SERVICE) {
        values.insert(BACKUP_SERVICE.into(), service(&disk));
    }
    if clear || (replace.is_none() && old_key.is_none() && old_backup.is_none()) {
        values.remove(KEY_SERVICE);
    } else {
        values.insert(KEY_SERVICE.into(), service(next));
    }
    values.extend(next.workbench_settings_for_merge());
    // 随包模型开关和手动服务设置一起提交，密钥写入失败时一起回滚。
    if cep_mode {
        values.insert("cep_bundled_translation".into(), json!(false));
    }
    let encoded = serde_json::to_vec_pretty(&values)?;
    let commit = || -> Result<(), Error> {
        if clear {
            if !store.clear_key() { return Err(Error::Input("无法清除已保存的翻译密钥")); }
        } else if detach {
            // 切换地址前先撤下旧密文。即使写完新设置后进程退出，新地址也读不到旧密钥。
            let _key_lock = lock_file(root, "ai_key.dat.lock")?;
            if old_key.as_deref().is_some_and(|bytes| bytes.starts_with(secrets::MAGIC)) {
                fs::rename(&active, &backup)?;
            } else {
                return Err(Error::Input("原密钥文件格式无效，无法安全备份，请先清除密钥"));
            }
        }
        atomic_write(&path, &encoded)?;
        if let Some(key) = replace {
            store.save_key(key, true).map_err(|error| Error::Settings(error.to_string()))?;
        }
        Ok(())
    };
    if let Err(error) = commit() {
        let mut message = format!("保存翻译设置失败：{error}");
        // 地址恢复失败时保留停用状态，禁止把旧密钥装回新地址。
        let restored = restore_file(&path, old_settings.as_deref());
        if let Err(error) = &restored {
            message.push_str(&format!("。回滚设置失败：{error}"));
        }
        if restored.is_ok() || !changed {
            if let Err(error) = restore_file(&active, old_key.as_deref()) {
                message.push_str(&format!("。回滚密钥失败：{error}"));
            } else if let Err(error) = restore_file(&backup, old_backup.as_deref()) {
                message.push_str(&format!("。回滚密钥备份失败：{error}"));
            }
        }
        return Err(Error::Settings(message));
    }
    next.api_key = match key {
        Some(key) => key.to_owned(),
        None if changed => String::new(),
        None => store.load_key(),
    };
    Ok(changed && key.is_none() && (old_key.is_some() || !current.api_key.is_empty()))
}
