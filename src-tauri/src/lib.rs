mod cache;
mod cli_wait;
mod page_cache;
mod storage;
pub mod transport;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{
    borrow::Cow,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, atomic::Ordering},
};
use tauri::{Manager, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

// Custom args replace wry's defaults. Chromium reads one --disable-features list,
// and every instance sharing the WebView2 user-data folder needs matching args.
#[cfg(any(windows, test))]
const WINDOWS_WEBVIEW2_BROWSER_ARGS: &str = concat!(
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,IntensiveWakeUpThrottling",
    " --disable-background-timer-throttling",
    " --disable-renderer-backgrounding",
    " --disable-backgrounding-occluded-windows",
);

#[derive(Default)]
struct Native {
    // Dropped first: closing the database waits for the snapshots reading it.
    snapshots: storage::Snapshots,
    database: Option<storage::Database>,
}
type Shared = Mutex<Native>;
type WebCache = Mutex<cache::Cache>;
#[tauri::command]
fn database_open(state: State<Shared>, path: String, create: bool) -> Result<(), String> {
    let mut s = state.lock().unwrap();
    if s.database.is_some() {
        return Err("Close the current project first".into());
    }
    s.database = Some(storage::Database::open(Path::new(&path), create)?);
    Ok(())
}
#[tauri::command]
fn database_close(state: State<Shared>) {
    let mut s = state.lock().unwrap();
    // Snapshots read the project file; release them before its last checkpoint.
    s.snapshots.clear();
    s.database = None;
}
#[tauri::command]
fn database_backup(state: State<Shared>, path: Option<String>) -> Result<String, String> {
    state
        .lock()
        .unwrap()
        .database
        .as_ref()
        .ok_or("No open database")?
        .backup(path.as_deref().map(Path::new))
}
#[tauri::command]
fn database_query(
    state: State<Shared>,
    sql: String,
    params: Vec<Value>,
) -> Result<Vec<serde_json::Map<String, Value>>, String> {
    state
        .lock()
        .unwrap()
        .database
        .as_ref()
        .ok_or("No open database")?
        .query(&sql, params)
}
#[tauri::command]
fn database_transaction(
    state: State<Shared>,
    statements: Vec<storage::Statement>,
) -> Result<(), String> {
    let mut s = state.lock().unwrap();
    let Native {
        database,
        snapshots,
        ..
    } = &mut *s;
    database
        .as_mut()
        .ok_or("No open database")?
        .transaction_with_snapshots(statements, snapshots)
}
#[tauri::command(rename_all = "camelCase")]
fn database_snapshot_blob(
    state: State<Shared>,
    table: String,
    column: String,
    row_id: i64,
) -> Result<storage::SnapshotInfo, String> {
    let mut s = state.lock().unwrap();
    let Native {
        database,
        snapshots,
        ..
    } = &mut *s;
    database
        .as_ref()
        .ok_or("No open database")?
        .snapshot_blob(snapshots, &table, &column, row_id)
}
#[tauri::command(rename_all = "camelCase")]
fn database_read_blob(
    state: State<Shared>,
    table: String,
    column: String,
    row_id: i64,
    offset: u64,
    length: u64,
) -> Result<tauri::ipc::Response, String> {
    state
        .lock()
        .unwrap()
        .database
        .as_ref()
        .ok_or("No open database")?
        .read_blob(&table, &column, row_id, offset, length)
        .map(tauri::ipc::Response::new)
}
#[tauri::command]
fn file_snapshot_open(state: State<Shared>, path: String) -> Result<storage::SnapshotInfo, String> {
    storage::snapshot_open(&mut state.lock().unwrap().snapshots, Path::new(&path))
}
/// Runs outside the storage thread, so edits do not queue behind PDF reads.
#[tauri::command]
async fn file_snapshot_read(
    app: tauri::AppHandle,
    token: String,
    offset: u64,
    length: u64,
) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let reply = storage::snapshot_request(
            &app.state::<Shared>().lock().unwrap().snapshots,
            &token,
            offset,
            length,
        )?;
        storage::snapshot_reply(reply).map(tauri::ipc::Response::new)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
fn file_snapshot_release(state: State<Shared>, token: String) {
    state.lock().unwrap().snapshots.remove(&token);
}
#[tauri::command]
async fn unreadable_paths(paths: Vec<String>) -> Vec<String> {
    paths
        .into_iter()
        .filter(|path| std::fs::File::open(path).is_err())
        .collect()
}
#[tauri::command]
fn read_file(path: String) -> Result<Value, String> {
    storage::read_file(Path::new(&path))
}
#[tauri::command]
fn write_file(path: String, data: String) -> Result<(), String> {
    storage::atomic_write(
        Path::new(&path),
        &STANDARD.decode(data).map_err(|e| e.to_string())?,
    )
}
/// Headers are ASCII, so the export path arrives as base64 of its UTF-8 bytes.
const FILE_PATH_HEADER: &str = "x-bluewing-file-path";
fn file_path_header(value: Option<&[u8]>) -> Result<PathBuf, String> {
    let bytes = STANDARD
        .decode(value.ok_or("Output path header is missing")?)
        .map_err(|e| e.to_string())?;
    let path = String::from_utf8(bytes).map_err(|_| "Output path is not valid UTF-8")?;
    if path.is_empty() {
        return Err("Output path is empty".into());
    }
    Ok(PathBuf::from(path))
}
/// Raw-body export write; `write_file` stays for bridge 9 web releases.
#[tauri::command]
async fn write_file_bytes(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let path = file_path_header(
        request
            .headers()
            .get(FILE_PATH_HEADER)
            .map(|value| value.as_bytes()),
    )?;
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("File write requires raw bytes".into());
    };
    let data = data.clone();
    tauri::async_runtime::spawn_blocking(move || storage::atomic_write(&path, &data))
        .await
        .map_err(|e| e.to_string())?
}
fn app_data_path(key: &str) -> Result<std::path::PathBuf, String> {
    if key.is_empty()
        || !key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.')
        || key.starts_with('.')
    {
        return Err("Invalid application data key".into());
    }
    Ok(transport::data_dir()?.join("data").join(key))
}
#[tauri::command]
fn app_data_read(key: String) -> Result<Option<String>, String> {
    match std::fs::read_to_string(app_data_path(&key)?) {
        Ok(data) => Ok(Some(data)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}
#[tauri::command]
fn app_data_write(key: String, data: String) -> Result<(), String> {
    let path = app_data_path(&key)?;
    std::fs::create_dir_all(path.parent().ok_or("Missing application data directory")?)
        .map_err(|e| e.to_string())?;
    storage::atomic_write(&path, data.as_bytes())
}
#[tauri::command]
fn app_data_export(key: String, data: String) -> Result<String, String> {
    let path = app_data_path(&key)?;
    let bytes = STANDARD.decode(data).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(path.parent().ok_or("Missing application data directory")?)
        .map_err(|e| e.to_string())?;
    storage::atomic_write(&path, &bytes)?;
    Ok(path
        .canonicalize()
        .map_err(|e| e.to_string())?
        .to_string_lossy()
        .into_owned())
}
#[tauri::command]
fn cache_stage(
    state: State<WebCache>,
    version: String,
    files: Vec<cache::CacheFile>,
) -> Result<(), String> {
    state.lock().unwrap().stage(&version, files)
}
#[tauri::command]
fn cache_info(state: State<WebCache>, window: tauri::WebviewWindow) -> Result<Value, String> {
    let url = window.url().map_err(|error| error.to_string())?;
    let state = state.lock().unwrap();
    let mut info = serde_json::to_value(state.info()).map_err(|error| error.to_string())?;
    let (source, version) =
        running_frontend(&url, window.config().build.dev_url.as_ref(), &state.active);
    info["runningSource"] = json!(source);
    info["runningVersion"] = json!(version);
    info["runningUrl"] = json!(url.as_str());
    Ok(info)
}

/// The debug native test binary can serve packaged/cached assets. The actual
/// webview URL, rather than Rust's debug profile, identifies the dev server.
fn running_frontend<'a>(
    url: &tauri::Url,
    dev_url: Option<&tauri::Url>,
    active_version: &'a str,
) -> (&'static str, &'a str) {
    if dev_url.is_some_and(|dev| dev.origin() == url.origin()) {
        ("development-server", "development")
    } else if active_version == cache::BUNDLED {
        ("bundled", active_version)
    } else {
        ("cached", active_version)
    }
}
#[tauri::command]
fn cache_activate(
    state: State<Shared>,
    cache: State<WebCache>,
    bridge: State<Arc<transport::Bridge>>,
    version: String,
) -> Result<(), String> {
    if state.lock().unwrap().database.is_some() {
        return Err("Close the project before activating a web update".into());
    }
    cache.lock().unwrap().activate(&version)?;
    bridge.ready.store(false, Ordering::SeqCst);
    Ok(())
}
#[tauri::command]
fn bridge_ready(
    state: State<WebCache>,
    bridge: State<Arc<transport::Bridge>>,
    window: tauri::WebviewWindow,
) -> Result<Value, String> {
    let url = window.url().map_err(|error| error.to_string())?;
    let cli = std::env::current_exe()
        .unwrap_or_default()
        .with_file_name(if cfg!(windows) {
            "bluewing.exe"
        } else {
            "bluewing"
        });
    let state = state.lock().unwrap();
    let (source, version) =
        running_frontend(&url, window.config().build.dev_url.as_ref(), &state.active);
    let info = json!({"bridgeVersion":9,"webVersion":version,"webSource":source,"cliPath":cli,
        "dataDir":bridge.data_dir,"shell": if cfg!(windows) { "powershell" } else { "posix" }});
    bridge.ready.store(true, Ordering::SeqCst);
    Ok(info)
}
#[tauri::command]
fn cli_respond(
    bridge: State<Arc<transport::Bridge>>,
    id: String,
    response: Value,
    exit_code: i32,
) -> Result<(), String> {
    bridge.respond(
        &id,
        transport::Reply {
            response,
            exit_code,
        },
    )
}
fn setup_desktop(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let data_dir = transport::data_dir()?;
    let cache = cache::Cache::new(&data_dir)?;
    app.manage(Mutex::new(cache));
    let bridge = transport::Bridge::start(app.handle().clone())?;
    #[cfg(windows)]
    let webview_data_dir = webview2_data_directory(
        &bridge.data_dir,
        std::env::var_os("BLUEWING_DATA_DIR").is_some(),
    );
    app.manage(bridge);
    let handle = app.handle().clone();
    let page_handle = app.handle().clone();
    let window =
        tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()));
    #[cfg(windows)]
    let window = {
        let window = window.additional_browser_args(WINDOWS_WEBVIEW2_BROWSER_ARGS);
        if let Some(dir) = webview_data_dir {
            window.data_directory(dir)
        } else {
            window
        }
    };
    window
        .title("Bluewing")
        .inner_size(1400.0, 900.0)
        // Terminal commands and release downloads must finish while another app is active.
        .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
        .on_page_load(move |_, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                page_handle
                    .state::<Arc<transport::Bridge>>()
                    .ready
                    .store(false, Ordering::SeqCst);
            }
        })
        .on_web_resource_request(move |request, response| {
            let state = handle.state::<WebCache>();
            let s = state.lock().unwrap();
            if let Some(resource) = s.resource(request.uri().path()) {
                let (status, data, mime) = match resource {
                    Ok((data, mime)) => (200, data, mime),
                    Err(_) => (
                        404,
                        b"Asset missing from active web bundle".to_vec(),
                        "text/plain".into(),
                    ),
                };
                *response = tauri::http::Response::builder()
                    .status(status)
                    .header("content-type", mime)
                    .header("cache-control", "no-store")
                    .body(Cow::Owned(data))
                    .unwrap();
            }
            // Bundled and downloaded pages both need these for SharedArrayBuffer,
            // which lets PDFium wait for the ranges it needs. Without isolation
            // the web app reads more. Not yet verified on the macOS scheme.
            #[cfg(windows)]
            for (name, value) in [
                ("cross-origin-opener-policy", "same-origin"),
                ("cross-origin-embedder-policy", "require-corp"),
            ] {
                response
                    .headers_mut()
                    .insert(name, tauri::http::HeaderValue::from_static(value));
            }
        })
        .build()?;
    app.set_menu(tauri::menu::Menu::default(app.handle())?)?;
    Ok(())
}

