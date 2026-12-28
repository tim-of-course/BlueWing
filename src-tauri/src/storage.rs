use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{
    Connection, OpenFlags,
    blob::Blob,
    hooks::{AuthAction, AuthContext, Authorization},
    params_from_iter,
    types::{Value as SqlValue, ValueRef},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    fs::File,
    fs::OpenOptions,
    io::{Read, Seek, SeekFrom, Write},
    path::Path,
    sync::{
        Arc, RwLock,
        atomic::{AtomicBool, Ordering},
        mpsc::{Receiver, Sender, TryRecvError, channel},
    },
    time::Duration,
};

pub const MAX_CHUNK_LENGTH: u64 = 1024 * 1024;
const COPY_BUFFER_LENGTH: usize = 64 * 1024;
pub type Snapshots = HashMap<String, FileSnapshot>;

/// Above this size, open PDFs stop pinning the write-ahead log.
const WAL_LIMIT: u64 = 32 * 1024 * 1024;

pub struct FileSnapshot {
    source: Source,
    length: u64,
}

enum Source {
    File(File),
    Blob(BlobReader),
}

pub type Reply = Receiver<Result<Vec<u8>, String>>;

enum Request {
    Read {
        offset: u64,
        length: usize,
        reply: Sender<Result<Vec<u8>, String>>,
    },
    /// Continue from a temporary copy, so the write-ahead log can be reused. The sender
    /// is dropped once the project file is released and the log is checkpointed.
    Detach(Sender<()>),
}

/// Reads one saved BLOB on its own thread and connection. The open BLOB holds a
/// SQLite read transaction: its bytes stay as they were when opened, whatever the
/// project's connection writes, and neither side waits for the other. Keeping it
/// open also lets SQLite remember the overflow pages it has already passed.
///
/// Dropping it does not wait: the thread may be in a long checkpoint, and edits must not
/// queue behind that. Closing the database waits for the thread instead.
struct BlobReader {
    requests: Sender<Request>,
    stop: Arc<AtomicBool>,
}

