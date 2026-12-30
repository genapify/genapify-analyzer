//! The Python sidecar: one process that runs Python cells and answers analysis requests.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::oneshot;

use crate::notebook::Output;
use crate::sql::Analysis;

#[derive(Clone, Debug, Default, Serialize)]
pub struct PythonInfo {
    pub available: bool,
    pub version: Option<String>,
    pub path: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Default)]
pub struct PythonOutcome {
    pub outputs: Vec<Output>,
    /// Tables this cell now exposes to the engine.
    pub registered: Vec<String>,
    /// Set only when the kernel itself failed; a cell that raised is reported through `outputs`.
    pub error: Option<String>,
}

type Pending = Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>;
type OnOutput = Arc<dyn Fn() + Send + Sync>;

struct Exec {
    done: oneshot::Sender<PythonOutcome>,
    outputs: Vec<Output>,
    registered: Vec<String>,
}

struct Inner {
    child: Child,
    stdin: ChildStdin,
}

pub struct Sidecar {
    inner: Mutex<Option<Inner>>,
    pending: Pending,
    exec: Arc<Mutex<Option<Exec>>>,
    on_output: OnOutput,
    /// Counts the kernels that have been started. The reader of an old one leaves the work
    /// of the new one alone.
    generation: Arc<AtomicU64>,
}

impl Sidecar {
    /// `on_output` is called whenever the running cell produced something to show.
    pub fn new(on_output: impl Fn() + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Sidecar {
            inner: Mutex::new(None),
            pending: Arc::new(Mutex::new(HashMap::new())),
            exec: Arc::new(Mutex::new(None)),
            on_output: Arc::new(on_output),
            generation: Arc::new(AtomicU64::new(0)),
        })
    }

    pub fn start(self: &Arc<Self>, python: &Path, module_dir: &Path, data_addr: &str) -> Result<(), String> {
        // The old kernel is replaced before it is stopped, so that its reader leaves the
        // work of the new one alone.
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let current = self.generation.clone();
        self.shutdown();
        let mut child = python_command(python)
            .args(["-m", "analyzer_kernel"])
            .env("PYTHONPATH", module_dir)
            .env("ANALYZER_DATA_ADDR", data_addr)
            .env("PYTHONUNBUFFERED", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("cannot start {}: {e}", python.display()))?;
        let stdin = child.stdin.take().ok_or("the kernel has no stdin")?;
        let stdout = child.stdout.take().ok_or("the kernel has no stdout")?;
        let stderr = child.stderr.take().ok_or("the kernel has no stderr")?;
        *self.inner.lock().unwrap() = Some(Inner { child, stdin });

        let pending = self.pending.clone();
        let exec = self.exec.clone();
        let on_output = self.on_output.clone();
        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<(), String>>();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                match serde_json::from_str::<Value>(&line) {
                    Ok(msg) => {
                        // The kernel says it is ready once it has loaded.
                        if msg.get("type").and_then(|v| v.as_str()) == Some("ready") {
                            let _ = ready_tx.send(Ok(()));
                        }
                        handle(msg, &pending, &exec, &on_output);
                    }
                    Err(_) if !line.trim().is_empty() => eprintln!("[python] {line}"),
                    Err(_) => {}
                }
            }
            // It stopped before it was ready.
            let _ = ready_tx.send(Err("the Python kernel stopped before it was ready".to_string()));
            // A kernel that has been replaced leaves the work of the new one alone.
            if current.load(Ordering::SeqCst) != generation {
                return;
            }
            // The process ended: release anything waiting on it.
            if let Some(ex) = exec.lock().unwrap().take() {
                let _ = ex.done.send(PythonOutcome { error: Some("the Python kernel stopped".to_string()), ..Default::default() });
            }
            for (_, tx) in pending.lock().unwrap().drain() {
                let _ = tx.send(Value::Null);
            }
        });
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                eprintln!("[python] {line}");
            }
        });
        // A kernel that cannot start is not a kernel the app can use.
        match ready_rx.recv_timeout(Duration::from_secs(30)) {
            Ok(result) => result,
            Err(_) => Err("the Python kernel did not start".to_string()),
        }
    }

    /// Asks the kernel which names a Python cell defines and uses.
    pub async fn analyze(&self, source: &str) -> Result<Analysis, String> {
        let rx = {
            let mut guard = self.inner.lock().unwrap();
            let inner = guard.as_mut().ok_or("Python is not running")?;
            let id = uuid::Uuid::new_v4().to_string();
            let (tx, rx) = oneshot::channel();
            self.pending.lock().unwrap().insert(id.clone(), tx);
            inner.send(&json!({ "type": "analyze", "id": id, "source": source }))?;
            rx
        };
        let msg = rx.await.map_err(|_| "the Python kernel stopped".to_string())?;
        serde_json::from_value(msg).map_err(|e| format!("bad analysis reply: {e}"))
    }

    /// Runs a cell and resolves when it finishes. Outputs arrive through `on_output` as they come.
    pub async fn execute(&self, cell: &str, source: &str) -> Result<PythonOutcome, String> {
        let rx = {
            let mut guard = self.inner.lock().unwrap();
            let inner = guard.as_mut().ok_or("Python is not running")?;
            let (tx, rx) = oneshot::channel();
            *self.exec.lock().unwrap() = Some(Exec { done: tx, outputs: Vec::new(), registered: Vec::new() });
            inner.send(&json!({ "type": "execute", "cell": cell, "source": source }))?;
            rx
        };
        rx.await.map_err(|_| "the Python kernel stopped".to_string())
    }

    /// Raises KeyboardInterrupt in the running cell.
    pub fn interrupt(&self) {
        let pid = self.inner.lock().unwrap().as_ref().map(|i| i.child.id());
        if let Some(pid) = pid {
            let _ = Command::new("kill").args(["-INT", &pid.to_string()]).status();
        }
    }

    pub fn shutdown(&self) {
        let Some(mut inner) = self.inner.lock().unwrap().take() else { return };
        let _ = inner.send(&json!({ "type": "shutdown" }));
        for _ in 0..20 {
            match inner.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => std::thread::sleep(std::time::Duration::from_millis(50)),
                Err(_) => break,
            }
        }
        let _ = inner.child.kill();
    }
}

