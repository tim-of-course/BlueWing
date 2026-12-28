"""Save current .bluewing files, check an export offline or recover a shared library.

Uses Python 3.11 SQLite streaming and the app's record serializer through Bun.
Only a local key file is accepted. No credential is copied into the export.
"""
import argparse
from contextlib import closing
from datetime import datetime, timezone
import hashlib
from http.client import HTTPConnection, HTTPSConnection, HTTPException
import json
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time
from urllib.parse import quote, unquote, urlsplit
from uuid import UUID


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def save(path, value):
    with path.open("x", encoding="utf-8") as f:
        json.dump(value, f, ensure_ascii=False, indent=2)
        f.write("\n")


class Session:
    def __init__(self, origin):
        url = urlsplit(origin)
        if not url.hostname or url.username is not None or url.path not in ("", "/") or url.query or url.fragment:
            raise ValueError("Pass a Bluewing origin without credentials or a path")
        if url.scheme == "https":
            self.connection = HTTPSConnection(url.hostname, url.port, timeout=90)
        elif url.scheme == "http" and url.hostname in ("127.0.0.1", "localhost"):
            self.connection = HTTPConnection(url.hostname, url.port, timeout=90)
        else:
            raise ValueError("Use HTTPS for a hosted deployment")
        self.headers = {"Origin": origin.rstrip("/"), "X-Bluewing-Api": "1", "Content-Type": "application/json"}

    def request(self, route, data=None, method=None):
        # http.client has no redirect handler. Never forward this cookie.
        for attempt in range(3):
            self.connection.request(method or ("GET" if data is None else "POST"), "/api/" + route,
                                    None if data is None else json.dumps(data).encode(), self.headers)
            response = self.connection.getresponse()
            if response.status == 200:
                return response
            response.read()
            if data is not None or attempt == 2 or response.status not in (429, 502, 503, 504):
                raise ValueError(f"Bluewing returned HTTP {response.status} for {route.split('/')[0]}")
            retry = response.getheader("Retry-After", "")
            wait = min(int(retry), 120) if retry.isdigit() else 60
            time.sleep(wait if response.status == 429 else 2 ** attempt)

    def sign_in(self, key_file):
        key = key_file.read_text(encoding="utf-8").strip()
        if not re.fullmatch(r"bwl_[a-zA-Z0-9_-]+", key):
            raise ValueError("Expected an organization sign-in key file")
        response = self.request("login", {"key": key})
        user = json.load(response)
        self.headers["Cookie"] = response.getheader("Set-Cookie", "").split(";")[0]
        if user["role"] != "owner":
            raise ValueError("Use an owner key to export organization data")
        return user

    def close(self):
        try:
            if "Cookie" in self.headers:
                self.connection.close()
                self.request("logout", {}).read()
        finally:
            self.connection.close()


def write_source(db, session, project_id, asset_id):
    response = session.request("projects/" + project_id + "/assets/" + quote(asset_id, safe=""))
    length = int(response.getheader("Content-Length", "0"))
    if not 0 < length <= 768 * 1024 * 1024:
        raise ValueError("Missing or unsupported PDF size")
    filename = response.getheader("Content-Disposition", "").partition("filename*=UTF-8''")[2]
    row = db.execute("INSERT INTO assets(id,name,data) VALUES(?,?,zeroblob(?))",
                     (asset_id, unquote(filename) if filename else asset_id + ".pdf", length))
    with db.blobopen("assets", "data", row.lastrowid) as stream:
        while chunk := response.read(1024 * 1024):
            stream.write(chunk)
        if stream.tell() != length:
            raise ValueError("Incomplete source PDF")


def write_project(session, target, project_id):
    snapshot = json.load(session.request("projects/" + project_id))["snapshot"]
    if snapshot["id"] != project_id:
        raise ValueError("Project ID mismatch")
    converter = Path(__file__).with_name("archive-records.mjs")
    result = subprocess.run(["bun", str(converter)], check=True, stdout=subprocess.PIPE,
                            input=json.dumps(snapshot, ensure_ascii=False).encode())
    contents = json.loads(result.stdout)
    title = re.sub(r"[^a-zA-Z0-9_. -]", "-", snapshot["name"])[:45].strip(" .")
    path = target / f"Project {title} - {project_id}.bluewing"
    pending = path.with_suffix(".partial")
    with closing(sqlite3.connect(pending)) as db:
        with db:
            db.execute("BEGIN")
            for statement in contents["schema"]:
                db.execute(statement)
            db.execute("INSERT INTO project(slot,id,name,revision,format_version) VALUES(1,?,?,?,?)",
                       contents["header"])
            db.executemany("INSERT INTO records(collection,id,data) VALUES(?,?,?)", contents["records"])
            for asset_id in contents["assets"]:
                write_source(db, session, project_id, asset_id)
        if db.execute("PRAGMA quick_check").fetchone() != ("ok",):
            raise ValueError("SQLite verification failed")
    pending.rename(path)
    return {"file": path.name, "id": project_id, "revision": snapshot["revision"],
            "pdfs": len(contents["assets"]), "sha256": digest(path)}