impl BlobReader {
    /// Returns once the snapshot is taken, before any overflow page is read. The thread
    /// holds `readers` for reading as long as it runs.
    fn start(
        path: &str,
        table: &str,
        column: &str,
        row_id: i64,
        readers: Arc<RwLock<()>>,
    ) -> Result<(Self, u64), String> {
        let (requests, receiver) = channel();
        let (ready, opened) = channel();
        let stop = Arc::new(AtomicBool::new(false));
        let (path, table, column) = (path.to_owned(), table.to_owned(), column.to_owned());
        let stopped = stop.clone();
        std::thread::Builder::new()
            .spawn(move || {
                // Declared first, so it is released after the connection has closed.
                let _running = readers.read();
                let connection =
                    match Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE) {
                        Ok(connection) => connection,
                        Err(error) => return drop(ready.send(Err(error.to_string()))),
                    };
                let blob = match connection.blob_open(
                    "main",
                    table.as_str(),
                    column.as_str(),
                    row_id,
                    true,
                ) {
                    Ok(blob) => blob,
                    Err(error) => return drop(ready.send(Err(error.to_string()))),
                };
                let _ = ready.send(Ok(blob.len() as u64));
                let detached = serve_blob(blob, &receiver, &stopped);
                // Writes made while the snapshot was held can now reach the main file.
                // Do that here, even when closing, or the next edit would. Another
                // checkpoint may be running.
                while connection.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |row| row.get(0))
                    == Ok(1)
                {
                    std::thread::sleep(Duration::from_millis(1));
                }
                drop(connection);
                let Some((file, released)) = detached else {
                    return;
                };
                drop(released);
                for request in receiver {
                    if let Request::Read {
                        offset,
                        length,
                        reply,
                    } = request
                    {
                        let _ = reply.send(read_file_range(&file, offset, length));
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        let length = opened.recv().map_err(|e| e.to_string())??;
        Ok((Self { requests, stop }, length))
    }
}

impl Drop for BlobReader {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

/// Answers reads until the reader closes, or returns the copy that replaces the BLOB.
fn serve_blob(
    blob: Blob<'_>,
    requests: &Receiver<Request>,
    stop: &AtomicBool,
) -> Option<(File, Sender<()>)> {
    let total = blob.len() as u64;
    // SQLite finds a far offset by reading every earlier overflow page once. Do that
    // ahead of the first far read, in steps short enough to close promptly.
    let mut reached = 0;
    let mut detachable = true;
    let advance = |reached: &mut u64| {
        let result = blob.read_at_exact(&mut [0], *reached as usize);
        *reached = total.min(*reached + MAX_CHUNK_LENGTH);
        result
    };
    while !stop.load(Ordering::Relaxed) {
        let request = if reached < total {
            match requests.try_recv() {
                Ok(request) => request,
                Err(TryRecvError::Empty) => {
                    // A failing page is reported by the read that needs it.
                    let _ = advance(&mut reached);
                    continue;
                }
                Err(TryRecvError::Disconnected) => return None,
            }
        } else {
            requests.recv().ok()?
        };
        match request {
            Request::Read {
                offset,
                length,
                reply,
            } => {
                while reached < offset {
                    if stop.load(Ordering::Relaxed) {
                        return None;
                    }
                    let _ = advance(&mut reached);
                }
                let mut data = vec![0; length];
                let _ = reply.send(
                    blob.read_at_exact(&mut data, offset as usize)
                        .map(|()| data)
                        .map_err(|e| e.to_string()),
                );
            }
            Request::Detach(released) if detachable => match copy_blob(&blob, stop) {
                Ok(file) => return Some((file, released)),
                // The snapshot is still valid. Keep it rather than fail reads.
                Err(_) => detachable = false,
            },
            Request::Detach(_) => (),
        }
    }
    None
}

fn copy_blob(blob: &Blob<'_>, stop: &AtomicBool) -> Result<File, String> {
    let mut file = tempfile::tempfile().map_err(|e| e.to_string())?;
    let mut buffer = vec![0; MAX_CHUNK_LENGTH as usize];
    let mut offset = 0;
    while offset < blob.len() {
        if stop.load(Ordering::Relaxed) {
            return Err("Snapshot was closed".into());
        }
        let count = buffer.len().min(blob.len() - offset);
        blob.read_at_exact(&mut buffer[..count], offset)
            .map_err(|e| e.to_string())?;
        file.write_all(&buffer[..count])
            .map_err(|e| e.to_string())?;
        offset += count;
    }
    Ok(file)
}

fn read_file_range(mut file: &File, offset: u64, length: usize) -> Result<Vec<u8>, String> {
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| e.to_string())?;
    let mut data = vec![0; length];
    file.read_exact(&mut data).map_err(|e| e.to_string())?;
    Ok(data)
}

#[derive(Serialize)]
pub struct SnapshotInfo {
    pub token: String,
    pub name: String,
    pub length: u64,
}

pub fn snapshot_open(snapshots: &mut Snapshots, path: &Path) -> Result<SnapshotInfo, String> {
    let name = path
        .file_name()
        .ok_or("File has no name")?
        .to_string_lossy()
        .into_owned();
    let mut source = File::open(path).map_err(|e| e.to_string())?;
    let mut file = tempfile::tempfile().map_err(|e| e.to_string())?;
    let mut buffer = [0; COPY_BUFFER_LENGTH];
    let mut length = 0;
    loop {
        let count = source.read(&mut buffer).map_err(|e| e.to_string())?;
        if count == 0 {
            break;
        }
        file.write_all(&buffer[..count])
            .map_err(|e| e.to_string())?;
        length += count as u64;
    }
    let token = uuid::Uuid::new_v4().to_string();
    let source = Source::File(file);
    snapshots.insert(token.clone(), FileSnapshot { source, length });
    Ok(SnapshotInfo {
        token,
        name,
        length,
    })
}

fn chunk_length(total: u64, offset: u64, length: u64) -> Result<usize, String> {
    if length > MAX_CHUNK_LENGTH {
        return Err("Read length exceeds 1 MiB".into());
    }
    if offset.checked_add(length).is_none_or(|end| end > total) {
        return Err("Read range is outside the data".into());
    }
    Ok(length as usize)
}

/// Queues a read. Wait for the reply without holding the storage lock: finding a far
/// offset in a large BLOB takes time, and edits must not wait for it.
pub fn snapshot_request(
    snapshots: &Snapshots,
    token: &str,
    offset: u64,
    length: u64,
) -> Result<Reply, String> {
    let snapshot = snapshots.get(token).ok_or("Unknown file snapshot token")?;
    let length = chunk_length(snapshot.length, offset, length)?;
    let (reply, response) = channel();
    match &snapshot.source {
        Source::File(file) => {
            let _ = reply.send(read_file_range(file, offset, length));
        }
        Source::Blob(reader) => {
            let _ = reader.requests.send(Request::Read {
                offset,
                length,
                reply,
            });
        }
    }
    Ok(response)
}

/// Open BLOB snapshots stop SQLite from reusing the write-ahead log. Before it grows
/// large, have them continue from copies, which they make on their own threads. The
/// result disconnects once every one of them has let go, or could not make its copy.
fn detach_blobs(snapshots: &Snapshots) -> Receiver<()> {
    let (released, all_released) = channel();
    for snapshot in snapshots.values() {
        if let Source::Blob(reader) = &snapshot.source {
            let _ = reader.requests.send(Request::Detach(released.clone()));
        }
    }
    all_released
}

pub fn snapshot_reply(reply: Reply) -> Result<Vec<u8>, String> {
    reply
        .recv()
        .map_err(|_| "File snapshot was closed".to_string())?
}

pub fn snapshot_read(
    snapshots: &Snapshots,
    token: &str,
    offset: u64,
    length: u64,
) -> Result<Vec<u8>, String> {
    snapshot_reply(snapshot_request(snapshots, token, offset, length)?)
}

pub struct Database {
    // Drop SQLite before releasing the application's exclusive writer lock.
    connection: Connection,
    /// Saved PDFs can be read in place: WAL lets readers and the writer overlap, and
    /// the file is on a local disk. Only Windows can tell the latter.
    direct: bool,
    /// Held for reading by every thread that may have the project file open.
    readers: Arc<RwLock<()>>,
    _lock: File,
}

#[derive(Deserialize)]
pub struct Statement {
    pub sql: String,
    pub params: Vec<Value>,
    #[serde(default)]
    pub blob: Option<BlobSource>,
}

#[derive(Deserialize)]
pub struct BlobSource {
    pub token: String,
    pub table: String,
    pub column: String,
}

impl Drop for Database {
    /// Copy every WAL frame into the main file before SQLite closes, so the closed
    /// project is one portable file. SQLite's own close checkpoint is skipped when
    /// another process has the file open; this checkpoint still backfills the frames.
    /// Runs before the fields drop, so the writer lock outlives the connection.
    /// Waits for BLOB readers, so the project file is closed afterwards. They run until
    /// their snapshots are released, which must happen first.
    fn drop(&mut self) {
        let _all_finished = self.readers.write();
        let _ = self
            .connection
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    }
}

impl Database {
    /// Called under the application's database mutex, between committed transactions.
    ///
    /// A byte copy of the main file would miss commits still in the `-wal` file.
    /// `VACUUM INTO` writes one consistent read snapshot, WAL frames included, as a
    /// standalone rollback-journal database: no sidecars, rowids and `user_version`
    /// kept, and readable on read-only media. A checkpoint followed by a byte copy
    /// would fail whenever another reader blocks the checkpoint, and its copy would
    /// keep the WAL header, which needs a writable directory to open.
    ///
    /// SQLite accepts an existing empty file as the target, so the uniquely named
    /// tempfile still gives cleanup on error and a no-clobber rename on Windows and Unix.
    pub fn backup(&self, destination: Option<&Path>) -> Result<String, String> {
        let source = Path::new(self.connection.path().ok_or("Database has no file path")?);
        let generated = source.with_file_name(format!(
            "{}.backup-{}.bluewing",
            source.file_stem().unwrap_or_default().to_string_lossy(),
            uuid::Uuid::new_v4()
        ));
        let destination = destination.unwrap_or(&generated);
        let parent = destination
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        let temporary = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
        let target = temporary
            .path()
            .to_str()
            .ok_or("Backup path is not valid UTF-8")?;
        self.connection
            .execute("VACUUM INTO ?1", [target])
            .map_err(|e| e.to_string())?;
        // Sync through the tempfile's writable handle; Windows cannot flush a read-only one.
        temporary.as_file().sync_all().map_err(|e| e.to_string())?;
        temporary
            .persist_noclobber(destination)
            .map_err(|e| e.to_string())?;
        #[cfg(unix)]
        File::open(parent)
            .and_then(|directory| directory.sync_all())
            .map_err(|e| e.to_string())?;
        Ok(destination.to_string_lossy().into_owned())
    }

    pub fn open(path: &Path, create: bool) -> Result<Self, String> {
        let project_file = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(create)
            .open(path)
            .map_err(|error| error.to_string())?;
        let (lock, local) = {
            // Lock a sibling so filesystem locks cannot block SQLite's own handle.
            // Keep the sidecar permanently: deleting it can split concurrent locks
            // between different file identities.
            let mut lock_path = path
                .canonicalize()
                .map_err(|error| error.to_string())?
                .into_os_string();
            // Windows resolves mapped network drives to this prefix too.
            let local = !lock_path.to_string_lossy().starts_with(r"\\?\UNC\");
            lock_path.push(".lock");
            let lock = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(lock_path)
                .map_err(|error| error.to_string())?;
            drop(project_file);
            (lock, local)
        };
        lock.try_lock()
            .map_err(|error| format!("Cannot exclusively open project: {error}"))?;
        let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)
            .map_err(|error| error.to_string())?;
        // WAL with NORMAL never corrupts the file; a power loss can drop only the
        // latest commits. SQLite reports the old mode if WAL cannot be enabled, and
        // that rollback journal keeps FULL. The default autocheckpoint of 1,000 pages
        // stays, and the writer lock already rules out a second writer.
        let journal_mode: String = connection
            .query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))
            .map_err(|error| error.to_string())?;
        let wal = journal_mode.eq_ignore_ascii_case("wal");
        let synchronous = if wal { "NORMAL" } else { "FULL" };
        // The size limit shrinks a log left behind by a large import, once it is reused.
        connection
            .execute_batch(&format!(
                "PRAGMA synchronous={synchronous}; PRAGMA foreign_keys=ON; PRAGMA journal_size_limit={WAL_LIMIT};"
            ))
            .map_err(|error| error.to_string())?;
        Ok(Self {
            connection,
            direct: cfg!(windows) && wal && local,
            readers: Arc::default(),
            _lock: lock,
        })
    }

