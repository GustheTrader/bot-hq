//! Logs, plus OpenTelemetry traces when a destination is configured
//! (the conventions are in docs/TELEMETRY.md, shared with Bot HQ).
//!
//! The same settings as the Bot HQ server, so one `.env` configures both:
//!   LANGFUSE_HOST + LANGFUSE_PUBLIC_KEY + LANGFUSE_SECRET_KEY → Langfuse's OTLP endpoint
//!   OTEL_EXPORTER_OTLP_ENDPOINT / OTEL_EXPORTER_OTLP_TRACES_ENDPOINT → any OTLP/HTTP backend
//!   neither, or TELEMETRY_DISABLED=1 → logs only
//!
//! Only `tracing` spans are exported, and only the ones opened in agent.rs for
//! renderer work (connect, ticket edits, function calls, order placement).
//! Market-data ticks open no span, so the feed's once-a-second loop never
//! floods the trace store; their log lines still go to stderr.

use base64::Engine as _;
use opentelemetry::trace::TracerProvider as _;
use opentelemetry_otlp::{WithExportConfig as _, WithHttpConfig as _};
use opentelemetry_sdk::trace::SdkTracerProvider;
use opentelemetry_sdk::Resource;
use std::collections::HashMap;
use tracing_subscriber::layer::SubscriberExt as _;
use tracing_subscriber::util::SubscriberInitExt as _;
use tracing_subscriber::Layer as _;

/// Flushes and stops the trace exporter when dropped (keep it alive in `main`).
pub struct Telemetry(Option<SdkTracerProvider>);

impl Telemetry {
    pub fn tracing_on(&self) -> bool {
        self.0.is_some()
    }
}

impl Drop for Telemetry {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            let _ = p.shutdown();
        }
    }
}

fn var(name: &str) -> Option<String> {
    if let Some(v) = std::env::var(name).ok().map(|v| v.trim().to_owned()).filter(|v| !v.is_empty()) {
        return Some(v);
    }
    let file = std::env::var(format!("{name}_FILE")).ok()?;
    std::fs::read_to_string(file).ok().map(|v| v.trim().to_owned()).filter(|v| !v.is_empty())
}

/// Where spans go, from the environment: (endpoint URL or None for the OTEL_* defaults, headers).
pub fn destination() -> Option<(Option<String>, HashMap<String, String>)> {
    if std::env::var("TELEMETRY_DISABLED").as_deref() == Ok("1") {
        return None;
    }
    let host = var("LANGFUSE_HOST").or_else(|| var("LANGFUSE_BASE_URL"));
    if let (Some(host), Some(pk), Some(sk)) = (host, var("LANGFUSE_PUBLIC_KEY"), var("LANGFUSE_SECRET_KEY")) {
        let auth = base64::engine::general_purpose::STANDARD.encode(format!("{pk}:{sk}"));
        let headers = HashMap::from([("authorization".to_owned(), format!("Basic {auth}"))]);
        return Some((Some(format!("{}/api/public/otel/v1/traces", host.trim_end_matches('/'))), headers));
    }
    if var("OTEL_EXPORTER_OTLP_ENDPOINT").is_some() || var("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT").is_some() {
        // The exporter reads the endpoint and OTEL_EXPORTER_OTLP_HEADERS itself.
        return Some((None, HashMap::new()));
    }
    None
}

fn provider() -> Option<SdkTracerProvider> {
    let (endpoint, headers) = destination()?;
    let mut b = opentelemetry_otlp::SpanExporter::builder().with_http();
    if let Some(url) = endpoint {
        b = b.with_endpoint(url);
    }
    if !headers.is_empty() {
        b = b.with_headers(headers);
    }
    let exporter = match b.build() {
        Ok(e) => e,
        Err(e) => {
            eprintln!("bothq-a2ui-agent: trace exporter not started: {e}");
            return None;
        }
    };
    let service = var("OTEL_SERVICE_NAME").unwrap_or_else(|| "a2ui-agent".to_owned());
    Some(
        SdkTracerProvider::builder()
            .with_resource(Resource::builder().with_service_name(service).with_attribute(opentelemetry::KeyValue::new("service.namespace", "agents")).build())
            .with_batch_exporter(exporter)
            .build(),
    )
}

/// Installs the global subscriber: stderr logs (`BOTHQ_A2UI_LOG_FORMAT=json` for JSON), plus the
/// OpenTelemetry layer when a destination is configured. `RUST_LOG` filters both (default `info`).
pub fn init() -> Telemetry {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    let ansi = std::io::IsTerminal::is_terminal(&std::io::stderr());
    let fmt = tracing_subscriber::fmt::layer().with_writer(std::io::stderr).with_ansi(ansi);
    let fmt = if std::env::var("BOTHQ_A2UI_LOG_FORMAT").as_deref() == Ok("json") { fmt.json().boxed() } else { fmt.boxed() };
    let provider = provider();
    let otel = provider.as_ref().map(|p| tracing_opentelemetry::layer().with_tracer(p.tracer("bothq-a2ui-agent")));
    tracing_subscriber::registry().with(filter).with(fmt).with(otel).init();
    if provider.is_some() {
        tracing::info!(target: "a2ui::telemetry", "tracing on");
    }
    Telemetry(provider)
}
