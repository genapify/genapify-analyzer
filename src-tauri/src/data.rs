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
                    "register" => {
                        if !is_identifier(&name) {
                            (json!({ "ok": false, "error": format!("'{name}' is not a name the engine can use") }), Vec::new())
                        } else {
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
                    }
                    // An unknown request is answered, not fatal: the reply is a header and an
                    // empty payload, and the channel stays open for the calls that follow.
                    _ => (json!({ "ok": false, "error": "unknown request" }), Vec::new()),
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

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn send_frame(sock: &mut TcpStream, bytes: &[u8]) {
        sock.write_all(&(bytes.len() as u32).to_be_bytes()).await.unwrap();
        sock.write_all(bytes).await.unwrap();
        sock.flush().await.unwrap();
    }

    async fn recv_frame(sock: &mut TcpStream) -> Vec<u8> {
        let mut len = [0u8; 4];
        sock.read_exact(&mut len).await.unwrap();
        let mut buf = vec![0u8; u32::from_be_bytes(len) as usize];
        sock.read_exact(&mut buf).await.unwrap();
        buf
    }

    /// The kernel reads a header and then a payload. A request the server does not know must
    /// still answer with both, or the kernel waits for a payload that never comes.
    #[tokio::test]
    async fn an_unknown_request_is_answered_and_the_channel_stays_open() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(serve(Arc::new(Engine::new().unwrap()), listener));

        let mut sock = TcpStream::connect(addr).await.unwrap();
        send_frame(&mut sock, br#"{"op":"nonsense"}"#).await;
        send_frame(&mut sock, b"").await;

        let header: Value = serde_json::from_slice(&recv_frame(&mut sock).await).unwrap();
        assert_eq!(header["ok"], json!(false));
        assert_eq!(header["error"], json!("unknown request"));
        assert!(recv_frame(&mut sock).await.is_empty());

        // The channel is still open, so the query that follows gets its rows.
        send_frame(&mut sock, br#"{"op":"sql","sql":"SELECT 1 AS a"}"#).await;
        send_frame(&mut sock, b"").await;
        let header: Value = serde_json::from_slice(&recv_frame(&mut sock).await).unwrap();
        assert_eq!(header["ok"], json!(true));
        assert!(!recv_frame(&mut sock).await.is_empty());
    }

    /// A name the engine cannot use is refused, but the channel lives on.
    #[tokio::test]
    async fn a_name_the_engine_cannot_use_is_refused_without_closing_the_channel() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(serve(Arc::new(Engine::new().unwrap()), listener));

        let mut sock = TcpStream::connect(addr).await.unwrap();
        send_frame(&mut sock, r#"{"op":"register","name":"données"}"#.as_bytes()).await;
        send_frame(&mut sock, b"").await;

        let header: Value = serde_json::from_slice(&recv_frame(&mut sock).await).unwrap();
        assert_eq!(header["ok"], json!(false));
        assert!(header["error"].as_str().unwrap().contains("données"));
        assert!(recv_frame(&mut sock).await.is_empty());

        send_frame(&mut sock, br#"{"op":"sql","sql":"SELECT 1 AS a"}"#).await;
        send_frame(&mut sock, b"").await;
        let header: Value = serde_json::from_slice(&recv_frame(&mut sock).await).unwrap();
        assert_eq!(header["ok"], json!(true));
    }
}