#[cfg(any(windows, test))]
fn webview2_data_directory(data_dir: &Path, has_data_dir_override: bool) -> Option<PathBuf> {
    if !has_data_dir_override {
        return None;
    }
    // Keep isolated WebView2 profiles outside BLUEWING_DATA_DIR so Windows test
    // harnesses can delete their temp data dir immediately after stopping desktop.
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in data_dir.to_string_lossy().as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    Some(
        std::env::temp_dir()
            .join("bluewing-webview2")
            .join(format!("{hash:016x}")),
    )
}

fn should_show_startup_dialog(has_data_dir_override: bool, is_ci: bool) -> bool {
    !has_data_dir_override && !is_ci
}

// Tauri starts async command bodies in independently spawned tasks. Queue the
// invoke at dispatch instead, before argument decoding or any scheduling.
fn is_storage(command: &str) -> bool {
    command.starts_with("database_")
        || (command.starts_with("file_snapshot_") && command != "file_snapshot_read")
        || command == "cache_activate"
}

struct StorageThread<R: tauri::Runtime> {
    sender: Mutex<Option<std::sync::mpsc::Sender<tauri::ipc::Invoke<R>>>>,
    thread: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl<R: tauri::Runtime> StorageThread<R> {
    fn start() -> Self {
        let (sender, receiver) = std::sync::mpsc::channel::<tauri::ipc::Invoke<R>>();
        let thread = std::thread::spawn(move || {
            let handle: fn(tauri::ipc::Invoke<R>) -> bool = tauri::generate_handler![
                database_open,
                database_close,
                database_backup,
                database_query,
                database_transaction,
                database_snapshot_blob,
                database_read_blob,
                file_snapshot_open,
                file_snapshot_release,
                cache_activate
            ];
            for invoke in receiver {
                let resolver = invoke.resolver.clone();
                let window = invoke.message.webview();
                let command = invoke.message.command().to_owned();
                match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| handle(invoke))) {
                    Ok(true) => (),
                    Ok(false) => resolver.reject(format!("Command {command} not found")),
                    Err(_) => {
                        window.state::<Shared>().clear_poison();
                        resolver.reject("Storage command panicked");
                    }
                }
            }
        });
        Self {
            sender: Mutex::new(Some(sender)),
            thread: Mutex::new(Some(thread)),
        }
    }

    fn shutdown(&self) {
        // Disconnect first so all accepted commands finish before the WAL checkpoint.
        self.sender.lock().unwrap().take();
        if let Some(thread) = self.thread.lock().unwrap().take() {
            thread.join().unwrap();
        }
    }
}

