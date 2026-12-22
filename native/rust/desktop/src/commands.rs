use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{Workbench, panel_ui::PanelCommand};

#[derive(Deserialize, PartialEq, Eq)]
pub struct CepProject {
    pub session: String,
    pub revision: u64,
}

#[derive(Default, Deserialize)]
pub struct NameQuery {
    #[serde(default, rename = "query", alias = "q")]
    pub text: String,
    pub suite: Option<String>,
}

impl From<String> for NameQuery {
    fn from(text: String) -> Self { Self { text, suite: None } }
}

impl From<&str> for NameQuery {
    fn from(text: &str) -> Self { text.to_owned().into() }
}

#[derive(Deserialize)]
#[serde(tag = "command", rename_all = "kebab-case")]
pub enum Command {
    State,
    PluginGroups,
    StartPluginScan { version: String },
    PollPluginScan,
    SetPluginVersion { version: String },
    PluginSelection { #[serde(flatten)] action: PluginSelection },
    SetVersion { version: String },
    Scan { version: String },
    TogglePlugin { id: String },
    SelectThirdParty,
    ClearSelection,
    SetPluginChannels { id: String, effect: bool, language: bool },
    SetChannels { effect: bool, language: bool },
    Dictionary { #[serde(default)] query: String },
    CepDictionary { query: String },
    SaveWord { key: String, zh: String },
    SaveScopedWord { key: String, zh: String },
    ImportEffectNames { path: PathBuf },
    Names {
        #[serde(flatten)]
        query: NameQuery,
        #[serde(default, rename = "onlyZh")]
        only_zh: bool,
        #[serde(default)]
        vendor: String,
    },
    SaveName { key: String, zh: String },
    BatchClearNames { names: Vec<String> },
    PreviewBatchNames { left: String, right: String },
    WriteBatchNames { left: String, right: String },
    PreviewPack { path: PathBuf },
    ImportPack { path: PathBuf },
    ExportPack { path: PathBuf },
    ExportDictionaryBackup { path: PathBuf },
    ImportDictionaryBackup { path: PathBuf },
    ImportTranslationProfile { path: PathBuf },
    Panel { #[serde(flatten)] action: PanelCommand },
    ClearDictionary,
    StopAndClearDictionary,
    UndoClearDictionary,
    TranslationSettings,
    ConfigureCepBundled { base_url: String, model: String, key: String },
    TestTranslationConnection,
    TranslationConnectionState,
    SaveTranslationSettings {
        #[serde(deserialize_with = "deserialize_ai_config")]
        config: aelocalizer_translation::AiConfig,
        key: Option<String>,
    },
    Translate { #[serde(default)] names: Vec<String> },
    PollTranslation,
    CancelTranslation,
    DiscardDraft,
    RestoreTranslationKey,
    EditDraft { key: String, zh: String },
    AcceptDraft,
    SettingsUi,
    SetUiTheme { theme: String },
    SetAccent { accent: String },
    SetDensity { density: String },
    SetFontScale { scale: String },
    SetUiFont { name: String },
    SetTextColor { color: String },
    SetReduceMotion { enabled: bool },
    SetPlate { #[serde(deserialize_with = "deserialize_plate")] plate: f64 },
    ResetAppearance,
    WallpaperState,
    WallpaperLocal { path: PathBuf },
    WallpaperClear,
    WallpaperAdjust { name: String, value: Value },
    WallpaperPreset { name: String },
    SetAutoScan { enabled: bool },
    SetStartup { enabled: bool },
    DataUsage,
    OpenDataDir,
    ClearAiCache,
    Diagnostic,
    OpenEngineLog,
    SetUpdateRepository { repository: String },
    UpdateCheck,
    UpdateDownload,
    UpdateInstall,
    OpenUpdateFolder,
    HostState,
    WorkbenchPoll { #[serde(default)] history: bool },
    EngineState,
    CepHost { project: Option<CepProject> },
    CepObserve { project: CepProject },
    CepToggle { enabled: bool, project: CepProject },
    EngineTick,
    RememberBackground,
    SetChannelAuto { kind: String, on: bool },
    EngineStart,
    EngineStartAsync,
    EngineRestoreBackground,
    EngineRestoreBackgroundAsync,
    EngineStop,
    EngineStopAsync,
    EngineLaunch,
    EngineFixerInstall,
    EngineFixerRemove,
    EngineRetrust,
    EngineEnableSelection,
    EnginePluginEnabled { vendor: String, enabled: bool },
    EngineRescueTarget,
    EngineStopAll { #[serde(rename = "targetToken")] target_token: String },
    EngineDismissDialogs,
    Preflight,
    CompatIssues,
    CaptureMissing,
    CaptureCatalog,
    CaptureCatalogPoll,
    CorpusFullDiff,
    CommitCapturedWords { #[serde(default)] pairs: Vec<CapturedPair> },
    EffectOptions { #[serde(default, rename = "includeVerified")] include_verified: bool },
    SaveEffectOption { effect: String, parameter: String, en: String, zh: String },
    CaptureHistory,
    CapturePoll { #[serde(default)] history: bool },
    SetAutoTranslation { enabled: bool, history: Option<bool> },
    TranslateComposition { history: Option<bool> },
    PickerOpen,
    PickerCatalog { effects: Vec<crate::effect_picker::CatalogEntry> },
    PickerDismiss,
    PickerAdd { id: String },
    PickerRemove { index: usize },
    PickerView {
        query: String,
        selected: bool,
        favorites_only: bool,
        layer: bool,
        favorites: Vec<String>,
        recent: Vec<String>,
    },
    LockAutoTranslation {
        #[serde(rename = "batchId")]
        batch_id: String,
        kind: String,
        effect: String,
        parameter: String,
        en: String,
        zh: String,
    },
    UndoAutoTranslation { #[serde(rename = "batchId")] batch_id: String },
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case")]
pub enum PluginSelection {
    Toggle { id: String },
    SelectThirdParty,
    Clear,
}

#[derive(Deserialize)]
pub struct CapturedPair {
    #[serde(default)]
    pub(crate) en: String,
    #[serde(default)]
    pub(crate) zh: String,
}

/// Reads the config through `Value` so `arbitrary_precision` floats survive
/// the buffering that serde applies to internally tagged enums.
fn deserialize_ai_config<'de, D>(deserializer: D) -> Result<aelocalizer_translation::AiConfig, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Value::deserialize(deserializer)?;
    serde_json::from_value(value).map_err(serde::de::Error::custom)
}

fn deserialize_plate<'de, D>(deserializer: D) -> Result<f64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Value::deserialize(deserializer)?.as_f64()
        .ok_or_else(|| serde::de::Error::custom("界面底板透明度应为数值"))
}

impl Command {
    pub(super) fn updates_dictionary(&self) -> bool {
        use Command::*;
        matches!(self,
            SaveWord { .. } | SaveScopedWord { .. } | ImportEffectNames { .. } | SaveName { .. }
            | BatchClearNames { .. } | WriteBatchNames { .. } | ImportPack { .. }
            | ImportDictionaryBackup { .. } | ClearDictionary | UndoClearDictionary | AcceptDraft
            | CommitCapturedWords { .. } | SaveEffectOption { .. } | LockAutoTranslation { .. }
            | UndoAutoTranslation { .. }
        )
    }
}

#[derive(Serialize)]
struct Reply {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// Serialize directly into the service's reusable line buffer. A null result
/// is still a successful response with a data field.
pub fn execute_into(app: &mut Workbench, line: &str, output: &mut Vec<u8>) -> bool {
    let result = serde_json::from_str(line).map_err(|error| format!("无法解析命令：{error}"))
        .and_then(|command| app.handle(command).map_err(|error| error.to_string()));
    let reply = match result {
        Ok(data) => Reply { ok: true, data: Some(data), error: None },
        Err(error) => Reply { ok: false, data: None, error: Some(error) },
    };
    output.clear();
    serde_json::to_writer(output, &reply).expect("JSON values serialize into a byte vector");
    reply.ok
}

pub fn execute(app: &mut Workbench, line: &str) -> String {
    let mut bytes = Vec::new();
    execute_into(app, line, &mut bytes);
    String::from_utf8(bytes).expect("serde_json writes UTF-8")
}

#[cfg(test)]
mod tests {
    use super::*;
    use aelocalizer_platform::hosts::AeHost;

    #[test]
    fn cep_rejects_desktop_actions_before_any_settings_write() {
        let root = tempfile::tempdir().unwrap();
        let mut app = Workbench::with_installs(root.path().into(), Vec::new(), false);
        app.cep_host = Some(AeHost {
            pid: 21, creation_time: 22, image: "AfterFX.exe".into(),
            version: Some("22.6.0.64".into()), editor_visible: true, foreground: false,
        });
        let mut output = Vec::new();
        assert!(execute_into(&mut app, r#"{"command":"cep-host"}"#, &mut output));
        let reply: Value = serde_json::from_slice(&output).unwrap();
        assert_eq!(reply["data"]["pid"], 21);
        for command in [
            r#"{"command":"set-ui-theme","theme":"dark"}"#,
            r#"{"command":"engine-stop"}"#,
            r#"{"command":"engine-stop-all","targetToken":"unknown"}"#,
            r#"{"command":"update-install"}"#,
        ] {
            assert!(!execute_into(&mut app, command, &mut output));
            let reply: Value = serde_json::from_slice(&output).unwrap();
            assert_eq!(reply, serde_json::json!({"ok":false,"error":"CEP 本机服务不支持此命令"}));
        }
        assert!(!root.path().join("settings.json").exists());
    }
}
