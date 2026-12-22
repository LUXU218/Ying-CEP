//! AeLocalizer translation services.

mod automatic;
#[path = "../../src/storage.rs"]
mod files;
mod cache;
mod client;
mod gates;
mod panel;
mod pipeline;
mod prompt;
mod providers;

pub use automatic::{
    AutoTerm, AutoTranslationResult, MenuDefinition, translate_automatic_terms,
    unfit_automatic_menu_terms,
};
pub use cache::{Cache, glossary_version};
pub use client::{
    AiError, ChatClient, ChatResult, HttpRequest, HttpResponse, Message, ReqwestTransport,
    Transport, TransportError, Usage, strip_code_fence,
};
pub use gates::{
    DraftEntry, GateReport, GateStatus, RawEntry, World, check_capacity, check_length,
    gates_from_text, parse_response, run_gates, was_historical_translation,
};
pub use panel::{translate_panel_labels, translate_panel_labels_with_client, validate_panel_label};
pub use pipeline::{
    CancellationToken, InterruptKind, Progress, TranslateInterrupted, TranslateRequest,
    TranslateResult, Translator, estimate_cost,
};
pub use prompt::{
    Glossary, GlossaryTerm, PANEL_SYSTEM_PROMPT, PROMPT_VERSION, TermContext, TermContexts,
    build_messages, build_messages_with_style,
};
pub use providers::{AiConfig, DEFAULT_PROVIDER, ProviderPreset, mask_key, provider_presets};