impl Drop for Sidecar {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl Inner {
    fn send(&mut self, msg: &Value) -> Result<(), String> {
        serde_json::to_writer(&mut self.stdin, msg).map_err(|e| e.to_string())?;
        self.stdin.write_all(b"\n").map_err(|e| e.to_string())?;
        self.stdin.flush().map_err(|e| e.to_string())
    }
}

fn handle(msg: Value, pending: &Pending, exec: &Arc<Mutex<Option<Exec>>>, on_output: &OnOutput) {
    match msg.get("type").and_then(|v| v.as_str()).unwrap_or("") {
        "analysis" => {
            if let Some(tx) = msg.get("id").and_then(|v| v.as_str()).and_then(|id| pending.lock().unwrap().remove(id)) {
                let _ = tx.send(msg);
            }
        }
        "status" if msg.get("state").and_then(|v| v.as_str()) != Some("running") => {
            if let Some(ex) = exec.lock().unwrap().take() {
                let _ = ex.done.send(PythonOutcome { outputs: ex.outputs, registered: ex.registered, error: None });
            }
        }
        "stream" | "display" | "result" | "error" | "registered" => {
            let mut guard = exec.lock().unwrap();
            let Some(ex) = guard.as_mut() else { return };
            match msg.get("type").and_then(|v| v.as_str()).unwrap_or("") {
                "stream" => push_text(&mut ex.outputs, msg.get("text").and_then(|v| v.as_str()).unwrap_or("")),
                "display" => push_bundle(&mut ex.outputs, msg.get("data").unwrap_or(&Value::Null)),
                "result" => match msg.get("table") {
                    Some(t) if !t.is_null() => ex.outputs.push(Output::Table {
                        name: t.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                        rows: t.get("rows").and_then(|v| v.as_u64()).unwrap_or(0),
                        columns: serde_json::from_value(t.get("columns").cloned().unwrap_or(Value::Null)).unwrap_or_default(),
                    }),
                    _ => push_bundle(&mut ex.outputs, msg.get("data").unwrap_or(&Value::Null)),
                },
                "error" => ex.outputs.push(Output::Error {
                    ename: msg.get("ename").and_then(|v| v.as_str()).unwrap_or("Error").to_string(),
                    evalue: msg.get("evalue").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    traceback: serde_json::from_value(msg.get("traceback").cloned().unwrap_or(Value::Null)).unwrap_or_default(),
                }),
                _ => {
                    ex.registered = serde_json::from_value(msg.get("names").cloned().unwrap_or(Value::Null)).unwrap_or_default();
                }
            }
            drop(guard);
            on_output();
        }
        "log" => eprintln!("[python] {}", msg.get("text").and_then(|v| v.as_str()).unwrap_or("")),
        _ => {}
    }
}

fn push_text(outputs: &mut Vec<Output>, text: &str) {
    if let Some(Output::Text { text: last }) = outputs.last_mut() {
        last.push_str(text);
    } else if !text.is_empty() {
        outputs.push(Output::Text { text: text.to_string() });
    }
}

/// Picks the richest representation in a MIME bundle.
fn push_bundle(outputs: &mut Vec<Output>, data: &Value) {
    let get = |key: &str| data.get(key).filter(|v| !v.is_null());
    let image = |mime: &str| get(mime).map(|v| Output::Image { mime: mime.to_string(), data: v.as_str().unwrap_or("").to_string() });
    if let Some(out) = image("image/png").or_else(|| image("image/jpeg")) {
        outputs.push(out);
        return;
    }
    if let Some(v) = get("image/svg+xml") {
        outputs.push(Output::Svg { svg: v.as_str().unwrap_or("").to_string() });
        return;
    }
    for key in ["application/vnd.vegalite.v6+json", "application/vnd.vegalite.v5+json", "application/vnd.vegalite.v4+json"] {
        if let Some(v) = get(key) {
            outputs.push(Output::VegaLite { spec: v.clone() });
            return;
        }
    }
    if let Some(v) = get("application/vnd.plotly.v1+json") {
        outputs.push(Output::Plotly { spec: v.clone() });
        return;
    }
    if let Some(v) = get("text/html") {
        outputs.push(Output::Html { html: v.as_str().unwrap_or("").to_string() });
        return;
    }
    if let Some(v) = get("text/plain") {
        push_text(outputs, v.as_str().unwrap_or(""));
        return;
    }
    outputs.push(Output::Text { text: data.to_string() });
}

/// The Resources folder of an app bundle, when the app is running from one.
///
/// A bundled app keeps its Python runtime, the kernel and the assistant there, beside the
/// `MacOS` folder that holds the executable. In development the executable is in Cargo's
/// output folder, and this is `None`.
pub fn resources_dir() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let macos = exe.parent()?;
    if macos.file_name()?.to_str()? != "MacOS" {
        return None;
    }
    let resources = macos.parent()?.join("Resources");
    resources.is_dir().then_some(resources)
}