fn enqueue_storage<R: tauri::Runtime>(invoke: tauri::ipc::Invoke<R>) -> bool {
    let window = invoke.message.webview();
    let worker = window.state::<StorageThread<R>>();
    let sender = worker.sender.lock().unwrap();
    let rejected = match sender.as_ref() {
        Some(sender) => match sender.send(invoke) {
            Ok(()) => return true,
            Err(error) => error.0,
        },
        None => invoke,
    };
    drop(sender);
    rejected.resolver.reject("Storage thread stopped");
    true
}

pub fn run() {
    let result = tauri::Builder::default()
        .manage(Arc::new(page_cache::Writes::default()))
        .plugin(tauri_plugin_dialog::init())
        .manage(Shared::default())
        .manage(StorageThread::<tauri::Wry>::start())
        .invoke_handler(|invoke| {
            if is_storage(invoke.message.command()) {
                return enqueue_storage(invoke);
            }
            let handle: fn(tauri::ipc::Invoke) -> bool = tauri::generate_handler![
                file_snapshot_read,
                app_data_read,
                app_data_write,
                app_data_export,
                unreadable_paths,
                read_file,
                write_file,
                write_file_bytes,
                page_cache::page_cache_read,
                page_cache::page_cache_exists,
                page_cache::page_cache_write,
                cache_stage,
                cache_info,
                bridge_ready,
                cli_respond
            ];
            handle(invoke)
        })
        .setup(|app| {
            if let Err(error) = setup_desktop(app) {
                let message = format!("Unable to start Bluewing desktop: {error}");
                eprintln!("{message}");
                if !should_show_startup_dialog(
                    std::env::var_os("BLUEWING_DATA_DIR").is_some(),
                    std::env::var_os("CI").is_some(),
                ) {
                    std::process::exit(1);
                }
                // blocking_show needs the main event loop to keep processing events.
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    handle
                        .dialog()
                        .message(message)
                        .title("Bluewing")
                        .kind(MessageDialogKind::Error)
                        .blocking_show();
                    std::process::exit(1);
                });
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .map(|app| {
            app.run(|app, event| {
                if matches!(event, tauri::RunEvent::Exit) {
                    app.state::<StorageThread<tauri::Wry>>().shutdown();
                    database_close(app.state());
                }
            })
        });
    if let Err(error) = result {
        eprintln!("Unable to start Bluewing desktop: {error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The mock webview links Windows menus (TaskDialogIndirect). Tauri links
    // the common-controls v6 manifest only into binaries, not library tests.
    #[cfg(all(windows, target_env = "msvc"))]
    #[link(name = "resource", kind = "static")]
    unsafe extern "C" {}

    use tauri::ipc::{CallbackFn, InvokeResponse};
    use tauri::test::{MockRuntime, mock_builder, mock_context, noop_assets};

    fn storage_app() -> tauri::WebviewWindow<MockRuntime> {
        let app = mock_builder()
            .manage(Shared::default())
            .manage(StorageThread::<MockRuntime>::start())
            .invoke_handler(enqueue_storage)
            .build(mock_context(noop_assets()))
            .unwrap();
        tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap()
    }

    fn issue(
        window: &tauri::WebviewWindow<MockRuntime>,
        command: &str,
        body: Value,
    ) -> std::sync::mpsc::Receiver<Result<Value, Value>> {
        assert!(is_storage(command));
        let (tx, rx) = std::sync::mpsc::channel();
        window.as_ref().clone().on_message(
            tauri::webview::InvokeRequest {
                cmd: command.into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: if cfg!(windows) {
                    "http://tauri.localhost"
                } else {
                    "tauri://localhost"
                }
                .parse()
                .unwrap(),
                body: body.into(),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.into(),
            },
            Box::new(move |_, _, response, _, _| {
                tx.send(match response {
                    InvokeResponse::Ok(body) => Ok(body.deserialize().unwrap()),
                    InvokeResponse::Err(error) => Err(error.0),
                })
                .unwrap();
            }),
        );
        rx
    }

    #[test]
    fn queued_reads_see_each_write_and_close_runs_last() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ordered.bluewing");
        let window = storage_app();
        let open = issue(&window, "database_open", json!({"path":path,"create":true}));
        let write = |sql: String| {
            issue(
                &window,
                "database_transaction",
                json!({"statements":[{"sql":sql,"params":[]}]}),
            )
        };
        let read = || {
            issue(
                &window,
                "database_query",
                json!({"sql":"SELECT COUNT(*) AS n FROM t","params":[]}),
            )
        };
        let create = write("CREATE TABLE t(i INTEGER PRIMARY KEY)".into());
        let results: Vec<_> = (1..=100)
            .map(|i| (write(format!("INSERT INTO t VALUES({i})")), read()))
            .collect();
        let duplicate = write("INSERT INTO t VALUES(1)".into());
        let last = read();
        let close = issue(&window, "database_close", json!({}));
        let closed = read();
        window.state::<StorageThread<MockRuntime>>().shutdown();
        assert_eq!(open.recv().unwrap(), Ok(Value::Null));
        assert_eq!(create.recv().unwrap(), Ok(Value::Null));
        for (i, (write, read)) in results.into_iter().enumerate() {
            assert_eq!(write.recv().unwrap(), Ok(Value::Null));
            assert_eq!(read.recv().unwrap(), Ok(json!([{"n":i+1}])));
        }
        assert!(
            duplicate
                .recv()
                .unwrap()
                .unwrap_err()
                .as_str()
                .unwrap()
                .contains("UNIQUE")
        );
        assert_eq!(last.recv().unwrap(), Ok(json!([{"n":100}])));
        assert_eq!(close.recv().unwrap(), Ok(Value::Null));
        assert_eq!(closed.recv().unwrap(), Err(json!("No open database")));
        let db = storage::Database::open(&path, false).unwrap();
        assert_eq!(
            db.query("SELECT COUNT(*) AS n FROM t", vec![]).unwrap()[0]["n"],
            100
        );
    }

    #[test]
    fn panicking_command_rejects_and_worker_continues() {
        let window = storage_app();
        // Poison the database mutex so the first command panics on lock().unwrap().
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let state = window.state::<Shared>();
            let _guard = state.lock().unwrap();
            panic!("test panic");
        }));
        let failed = issue(&window, "database_close", json!({}));
        let next = issue(&window, "database_close", json!({}));
        window.state::<StorageThread<MockRuntime>>().shutdown();
        assert_eq!(
            failed.recv().unwrap(),
            Err(json!("Storage command panicked"))
        );
        assert_eq!(next.recv().unwrap(), Ok(Value::Null));
    }

    #[test]
    fn webview2_data_directory_isolates_overridden_instances() {
        let one = Path::new("isolated-one");
        let two = Path::new("isolated-two");
        assert_eq!(webview2_data_directory(one, false), None);
        let dir_one = webview2_data_directory(one, true).unwrap();
        let dir_two = webview2_data_directory(two, true).unwrap();
        assert_eq!(dir_one, webview2_data_directory(one, true).unwrap());
        assert_ne!(dir_one, dir_two);
        assert!(!dir_one.starts_with(one));
    }

    #[test]
    fn startup_dialog_is_only_for_interactive_launches() {
        assert!(should_show_startup_dialog(false, false));
        assert!(!should_show_startup_dialog(true, false));
        assert!(!should_show_startup_dialog(false, true));
        assert!(!should_show_startup_dialog(true, true));
    }

    #[test]
    fn webview2_args_disable_throttling_and_preserve_wry_defaults() {
        let args: Vec<_> = WINDOWS_WEBVIEW2_BROWSER_ARGS
            .split_ascii_whitespace()
            .collect();
        let mut feature_lists = args
            .iter()
            .filter_map(|arg| arg.strip_prefix("--disable-features="));
        let features: Vec<_> = feature_lists.next().unwrap().split(',').collect();
        assert!(feature_lists.next().is_none());
        for feature in [
            "msWebOOUI",
            "msPdfOOUI",
            "msSmartScreenProtection",
            "IntensiveWakeUpThrottling",
        ] {
            assert!(features.contains(&feature), "missing {feature}");
        }
        for flag in [
            "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding",
            "--disable-backgrounding-occluded-windows",
        ] {
            assert!(args.contains(&flag), "missing {flag}");
        }
    }

    #[test]
    fn file_path_header_decodes_utf8_paths() {
        for path in [
            "C:/exports/plan.png",
            "/Users/estimator/Job Files/level 2.png",
            r"C:\Users\Zoë\Обмер\平面図 ✓.png",
        ] {
            let header = STANDARD.encode(path.as_bytes());
            assert_eq!(
                file_path_header(Some(header.as_bytes())).unwrap(),
                PathBuf::from(path)
            );
        }
        assert!(file_path_header(None).is_err());
        assert!(file_path_header(Some(b"".as_slice())).is_err());
        assert!(file_path_header(Some(b"not base64!".as_slice())).is_err());
        let invalid = STANDARD.encode([0x66, 0xff, 0xfe]);
        assert!(file_path_header(Some(invalid.as_bytes())).is_err());
    }

    #[test]
    fn decoded_header_path_receives_exact_bytes() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("Zoë plan ✓.png");
        let header = STANDARD.encode(path.to_str().unwrap().as_bytes());
        let decoded = file_path_header(Some(header.as_bytes())).unwrap();
        storage::atomic_write(&decoded, &[0, 255, 128, 13, 10]).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), [0, 255, 128, 13, 10]);
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[test]
    fn running_source_uses_the_window_url_without_changing_the_cached_choice() {
        let dev = tauri::Url::parse("http://127.0.0.1:1420").unwrap();
        assert_eq!(
            running_frontend(&dev, Some(&dev), "old-test-bundle"),
            ("development-server", "development")
        );
        for source in [
            "tauri://localhost",
            "http://tauri.localhost",
            "https://tauri.localhost",
        ] {
            let url = tauri::Url::parse(source).unwrap();
            assert_eq!(
                running_frontend(&url, Some(&dev), "old-test-bundle"),
                ("cached", "old-test-bundle")
            );
            assert_eq!(
                running_frontend(&url, Some(&dev), cache::BUNDLED),
                ("bundled", cache::BUNDLED)
            );
        }
    }
}