    pub fn query(&self, sql: &str, params: Vec<Value>) -> Result<Vec<Map<String, Value>>, String> {
        self.connection.authorizer(Some(read_authorizer));
        let result = (|| {
            let params = sql_params(params)?;
            let mut statement = self
                .connection
                .prepare(sql)
                .map_err(|error| error.to_string())?;
            if !statement.readonly() {
                return Err("Queries must be read-only; use a transaction for writes".into());
            }
            let names: Vec<String> = statement
                .column_names()
                .iter()
                .map(|name| (*name).into())
                .collect();
            let mut rows = statement
                .query(params_from_iter(params))
                .map_err(|error| error.to_string())?;
            let mut results = Vec::new();
            while let Some(row) = rows.next().map_err(|error| error.to_string())? {
                let mut values = Map::new();
                for (index, name) in names.iter().enumerate() {
                    let value = match row.get_ref(index).map_err(|error| error.to_string())? {
                        ValueRef::Null => Value::Null,
                        ValueRef::Integer(value) => json!(value),
                        ValueRef::Real(value) => json!(value),
                        ValueRef::Text(value) => Value::String(
                            String::from_utf8(value.to_vec()).map_err(|error| error.to_string())?,
                        ),
                        ValueRef::Blob(value) => json!({ "blob": STANDARD.encode(value) }),
                    };
                    values.insert(name.clone(), value);
                }
                results.push(values);
            }
            Ok(results)
        })();
        self.connection
            .authorizer(None::<fn(AuthContext<'_>) -> Authorization>);
        result
    }

    #[cfg(test)]
    pub fn transaction(&mut self, statements: Vec<Statement>) -> Result<(), String> {
        self.transaction_with_snapshots(statements, &Snapshots::new())
    }

    /// Serve random reads of a saved BLOB as it is now. When it cannot be read in
    /// place, stream it once into an immutable tempfile.
    pub fn snapshot_blob(
        &self,
        snapshots: &mut Snapshots,
        table: &str,
        column: &str,
        row_id: i64,
    ) -> Result<SnapshotInfo, String> {
        let direct = self
            .connection
            .path()
            .filter(|_| self.direct)
            .and_then(|path| {
                BlobReader::start(path, table, column, row_id, self.readers.clone()).ok()
            });
        let (source, length) = match direct {
            Some((reader, length)) => (Source::Blob(reader), length),
            None => {
                let mut blob = self
                    .connection
                    .blob_open("main", table, column, row_id, true)
                    .map_err(|e| e.to_string())?;
                let mut file = tempfile::tempfile().map_err(|e| e.to_string())?;
                let length = std::io::copy(&mut blob, &mut file).map_err(|e| e.to_string())?;
                (Source::File(file), length)
            }
        };
        let token = uuid::Uuid::new_v4().to_string();
        snapshots.insert(token.clone(), FileSnapshot { source, length });
        Ok(SnapshotInfo {
            token,
            name: format!("{table}.{column}"),
            length,
        })
    }

    pub fn read_blob(
        &self,
        table: &str,
        column: &str,
        row_id: i64,
        offset: u64,
        length: u64,
    ) -> Result<Vec<u8>, String> {
        let mut blob = self
            .connection
            .blob_open("main", table, column, row_id, true)
            .map_err(|e| e.to_string())?;
        let length = chunk_length(blob.len() as u64, offset, length)?;
        blob.seek(SeekFrom::Start(offset))
            .map_err(|e| e.to_string())?;
        let mut data = vec![0; length];
        blob.read_exact(&mut data).map_err(|e| e.to_string())?;
        Ok(data)
    }

    pub fn transaction_with_snapshots(
        &mut self,
        statements: Vec<Statement>,
        snapshots: &Snapshots,
    ) -> Result<(), String> {
        let imported: u64 = statements
            .iter()
            .filter_map(|statement| snapshots.get(&statement.blob.as_ref()?.token))
            .map(|snapshot| snapshot.length)
            .sum();
        let large = imported > 0 && self.wal_length() + imported > WAL_LIMIT;
        if large {
            // Wait, so that this commit can checkpoint its own log. Otherwise a later edit
            // may have to, or may wait for a reader that does.
            let _ = detach_blobs(snapshots).recv();
        }
        let transaction = self
            .connection
            .transaction()
            .map_err(|error| error.to_string())?;
        transaction.authorizer(Some(write_authorizer));
        let result: Result<(), String> = (|| {
            for statement in statements {
                let params = sql_params(statement.params)?;
                transaction
                    .execute(&statement.sql, params_from_iter(params))
                    .map_err(|error| error.to_string())?;
                if let Some(source) = statement.blob {
                    let snapshot = snapshots
                        .get(&source.token)
                        .ok_or("Unknown file snapshot token")?;
                    let mut blob = transaction
                        .blob_open(
                            "main",
                            source.table.as_str(),
                            source.column.as_str(),
                            transaction.last_insert_rowid(),
                            false,
                        )
                        .map_err(|e| e.to_string())?;
                    if blob.len() as u64 != snapshot.length {
                        return Err("BLOB size does not match file snapshot length".into());
                    }
                    let mut offset = 0;
                    while offset < snapshot.length {
                        let count = (snapshot.length - offset).min(COPY_BUFFER_LENGTH as u64);
                        let data = snapshot_read(snapshots, &source.token, offset, count)?;
                        blob.write_all(&data).map_err(|e| e.to_string())?;
                        offset += count;
                    }
                    blob.close().map_err(|e| e.to_string())?;
                }
            }
            Ok(())
        })();
        transaction.authorizer(None::<fn(AuthContext<'_>) -> Authorization>);
        result?;
        transaction.commit().map_err(|error| error.to_string())?;
        if large {
            // The next edit would otherwise shrink the log, which takes time too.
            let _ = self
                .connection
                .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        }
        if self.wal_length() > WAL_LIMIT {
            detach_blobs(snapshots);
        }
        Ok(())
    }

    fn wal_length(&self) -> u64 {
        let wal = format!("{}-wal", self.connection.path().unwrap_or_default());
        std::fs::metadata(wal).map_or(0, |file| file.len())
    }
}

fn read_authorizer(context: AuthContext<'_>) -> Authorization {
    match context.action {
        AuthAction::Read { .. }
        | AuthAction::Select
        | AuthAction::Function { .. }
        | AuthAction::Recursive => Authorization::Allow,
        AuthAction::Pragma {
            pragma_name,
            pragma_value: None,
        } if pragma_name.eq_ignore_ascii_case("user_version") => Authorization::Allow,
        // These PRAGMAs take a table/index name as their argument, not a setting.
        AuthAction::Pragma { pragma_name, .. }
            if [
                "table_info",
                "table_xinfo",
                "index_info",
                "index_list",
                "foreign_key_list",
            ]
            .iter()
            .any(|name| pragma_name.eq_ignore_ascii_case(name)) =>
        {
            Authorization::Allow
        }
        _ => Authorization::Deny,
    }
}

fn write_authorizer(context: AuthContext<'_>) -> Authorization {
    match context.action {
        AuthAction::Transaction { .. }
        | AuthAction::Savepoint { .. }
        | AuthAction::Attach { .. }
        | AuthAction::Detach { .. } => Authorization::Deny,
        // Schema version changes belong in the same transaction as migrations.
        AuthAction::Pragma { pragma_name, .. }
            if pragma_name.eq_ignore_ascii_case("user_version") =>
        {
            Authorization::Allow
        }
        AuthAction::Pragma { .. } => Authorization::Deny,
        _ => Authorization::Allow,
    }
}

fn sql_params(params: Vec<Value>) -> Result<Vec<SqlValue>, String> {
    params
        .into_iter()
        .map(|value| match value {
            Value::Null => Ok(SqlValue::Null),
            Value::Bool(value) => Ok(SqlValue::Integer(i64::from(value))),
            Value::Number(value) => {
                if let Some(value) = value.as_i64() {
                    Ok(SqlValue::Integer(value))
                } else if value.is_f64() {
                    Ok(SqlValue::Real(value.as_f64().ok_or("Invalid SQL number")?))
                } else {
                    Err("SQL integer is outside the signed 64-bit range".into())
                }
            }
            Value::String(value) => Ok(SqlValue::Text(value)),
            Value::Object(value) if value.len() == 1 && value.contains_key("blob") => {
                let encoded = value["blob"]
                    .as_str()
                    .ok_or("SQL blob must be a base64 string")?;
                STANDARD
                    .decode(encoded)
                    .map(SqlValue::Blob)
                    .map_err(|error| error.to_string())
            }
            _ => Err("SQL parameters must be primitives or {blob: base64}".into()),
        })
        .collect()
}

pub fn atomic_write(path: &Path, data: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut temporary =
        tempfile::NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
    temporary
        .write_all(data)
        .map_err(|error| error.to_string())?;
    temporary
        .as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    temporary.persist(path).map_err(|error| error.to_string())?;
    // Persist the directory entry as well as the file contents on Unix.
    #[cfg(unix)]
    File::open(parent)
        .and_then(|directory| directory.sync_all())
        .map_err(|error| error.to_string())?;
    Ok(())
}

pub fn read_file(path: &Path) -> Result<Value, String> {
    let data = std::fs::read(path).map_err(|error| error.to_string())?;
    let name = path
        .file_name()
        .ok_or("File has no name")?
        .to_string_lossy();
    Ok(json!({ "name": name, "data": STANDARD.encode(data) }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn snapshot_is_independent_and_reads_are_bounded() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("source.bin");
        let original = vec![42; MAX_CHUNK_LENGTH as usize + 5];
        std::fs::write(&path, &original).unwrap();
        let mut snapshots = Snapshots::new();
        let info = snapshot_open(&mut snapshots, &path).unwrap();
        assert_eq!(info.name, "source.bin");
        assert_eq!(info.length, original.len() as u64);
        std::fs::write(&path, b"changed").unwrap();
        std::fs::remove_file(&path).unwrap();
        assert_eq!(
            snapshot_read(&snapshots, &info.token, 0, MAX_CHUNK_LENGTH).unwrap(),
            original[..MAX_CHUNK_LENGTH as usize]
        );
        assert_eq!(
            snapshot_read(&snapshots, &info.token, MAX_CHUNK_LENGTH, 5).unwrap(),
            [42; 5]
        );
        assert!(snapshot_read(&snapshots, &info.token, 0, MAX_CHUNK_LENGTH + 1).is_err());
        assert!(snapshot_read(&snapshots, &info.token, info.length, 1).is_err());
        assert!(snapshot_read(&snapshots, &info.token, u64::MAX, 1).is_err());
        assert!(
            snapshot_read(&snapshots, &info.token, info.length, 0)
                .unwrap()
                .is_empty()
        );
        snapshots.remove(&info.token);
        assert!(snapshot_read(&snapshots, &info.token, 0, 1).is_err());
    }

    /// A project whose first asset is `bytes`.
    fn with_asset(path: &Path, bytes: &[u8]) -> Database {
        let mut database = Database::open(path, true).unwrap();
        database
            .transaction(vec![
                statement(
                    "CREATE TABLE assets (id TEXT PRIMARY KEY, data BLOB)",
                    vec![],
                ),
                statement(
                    "INSERT INTO assets VALUES('plan', ?)",
                    vec![json!({"blob": STANDARD.encode(bytes)})],
                ),
            ])
            .unwrap();
        database
    }

    fn pattern(length: usize) -> Vec<u8> {
        (0..length).map(|i| (i * 7 % 251) as u8).collect()
    }

    fn is_blob(snapshots: &Snapshots, token: &str) -> bool {
        matches!(snapshots[token].source, Source::Blob(_))
    }

    #[test]
    fn blob_snapshot_survives_database_changes_and_releases() {
        for direct in [true, false] {
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path().join("project.db");
            let bytes = pattern(MAX_CHUNK_LENGTH as usize * 3 + 7);
            let mut database = with_asset(&path, &bytes);
            database.direct &= direct;
            let mut snapshots = Snapshots::new();
            let info = database
                .snapshot_blob(&mut snapshots, "assets", "data", 1)
                .unwrap();
            assert_eq!(info.length, bytes.len() as u64);
            assert_eq!(is_blob(&snapshots, &info.token), direct && cfg!(windows));
            let check = |snapshots: &Snapshots| {
                // The end comes first, as PDFium reads it.
                for (offset, length) in [
                    (bytes.len() - 9, 9),
                    (65530, 20),
                    (0, MAX_CHUNK_LENGTH as usize),
                    (bytes.len(), 0),
                ] {
                    assert_eq!(
                        snapshot_read(snapshots, &info.token, offset as u64, length as u64)
                            .unwrap(),
                        bytes[offset..offset + length]
                    );
                }
                assert!(snapshot_read(snapshots, &info.token, info.length, 1).is_err());
            };
            for change in [
                "UPDATE assets SET data=zeroblob(length(data))",
                "INSERT OR REPLACE INTO assets VALUES('plan', zeroblob(9000))",
                "DELETE FROM assets",
                "INSERT INTO assets VALUES('other', zeroblob(4000000))",
                "DROP TABLE assets",
            ] {
                database
                    .transaction_with_snapshots(vec![statement(change, vec![])], &snapshots)
                    .unwrap();
                check(&snapshots);
            }
            assert!(
                database
                    .snapshot_blob(&mut snapshots, "assets", "data", 1)
                    .is_err()
            );
            // Closing leaves one unlocked file, with no reader holding back the log.
            snapshots.clear();
            assert!(snapshot_read(&snapshots, &info.token, 0, 1).is_err());
            drop(database);
            assert!(!wal_path(&path).exists());
            std::fs::rename(&path, directory.path().join("moved.db")).unwrap();
        }
    }

    #[test]
    fn open_blob_snapshots_do_not_hold_back_a_large_log() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("project.db");
        let bytes = pattern(MAX_CHUNK_LENGTH as usize * 2 + 7);
        let mut database = with_asset(&path, &bytes);
        let mut snapshots = Snapshots::new();
        let info = database
            .snapshot_blob(&mut snapshots, "assets", "data", 1)
            .unwrap();
        let mut import = |sql: &str| {
            database
                .transaction_with_snapshots(vec![statement(sql, vec![])], &snapshots)
                .unwrap();
            std::fs::metadata(wal_path(&path)).unwrap().len()
        };
        import("DELETE FROM assets");
        assert!(
            import("INSERT INTO assets VALUES('large', randomblob(40 * 1024 * 1024))") > WAL_LIMIT
        );
        // The reader lets go on its own thread, then the next edits reuse the log.
        let start = std::time::Instant::now();
        while import("PRAGMA user_version=2") > WAL_LIMIT {
            assert!(start.elapsed().as_secs() < 30, "The log was never reused");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let read: Vec<u8> = [
            (0, MAX_CHUNK_LENGTH),
            (MAX_CHUNK_LENGTH, MAX_CHUNK_LENGTH),
            (MAX_CHUNK_LENGTH * 2, 7),
        ]
        .into_iter()
        .flat_map(|(offset, length)| {
            snapshot_read(&snapshots, &info.token, offset, length).unwrap()
        })
        .collect();
        assert_eq!(read, bytes);
    }

    #[test]
    fn large_imports_leave_no_checkpoint_to_later_edits() {
        // Megabytes logged behind the open PDF, then imported.
        for (logged, imported) in [(0, 33), (20, 15)] {
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path().join("project.db");
            let bytes = pattern(MAX_CHUNK_LENGTH as usize * 2 + 7);
            let mut database = with_asset(&path, &bytes);
            let mut snapshots = Snapshots::new();
            let open = database
                .snapshot_blob(&mut snapshots, "assets", "data", 1)
                .unwrap();
            let sql = "INSERT INTO assets VALUES('logged', zeroblob(? * 1048576))";
            let log = statement(sql, vec![json!(logged)]);
            database
                .transaction_with_snapshots(vec![log], &snapshots)
                .unwrap();
            let source = directory.path().join("source.pdf");
            std::fs::write(&source, vec![7; imported << 20]).unwrap();
            let source = snapshot_open(&mut snapshots, &source).unwrap();
            let mut import = statement(
                "INSERT INTO assets VALUES('import', zeroblob(?))",
                vec![json!(source.length)],
            );
            import.blob = Some(BlobSource {
                token: source.token,
                table: "assets".into(),
                column: "data".into(),
            });
            database
                .transaction_with_snapshots(vec![import], &snapshots)
                .unwrap();
            // SQLite empties the log only after copying all of it to the main file.
            assert_eq!(std::fs::metadata(wal_path(&path)).unwrap().len(), 0);
            assert_eq!(
                snapshot_read(&snapshots, &open.token, 65530, 20).unwrap(),
                bytes[65530..65550]
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn releasing_a_blob_snapshot_does_not_wait_but_closing_does() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("project.db");
        let mut database = with_asset(&path, &pattern(9000));
        let mut snapshots = Snapshots::new();
        let info = database
            .snapshot_blob(&mut snapshots, "assets", "data", 1)
            .unwrap();
        database
            .transaction_with_snapshots(
                vec![statement("PRAGMA user_version=2", vec![])],
                &snapshots,
            )
            .unwrap();
        // A full checkpoint waits for this writer and keeps the reader's own waiting.
        let writer = Connection::open(&path).unwrap();
        writer.execute_batch("BEGIN IMMEDIATE").unwrap();
        let other = Connection::open(&path).unwrap();
        other
            .busy_timeout(std::time::Duration::from_secs(60))
            .unwrap();
        let checkpoint =
            std::thread::spawn(move || other.execute_batch("PRAGMA wal_checkpoint(FULL)"));
        let probe = Connection::open(&path).unwrap();
        while probe.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |row| row.get(0)) != Ok(1) {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        snapshots.remove(&info.token);
        assert!(database.readers.try_write().is_err());
        writer.execute_batch("ROLLBACK").unwrap();
        checkpoint.join().unwrap().unwrap();
        drop((writer, probe));
        drop(database);
        assert!(!wal_path(&path).exists());
        std::fs::rename(&path, directory.path().join("moved.db")).unwrap();
    }

    #[test]
    fn snapshot_blob_transactions_roundtrip_and_rollback() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("source.bin");
        let bytes: Vec<u8> = (0..COPY_BUFFER_LENGTH * 2 + 7)
            .map(|i| (i % 251) as u8)
            .collect();
        std::fs::write(&path, &bytes).unwrap();
        let mut snapshots = Snapshots::new();
        let info = snapshot_open(&mut snapshots, &path).unwrap();
        let mut database = Database::open(&directory.path().join("project.db"), true).unwrap();
        database
            .transaction(vec![statement(
                "CREATE TABLE items (id INTEGER PRIMARY KEY, data BLOB)",
                vec![],
            )])
            .unwrap();
        let insert = |token: &str, length: u64| Statement {
            sql: "INSERT INTO items(data) VALUES (zeroblob(?))".into(),
            params: vec![json!(length)],
            blob: Some(BlobSource {
                token: token.into(),
                table: "items".into(),
                column: "data".into(),
            }),
        };
        database
            .transaction_with_snapshots(vec![insert(&info.token, info.length)], &snapshots)
            .unwrap();
        assert_eq!(
            database
                .read_blob("items", "data", 1, 0, info.length)
                .unwrap(),
            bytes
        );
        assert_eq!(
            database.read_blob("items", "data", 1, 65530, 20).unwrap(),
            bytes[65530..65550]
        );
        assert!(
            database
                .read_blob("items", "data", 1, info.length, 1)
                .is_err()
        );
        assert!(
            database
                .read_blob("items", "data", 1, 0, MAX_CHUNK_LENGTH + 1)
                .is_err()
        );
        assert!(database.read_blob("items", "data", 999, 0, 1).is_err());
        for failure in [
            insert("missing", info.length),
            insert(&info.token, info.length - 1),
            statement("invalid SQL", vec![]),
        ] {
            assert!(
                database
                    .transaction_with_snapshots(
                        vec![insert(&info.token, info.length), failure],
                        &snapshots
                    )
                    .is_err()
            );
            assert_eq!(
                database
                    .query("SELECT count(*) AS count FROM items", vec![])
                    .unwrap()[0]["count"],
                1
            );
        }
        assert_eq!(
            snapshot_read(&snapshots, &info.token, 1, 3).unwrap(),
            bytes[1..4]
        );
        database
            .transaction_with_snapshots(vec![insert(&info.token, info.length)], &snapshots)
            .unwrap();
        assert_eq!(
            database
                .read_blob("items", "data", 2, 0, info.length)
                .unwrap(),
            bytes
        );
    }

    fn statement(sql: &str, params: Vec<Value>) -> Statement {
        Statement {
            sql: sql.into(),
            params,
            blob: None,
        }
    }

    #[test]
    fn backup_is_independent_and_never_overwrites_a_file() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("source.bluewing");
        let destination = directory.path().join("before-upgrade.bluewing");
        let mut database = Database::open(&source, true).unwrap();
        database
            .transaction(vec![
                statement("CREATE TABLE items (value TEXT)", vec![]),
                statement("INSERT INTO items VALUES ('before')", vec![]),
            ])
            .unwrap();
        database.backup(Some(&destination)).unwrap();
        database
            .transaction(vec![statement("UPDATE items SET value='after'", vec![])])
            .unwrap();
        let backup = Database::open(&destination, false).unwrap();
        assert_eq!(
            backup.query("SELECT value FROM items", vec![]).unwrap()[0]["value"],
            "before"
        );
        assert_eq!(
            database.query("SELECT value FROM items", vec![]).unwrap()[0]["value"],
            "after"
        );
        assert!(database.backup(Some(&destination)).is_err());
        assert!(database.backup(Some(&source)).is_err());
        assert!(Path::new(&database.backup(None).unwrap()).exists());
    }

    type Contents = (Vec<String>, Vec<(i64, String, Vec<u8>)>);

    /// Commits rows and BLOBs in several transactions and leaves a rowid gap in the
    /// app-shaped `assets` table, so renumbered rows would show up in comparisons.
    fn write_sample(database: &mut Database) {
        database
            .transaction(vec![
                statement(
                    "CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT NOT NULL)",
                    vec![],
                ),
                statement(
                    "CREATE TABLE assets (id TEXT PRIMARY KEY, data BLOB NOT NULL)",
                    vec![],
                ),
                statement("INSERT INTO items(value) VALUES ('first')", vec![]),
                statement("PRAGMA user_version=3", vec![]),
            ])
            .unwrap();
        for (id, length) in [
            ("a", 7),
            ("b", COPY_BUFFER_LENGTH * 3 + 7),
            ("c", COPY_BUFFER_LENGTH + 1),
        ] {
            let bytes: Vec<u8> = (0..length)
                .map(|i| ((i * 7 + length) % 251) as u8)
                .collect();
            database
                .transaction(vec![
                    statement(
                        "INSERT INTO assets VALUES (?, ?)",
                        vec![json!(id), json!({"blob": STANDARD.encode(&bytes)})],
                    ),
                    statement(
                        "INSERT INTO items(value) VALUES (?)",
                        vec![json!(format!("asset {id}"))],
                    ),
                ])
                .unwrap();
        }
        database
            .transaction(vec![statement("DELETE FROM assets WHERE id='a'", vec![])])
            .unwrap();
    }

    fn contents(connection: &Connection) -> rusqlite::Result<Contents> {
        let mut statement = connection.prepare("SELECT value FROM items ORDER BY id")?;
        let items: Vec<String> = statement
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let mut statement =
            connection.prepare("SELECT rowid, id, data FROM assets ORDER BY rowid")?;
        let assets: Vec<(i64, String, Vec<u8>)> = statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
            .collect::<rusqlite::Result<_>>()?;
        Ok((items, assets))
    }

    fn durability(connection: &Connection) -> (String, i64, i64) {
        let journal_mode = connection
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        let synchronous = connection
            .query_row("PRAGMA synchronous", [], |row| row.get(0))
            .unwrap();
        let foreign_keys = connection
            .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
            .unwrap();
        (journal_mode, synchronous, foreign_keys)
    }

    fn user_version(connection: &Connection) -> i64 {
        connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap()
    }

    fn wal_path(path: &Path) -> PathBuf {
        let mut wal = path.as_os_str().to_owned();
        wal.push("-wal");
        wal.into()
    }

    /// Copies one file through a shared read handle, as SQLite may hold it open.
    fn copy_alone(source: &Path, directory: &Path) -> PathBuf {
        let target = directory.join(source.file_name().unwrap());
        std::io::copy(
            &mut File::open(source).unwrap(),
            &mut File::create(&target).unwrap(),
        )
        .unwrap();
        target
    }

    #[test]
    fn open_enables_wal_with_normal_sync_and_foreign_keys() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("project.bluewing");
        let database = Database::open(&path, true).unwrap();
        assert_eq!(
            durability(&database.connection),
            (String::from("wal"), 1, 1)
        );
        drop(database);
        let database = Database::open(&path, false).unwrap();
        assert_eq!(
            durability(&database.connection),
            (String::from("wal"), 1, 1)
        );
    }

    #[test]
    fn backup_includes_uncheckpointed_wal_frames_as_one_standalone_file() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("source.bluewing");
        let destination = directory.path().join("backup.bluewing");
        let mut database = Database::open(&source, true).unwrap();
        write_sample(&mut database);
        let expected = contents(&database.connection).unwrap();
        assert_eq!(expected.0.len(), 4);
        assert_eq!(
            expected.1.iter().map(|asset| asset.0).collect::<Vec<_>>(),
            [2, 3]
        );

        // The commits are still WAL frames: the main file alone does not hold them.
        assert!(std::fs::metadata(wal_path(&source)).unwrap().len() > 0);
        let stale_directory = tempfile::tempdir().unwrap();
        let stale = Connection::open_with_flags(
            copy_alone(&source, stale_directory.path()),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        assert_ne!(contents(&stale).ok(), Some(expected.clone()));
        drop(stale);

        database.backup(Some(&destination)).unwrap();
        database
            .transaction(vec![
                statement("INSERT INTO items(value) VALUES ('after backup')", vec![]),
                statement("DELETE FROM assets", vec![]),
            ])
            .unwrap();
        assert!(database.backup(Some(&destination)).is_err());
        assert!(database.backup(Some(&source)).is_err());
        for entry in std::fs::read_dir(directory.path()).unwrap() {
            let name = entry.unwrap().file_name().to_string_lossy().into_owned();
            assert!(
                !name.starts_with(".tmp") && !name.ends_with("-journal"),
                "{name} was left behind"
            );
        }

        let isolated = tempfile::tempdir().unwrap();
        let copy = copy_alone(&destination, isolated.path());
        let connection =
            Connection::open_with_flags(&copy, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert_eq!(durability(&connection).0, "delete");
        assert_eq!(contents(&connection).unwrap(), expected);
        assert_eq!(user_version(&connection), 3);
        let integrity: String = connection
            .query_row("PRAGMA integrity_check", [], |row| row.get(0))
            .unwrap();
        assert_eq!(integrity, "ok");
        drop(connection);
        // Reading the backup needed no -wal or -shm sidecars.
        assert_eq!(std::fs::read_dir(isolated.path()).unwrap().count(), 1);
        let backup = Database::open(&copy, false).unwrap();
        assert_eq!(contents(&backup.connection).unwrap(), expected);
        assert_eq!(user_version(&backup.connection), 3);
    }

    #[test]
    fn closed_database_is_one_portable_file() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("project.bluewing");
        let mut database = Database::open(&path, true).unwrap();
        write_sample(&mut database);
        let expected = contents(&database.connection).unwrap();
        let wal = wal_path(&path);
        assert!(std::fs::metadata(&wal).unwrap().len() > 0);
        drop(database);
        assert!(std::fs::metadata(&wal).map_or(true, |metadata| metadata.len() == 0));

        let isolated = tempfile::tempdir().unwrap();
        let copy = copy_alone(&path, isolated.path());
        let connection =
            Connection::open_with_flags(&copy, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert_eq!(contents(&connection).unwrap(), expected);
        assert_eq!(user_version(&connection), 3);
        drop(connection);
        let database = Database::open(&copy, false).unwrap();
        assert_eq!(contents(&database.connection).unwrap(), expected);
    }

    #[test]
    fn crash_recovers_committed_wal_frames_and_the_writer_lock_holds() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("project.bluewing");
        let mut database = Database::open(&path, true).unwrap();
        write_sample(&mut database);
        let expected = contents(&database.connection).unwrap();
        assert!(Database::open(&path, false).is_err());

        // A crash leaves the main file and the WAL; SQLite rebuilds the -shm index.
        let crashed = tempfile::tempdir().unwrap();
        let copy = copy_alone(&path, crashed.path());
        copy_alone(&wal_path(&path), crashed.path());
        assert!(std::fs::metadata(wal_path(&copy)).unwrap().len() > 0);
        let recovered = Database::open(&copy, false).unwrap();
        assert_eq!(contents(&recovered.connection).unwrap(), expected);
        assert_eq!(user_version(&recovered.connection), 3);
        drop(recovered);

        drop(database);
        let reopened = Database::open(&path, false).unwrap();
        assert_eq!(contents(&reopened.connection).unwrap(), expected);
        assert!(Database::open(&path, false).is_err());
    }

    #[test]
    fn untrusted_sql_cannot_change_durability_pragmas() {
        let directory = tempfile::tempdir().unwrap();
        let mut database =
            Database::open(&directory.path().join("project.bluewing"), true).unwrap();
        database
            .transaction(vec![statement("CREATE TABLE items (value TEXT)", vec![])])
            .unwrap();
        for pragma in [
            "PRAGMA journal_mode=DELETE",
            "PRAGMA journal_mode=OFF",
            "PRAGMA synchronous=OFF",
            "PRAGMA synchronous=FULL",
            "PRAGMA wal_checkpoint(TRUNCATE)",
            "PRAGMA wal_autocheckpoint=0",
            "PRAGMA foreign_keys=OFF",
        ] {
            assert!(database.query(pragma, vec![]).is_err(), "{pragma}");
            assert!(
                database
                    .transaction(vec![
                        statement("INSERT INTO items VALUES ('unsaved')", vec![]),
                        statement(pragma, vec![]),
                    ])
                    .is_err(),
                "{pragma}"
            );
        }
        assert!(
            database
                .query("SELECT * FROM items", vec![])
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            durability(&database.connection),
            (String::from("wal"), 1, 1)
        );
    }

    #[test]
    fn rollback_and_malformed_sql() {
        let directory = tempfile::tempdir().unwrap();
        let mut database = Database::open(&directory.path().join("project.db"), true).unwrap();
        database
            .transaction(vec![statement("CREATE TABLE items (value TEXT)", vec![])])
            .unwrap();
        for bad_sql in [
            "not valid SQL",
            "INSERT INTO items VALUES ('partial'); invalid SQL",
            "COMMIT",
            "ROLLBACK",
            "PRAGMA synchronous=OFF",
        ] {
            assert!(
                database
                    .transaction(vec![
                        statement("INSERT INTO items VALUES ('unsaved')", vec![]),
                        statement(bad_sql, vec![]),
                    ])
                    .is_err()
            );
            assert!(
                database
                    .query("SELECT * FROM items", vec![])
                    .unwrap()
                    .is_empty()
            );
        }
        assert!(database.query("not valid SQL", vec![]).is_err());
        assert!(database.query("SELECT 1; invalid SQL", vec![]).is_err());
        assert!(database.query("SELECT 1; SELECT 2", vec![]).is_err());
        assert_eq!(
            database
                .query("SELECT 1 AS value; -- trailing comment", vec![])
                .unwrap()[0]["value"],
            1
        );
        assert!(
            database
                .query("INSERT INTO items VALUES ('oops') RETURNING *", vec![])
                .is_err()
        );
        assert!(database.query("PRAGMA user_version=2", vec![]).is_err());
    }

    #[test]
    fn readonly_schema_inspection() {
        let directory = tempfile::tempdir().unwrap();
        let mut database = Database::open(&directory.path().join("project.db"), true).unwrap();
        database
            .transaction(vec![
                statement("CREATE TABLE parents (id INTEGER PRIMARY KEY)", vec![]),
                statement(
                    "CREATE TABLE items (parent_id INTEGER REFERENCES parents(id))",
                    vec![],
                ),
                statement("CREATE INDEX items_parent ON items(parent_id)", vec![]),
            ])
            .unwrap();
        for pragma in [
            "table_info(items)",
            "table_xinfo(items)",
            "index_info(items_parent)",
            "index_list(items)",
            "foreign_key_list(items)",
        ] {
            assert!(
                !database
                    .query(&format!("PRAGMA {pragma}"), vec![])
                    .unwrap()
                    .is_empty()
            );
        }
        assert_eq!(
            database.query("PRAGMA table_info(items)", vec![]).unwrap()[0]["name"],
            "parent_id"
        );
        assert!(database.query("PRAGMA foreign_keys=OFF", vec![]).is_err());
    }

    #[test]
    fn exclusive_connection_and_create_new() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("project.db");
        assert!(Database::open(&path, false).is_err());
        let database = Database::open(&path, true).unwrap();
        assert!(Database::open(&path, false).is_err());
        assert!(Database::open(&path, true).is_err());
        drop(database);
        assert!(Database::open(&path, false).is_ok());
        assert!(Database::open(&path, true).is_err());
    }

    #[test]
    fn blobs_and_values_survive_reopen() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("project.db");
        let mut database = Database::open(&path, true).unwrap();
        database.transaction(vec![
            statement("CREATE TABLE items (bytes BLOB, text TEXT, number REAL, flag INTEGER, empty TEXT)", vec![]),
            statement("INSERT INTO items VALUES (?, ?, ?, ?, ?)", vec![json!({"blob":"AP+A"}), json!("hello"), json!(1.5), json!(true), Value::Null]),
            statement("PRAGMA user_version=1", vec![]),
        ]).unwrap();
        drop(database);
        let database = Database::open(&path, false).unwrap();
        let rows = database.query("SELECT * FROM items", vec![]).unwrap();
        assert_eq!(
            rows[0],
            json!({"bytes":{"blob":"AP+A"},"text":"hello","number":1.5,"flag":1,"empty":null})
                .as_object()
                .unwrap()
                .clone()
        );
        assert_eq!(
            database.query("PRAGMA user_version", vec![]).unwrap()[0]["user_version"],
            1
        );
        assert!(
            database
                .query("SELECT ?", vec![json!({"blob":"!"})])
                .is_err()
        );
    }

    #[test]
    fn atomic_write_replaces_complete_file() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("export.bin");
        atomic_write(&path, b"old contents").unwrap();
        atomic_write(&path, &[0, 255, 128]).unwrap();
        assert_eq!(
            read_file(&path).unwrap(),
            json!({"name":"export.bin","data":"AP+A"})
        );
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
        assert!(atomic_write(&directory.path().join("missing/file"), b"x").is_err());
        assert_eq!(std::fs::read(&path).unwrap(), [0, 255, 128]);
    }
}