/// The interpreter, set up to run the kernel's code.
///
/// The runtime that ships inside the app must not write next to the code it imports: the app
/// has to stay as it was built.
fn python_command(python: &Path) -> Command {
    let mut command = Command::new(python);
    if resources_dir().is_some() {
        command.env("PYTHONDONTWRITEBYTECODE", "1");
    }
    command
}

/// The directory that holds `analyzer_kernel`.
pub fn module_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("ANALYZER_SIDECAR_DIR") {
        return Some(PathBuf::from(dir));
    }
    let exe = std::env::current_exe().ok()?;
    let bundled = resources_dir().map(|dir| dir.join("sidecar"));
    bundled.filter(|dir| dir.join("analyzer_kernel").is_dir()).or_else(|| {
        exe.ancestors()
            .skip(1)
            .take(6)
            .map(|dir| dir.join("sidecar"))
            .find(|dir| dir.join("analyzer_kernel").is_dir())
    })
}

/// The Python that ships inside an app bundle, if it does.
fn bundled_python() -> Option<PathBuf> {
    let bin = resources_dir()?.join("python").join("bin");
    std::fs::read_dir(bin)
        .ok()?
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .find(|path| {
            let named = path
                .file_name()
                .and_then(|name| name.to_str())
                .and_then(|name| name.strip_prefix("python3."))
                .is_some_and(|version| !version.is_empty() && version.bytes().all(|b| b.is_ascii_digit()));
            named && path.is_file()
        })
}

