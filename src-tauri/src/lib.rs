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

struct Native {
    database: Option<storage::Database>,
    snapshots: storage::Snapshots,
    cache: cache::Cache,
}
type Shared = Mutex<Native>;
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
    s.database = None;
    s.snapshots.clear();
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
#[tauri::command]
fn file_snapshot_read(
    state: State<Shared>,
    token: String,
    offset: u64,
    length: u64,
) -> Result<tauri::ipc::Response, String> {
    storage::snapshot_read(&state.lock().unwrap().snapshots, &token, offset, length)
        .map(tauri::ipc::Response::new)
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
    state: State<Shared>,
    version: String,
    files: Vec<cache::CacheFile>,
) -> Result<(), String> {
    state.lock().unwrap().cache.stage(&version, files)
}
#[tauri::command]
fn cache_info(state: State<Shared>, window: tauri::WebviewWindow) -> Result<Value, String> {
    let url = window.url().map_err(|error| error.to_string())?;
    let state = state.lock().unwrap();
    let mut info = serde_json::to_value(state.cache.info()).map_err(|error| error.to_string())?;
    let (source, version) = running_frontend(
        &url,
        window.config().build.dev_url.as_ref(),
        &state.cache.active,
    );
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
    bridge: State<Arc<transport::Bridge>>,
    version: String,
) -> Result<(), String> {
    let mut s = state.lock().unwrap();
    if s.database.is_some() {
        return Err("Close the project before activating a web update".into());
    }
    s.cache.activate(&version)?;
    bridge.ready.store(false, Ordering::SeqCst);
    Ok(())
}
#[tauri::command]
fn bridge_ready(
    state: State<Shared>,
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
    let (source, version) = running_frontend(
        &url,
        window.config().build.dev_url.as_ref(),
        &state.cache.active,
    );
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
    app.manage(Mutex::new(Native {
        database: None,
        snapshots: storage::Snapshots::new(),
        cache,
    }));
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
            let state = handle.state::<Shared>();
            let s = state.lock().unwrap();
            if let Some(resource) = s.cache.resource(request.uri().path()) {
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

pub fn run() {
    let result = tauri::Builder::default()
        .manage(Arc::new(page_cache::Writes::default()))
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            database_open,
            database_close,
            database_backup,
            database_query,
            database_transaction,
            database_snapshot_blob,
            database_read_blob,
            file_snapshot_open,
            file_snapshot_read,
            file_snapshot_release,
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
            cache_activate,
            bridge_ready,
            cli_respond
        ])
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
        .run(tauri::generate_context!());
    if let Err(error) = result {
        eprintln!("Unable to start Bluewing desktop: {error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
