//! The data channel: a loopback socket the Python kernel uses to reach the engine.
//!
//! Each frame is a 4-byte big-endian length followed by that many bytes. A request
//! is a JSON header and an optional payload; the reply is a JSON header and a payload.

use std::sync::Arc;

use serde_json::{json, Value};
use tauri::async_runtime::spawn_blocking;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use crate::engine::{from_ipc, is_identifier, to_ipc, Engine};

const MAX_FRAME: usize = 2 << 30;

pub async fn serve(engine: Arc<Engine>, listener: TcpListener) {
    while let Ok((mut sock, _)) = listener.accept().await {
        let engine = engine.clone();
        tauri::async_runtime::spawn(async move {
            while let Ok(head) = read_frame(&mut sock).await {
                let Ok(req) = serde_json::from_slice::<Value>(&head) else { break };
                let op = req.get("op").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let text = req.get("sql").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let name = req.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let Ok(body) = read_frame(&mut sock).await else { break };
                let (header, payload) = match op.as_str() {
                    "sql" => {
                        let e = engine.clone();
                        match spawn_blocking(move || {
                            let (schema, batches) = e.query(&text, &[])?;
                            to_ipc(&schema, &batches)
                        })
                        .await
                        {
                            Ok(Ok(bytes)) => (json!({ "ok": true }), bytes),
                            Ok(Err(msg)) => (json!({ "ok": false, "error": msg }), Vec::new()),
                            Err(err) => (json!({ "ok": false, "error": err.to_string() }), Vec::new()),
                        }
                    }
                    "register" if is_identifier(&name) => {
                        let e = engine.clone();
                        match spawn_blocking(move || {
                            let (schema, batches) = from_ipc(&body)?;
                            e.register_arrow(&name, schema, &batches)
                        })
                        .await
                        {
                            Ok(Ok(())) => (json!({ "ok": true }), Vec::new()),
                            Ok(Err(msg)) => (json!({ "ok": false, "error": msg }), Vec::new()),
                            Err(err) => (json!({ "ok": false, "error": err.to_string() }), Vec::new()),
                        }
                    }
                    _ => {
                        let _ = write_frame(&mut sock, json!({ "ok": false, "error": "unknown request" }).to_string().as_bytes()).await;
                        break;
                    }
                };
                if write_frame(&mut sock, header.to_string().as_bytes()).await.is_err() || write_frame(&mut sock, &payload).await.is_err() {
                    break;
                }
            }
        });
    }
}

async fn read_frame(sock: &mut TcpStream) -> std::io::Result<Vec<u8>> {
    let mut len = [0u8; 4];
    sock.read_exact(&mut len).await?;
    let n = u32::from_be_bytes(len) as usize;
    if n > MAX_FRAME {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "frame too large"));
    }
    let mut buf = vec![0u8; n];
    sock.read_exact(&mut buf).await?;
    Ok(buf)
}

async fn write_frame(sock: &mut TcpStream, bytes: &[u8]) -> std::io::Result<()> {
    sock.write_all(&(bytes.len() as u32).to_be_bytes()).await?;
    sock.write_all(bytes).await?;
    sock.flush().await
}