/// The interpreter inside a virtual environment.
fn venv_python(venv: &Path) -> PathBuf {
    venv.join(if cfg!(windows) { "Scripts/python.exe" } else { "bin/python" })
}

/// Finds the Python interpreter and the directory that holds `analyzer_kernel`.
pub fn resolve_python() -> Option<(PathBuf, PathBuf)> {
    let module_dir = module_dir()?;
    if let Some(python) = std::env::var_os("ANALYZER_PYTHON") {
        return Some((PathBuf::from(python), module_dir));
    }
    if let Some(python) = bundled_python() {
        return Some((python, module_dir));
    }
    let venv = venv_python(&module_dir.join(".venv"));
    venv.is_file().then_some((venv, module_dir))
}

/// Creates the virtual environment the app runs Python in and installs the
/// kernel's packages into it. `on_line` hears every line the tools print.
pub fn setup_python(venv: &Path, requirements: &Path, on_line: &(dyn Fn(&str) + Sync)) -> Result<(), String> {
    let venv = venv.to_string_lossy().to_string();
    let requirements = requirements.to_string_lossy().to_string();
    let python = venv_python(Path::new(&venv)).to_string_lossy().to_string();
    if which("uv").is_some() {
        run("uv", &["venv", "--python", "3.12", &venv], on_line)?;
        run("uv", &["pip", "install", "--python", &python, "-r", &requirements], on_line)
    } else {
        let system = ["python3", "python"].into_iter().find(|p| which(p).is_some()).ok_or("Python 3 was not found. Install it, or install uv, and try again.")?;
        run(system, &["-m", "venv", &venv], on_line)?;
        run(&python, &["-m", "pip", "install", "-r", &requirements], on_line)
    }
}

fn which(program: &str) -> Option<()> {
    Command::new(program).arg("--version").stdout(Stdio::null()).stderr(Stdio::null()).status().ok().filter(|s| s.success()).map(|_| ())
}

/// Runs a tool to the end, passing on what it prints. Fails when it does.
fn run(program: &str, args: &[&str], on_line: &(dyn Fn(&str) + Sync)) -> Result<(), String> {
    on_line(&format!("$ {program} {}", args.join(" ")));
    let mut child = Command::new(program)
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("cannot run {program}: {e}"))?;
    let out = child.stdout.take().ok_or("the tool has no output")?;
    let err = child.stderr.take().ok_or("the tool has no output")?;
    let lines = std::thread::scope(|scope| {
        scope.spawn(|| for line in BufReader::new(out).lines().map_while(Result::ok) { on_line(&line) });
        for line in BufReader::new(err).lines().map_while(Result::ok) {
            on_line(&line);
        }
    });
    let _ = lines;
    let status = child.wait().map_err(|e| format!("{program} did not finish: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("{program} failed{}", status.code().map(|c| format!(" with code {c}")).unwrap_or_default()))
    }
}

pub fn python_version(python: &Path) -> Option<String> {
    let out = python_command(python).args(["-c", "import sys; print(sys.version.split()[0])"]).output().ok()?;
    String::from_utf8(out.stdout).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}