def export(args):
    session = Session(args.origin)
    try:
        owner = session.sign_in(args.key_file)
        projects = json.load(session.request("account"))["projects"]
        requested = {str(i) for i in args.project}
        ids = [str(UUID(p["id"])) for p in projects if not requested or p["id"] in requested]
        if requested and requested != set(ids):
            raise ValueError("Selected project not found in this organization")
        target = args.directory
        target.mkdir(mode=0o700, parents=True, exist_ok=False)
        library = target / "library.json"
        shared = json.load(session.request("library"))
        save(library, shared)
        skills = []
        for skill in json.load(session.request("skills")):
            # The server allows lowercase letters, numbers and hyphens only.
            if not re.fullmatch(r"[a-z0-9-]{1,64}", skill["name"]):
                raise ValueError("Unexpected skill name")
            saved = json.load(session.request("skills/" + skill["name"]))
            path = target / f"skill-{saved['name']}.SKILL.md"
            description = json.dumps(saved["description"], ensure_ascii=False)
            path.write_text(f"---\nname: {saved['name']}\ndescription: {description}\n---\n\n{saved['content']}\n",
                            encoding="utf-8", newline="\n")
            skills.append({"file": path.name, "revision": saved["revision"], "sha256": digest(path)})
        files = []
        for project_id in ids:
            files.append(write_project(session, target, project_id))
            print(f"Verified {len(files)} of {len(ids)} saved estimates.", flush=True)
        save(target / "manifest.json", {
            "organization": owner["orgId"], "completed": datetime.now(timezone.utc).isoformat(),
            "selection": "selected" if requested else "all",
            "projects": files, "library": {"file": library.name, "revision": shared["revision"],
                                             "sha256": digest(library)},
            "skills": skills,
        })
    finally:
        session.close()


def read_manifest(target):
    manifest = json.loads((target / "manifest.json").read_text(encoding="utf-8"))
    if manifest["library"]["file"] != "library.json" or not isinstance(manifest["projects"], list):
        raise ValueError("Unexpected archive format")
    return manifest


def verify(target):
    manifest = read_manifest(target)
    for item in [manifest["library"], *manifest.get("skills", []), *manifest["projects"]]:
        name = item["file"]
        if not name or name != Path(name).name or ":" in name:
            raise ValueError("Invalid archive path")
        path = target / name
        if path.is_symlink() or not path.is_file() or digest(path) != item["sha256"]:
            raise ValueError("The export contains a missing or changed file")
    print(f"Verified the library, {len(manifest.get('skills', []))} skills and {len(manifest['projects'])} saved estimates.")


def restore_library(args):
    manifest = read_manifest(args.directory)
    path = args.directory / "library.json"
    if path.is_symlink():
        raise ValueError("The saved library cannot be a link")
    contents = path.read_bytes()
    if hashlib.sha256(contents).hexdigest() != manifest["library"]["sha256"]:
        raise ValueError("The saved library has changed")
    saved = json.loads(contents)
    session = Session(args.origin)
    try:
        owner = session.sign_in(args.key_file)
        if owner["orgId"] != manifest["organization"]:
            raise ValueError("The library belongs to a different organization")
        current = json.load(session.request("library"))
        revision = current["revision"]
        print(f"Current library revision {revision}. Saved revision {saved['revision']}.")
        if args.expect_revision is None:
            print("Read only. To replace the library, pass --expect-revision with its current revision.")
            return
        if revision != args.expect_revision:
            raise ValueError("Current library revision differs from --expect-revision")
        # Keep a separate recovery file, even if the write times out.
        previous = args.directory / f"library-before-r{revision}.json"
        save(previous, current)
        saved["revision"] = revision + 1
        session.request("library", saved, method="PUT").read()
        if json.load(session.request("library")) != saved:
            raise ValueError("Library changed during verification. Check the live library before retrying.")
        print(f"Verified revision {revision + 1}. Previous library saved as {previous.name}.")
    finally:
        session.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="command", required=True)
    backup = actions.add_parser("export")
    restore = actions.add_parser("restore-library")
    for command in (backup, restore):
        command.add_argument("directory", type=Path)
        command.add_argument("--origin", required=True)
        command.add_argument("--key-file", required=True, type=Path)
    restore.add_argument("--expect-revision", type=int)
    backup.add_argument("--project", action="append", default=[], type=UUID)
    actions.add_parser("verify").add_argument("directory", type=Path)
    args = parser.parse_args()
    try:
        if args.command == "export":
            export(args)
        if args.command == "restore-library":
            restore_library(args)
        else:
            verify(args.directory)
    except (OSError, ValueError, KeyError, TypeError, HTTPException, sqlite3.Error, subprocess.SubprocessError) as error:
        sys.exit(f"Archive check failed: {error}")
