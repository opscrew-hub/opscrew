use axum::{routing::get, Router};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::signal::unix::{signal, SignalKind};

async fn health() -> String {
    let rust_log = std::env::var("RUST_LOG").unwrap_or_default();
    format!(
        "{{\"status\":\"ok\",\"pid\":{},\"rust_log\":\"{}\"}}",
        std::process::id(),
        rust_log
    )
}

async fn slow() -> &'static str {
    tokio::time::sleep(Duration::from_millis(1500)).await;
    "drained"
}

async fn shutdown_signal() {
    let mut term = signal(SignalKind::terminate()).expect("SIGTERM handler");
    term.recv().await;
}

#[tokio::main]
async fn main() {
    let port = std::env::var("PORT").unwrap_or_else(|_| "8080".to_string());
    let addr = format!("0.0.0.0:{port}");
    let app = Router::new()
        .route("/health", get(health))
        .route("/slow", get(slow));
    let listener = TcpListener::bind(&addr).await.expect("bind");
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .expect("serve");
}
