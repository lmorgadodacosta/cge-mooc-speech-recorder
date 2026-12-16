import hmac
import io
import wave
import json
import os
import secrets
import sqlite3
import uuid
from contextlib import closing, contextmanager
from pathlib import Path

from better_profanity import profanity
from flask import Flask, abort, jsonify, request, send_from_directory, url_for
from werkzeug.utils import secure_filename

app = Flask(__name__)
ROOT = Path(__file__).resolve().parent
app.config.update(
    UPLOAD_FOLDER=str(ROOT / "files"),
    DATABASE=str(ROOT / "files" / "recorder.sqlite3"),
    MAX_CONTENT_LENGTH= 50 * 1024 * 1024,  # Per upload (50Mb), must allow a 3-minute PCM WAV passage.
    RECORDER_KEY=os.environ.get("RECORDER_KEY", "changeme"),
)

# WORDS = "pit pet pat put putt pot bee bay buy boy boot boat bout beer bear bird bard board city seedy hat dance daft half father farther pull pool pole Paul doll cot caught fir fern fur fair nose knows plate weight poor pour pore paw tide tied pause paws meet meat mate".split()
WORDS = [
    "pit", "pet", "pat", "put", "putt", "pot", "bee", "bay", "buy", "boy",
    "boot", "boat", "bout", "beer", "bear", "bird", "bard", "board", "city", "seedy",
    "hat", "dance", "daft", "half", "father", "farther", "pull", "pool", "pole", "Paul",
    "doll", "cot", "caught", "fir", "fern", "fur", "fair", "nose", "knows", "plate",
    "weight", "poor", "pour", "pore", "paw", "tide", "tied", "pause", "paws", "meet",
    "meat", "mate"
]

AUDIO_TYPES = {"audio/wav": "wav", "audio/wave": "wav", "audio/x-wav": "wav"}


@contextmanager
def database():
    Path(app.config["DATABASE"]).parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(app.config["DATABASE"], timeout=20)) as db, db:
        db.row_factory = sqlite3.Row
        db.executescript("""
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY, edit_token TEXT NOT NULL, published INTEGER NOT NULL DEFAULT 0,
                words_json TEXT, published_at TEXT
            );
            CREATE TABLE IF NOT EXISTS recordings (
                session_id TEXT NOT NULL, word_index INTEGER NOT NULL,
                filename TEXT NOT NULL, mime TEXT NOT NULL, metadata_json TEXT,
                PRIMARY KEY (session_id, word_index)
            );
            CREATE TABLE IF NOT EXISTS recording_takes (
                id INTEGER PRIMARY KEY,
                session_id TEXT NOT NULL, word_index INTEGER NOT NULL,
                filename TEXT NOT NULL, mime TEXT NOT NULL, metadata_json TEXT,
                created_at TEXT,
                UNIQUE (session_id, filename)
            );
            CREATE INDEX IF NOT EXISTS recording_takes_by_word
                ON recording_takes (session_id, word_index, id);
            CREATE TABLE IF NOT EXISTS reviews (
                id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, word_index INTEGER NOT NULL,
                intelligible INTEGER NOT NULL, comment TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS passage_reviews (
                id INTEGER PRIMARY KEY, session_id TEXT NOT NULL,
                rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 7),
                comment TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
        """)
        # Older databases did not store the exercise list.
        columns = {row["name"] for row in db.execute("PRAGMA table_info(sessions)")}
        if "words_json" not in columns:
            try:
                db.execute("ALTER TABLE sessions ADD COLUMN words_json TEXT")
            except sqlite3.OperationalError:
                if "words_json" not in {row["name"] for row in db.execute("PRAGMA table_info(sessions)")}:
                    raise
        if "published_at" not in columns:
            try:
                db.execute("ALTER TABLE sessions ADD COLUMN published_at TEXT")
            except sqlite3.OperationalError:
                if "published_at" not in {row["name"] for row in db.execute("PRAGMA table_info(sessions)")}:
                    raise
        db.execute("CREATE INDEX IF NOT EXISTS sessions_recent_publications ON sessions (published, published_at)")
        recording_columns = {row["name"] for row in db.execute("PRAGMA table_info(recordings)")}
        if "metadata_json" not in recording_columns:
            try:
                db.execute("ALTER TABLE recordings ADD COLUMN metadata_json TEXT")
            except sqlite3.OperationalError:
                if "metadata_json" not in {row["name"] for row in db.execute("PRAGMA table_info(recordings)")}:
                    raise
        db.execute("UPDATE sessions SET words_json = ? WHERE words_json IS NULL", (json.dumps(WORDS),))
        # Preserve the existing latest recording once when upgrading.
        # Its original upload time was not recorded, so leave that timestamp unknown.
        db.execute("""
            INSERT OR IGNORE INTO recording_takes
                (session_id, word_index, filename, mime, metadata_json, created_at)
            SELECT session_id, word_index, filename, mime, metadata_json, NULL FROM recordings
        """)
        db.commit()
        yield db


def recorder_access():
    if not hmac.compare_digest(request.args.get("key", ""), app.config["RECORDER_KEY"]):
        abort(403, description="A valid exercise link is required.")


def session_access(db, session_id, edit=False):
    session = db.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
    if session is None:
        abort(404)
    owner = hmac.compare_digest(request.headers.get("X-Edit-Token", ""), session["edit_token"])
    if edit and not owner:
        abort(403)
    if not edit and not owner and not session["published"]:
        abort(404)
    return session


@app.errorhandler(400)
@app.errorhandler(403)
@app.errorhandler(404)
@app.errorhandler(409)
@app.errorhandler(413)
@app.errorhandler(415)
def api_error(error):
    return jsonify(error=error.description), error.code


@app.get("/")
def root():
    recorder_access()
    return app.send_static_file("index.html")


@app.get("/review/<session_id>")
def review_page(session_id):
    with database() as db:
        session_access(db, session_id)
    return app.send_static_file("review.html")


@app.post("/api/sessions")
def create_session():
    recorder_access()
    if not isinstance(WORDS, list) or not WORDS or any(not isinstance(word, str) or not word.strip() for word in WORDS):
        abort(400, description="Configure WORDS as a non-empty list of non-empty strings.")
    session_id, token = uuid.uuid4().hex, secrets.token_urlsafe(32)
    with database() as db:
        db.execute("INSERT INTO sessions (id, edit_token, words_json) VALUES (?, ?, ?)", (session_id, token, json.dumps(WORDS)))
    return jsonify(id=session_id, edit_token=token), 201


def display_review(row):
    """Filter comments on read, preserving original submissions in the database."""
    review = dict(row)
    hidden = profanity.contains_profanity(review["comment"])
    review["comment_hidden"] = hidden
    if hidden:
        review["comment"] = ""
    return review


@app.get("/api/sessions/<session_id>")
def get_session(session_id):
    with database() as db:
        session = session_access(db, session_id)
        recordings = db.execute(
            "SELECT word_index, filename, metadata_json FROM recordings WHERE session_id = ?", (session_id,)
        ).fetchall()
        reviews = db.execute(
            "SELECT word_index, intelligible, comment, created_at FROM reviews WHERE session_id = ? ORDER BY id",
            (session_id,),
        ).fetchall()
        passage_reviews = db.execute(
            "SELECT rating, comment, created_at FROM passage_reviews WHERE session_id = ? ORDER BY id",
            (session_id,),
        ).fetchall()
    return jsonify(
        id=session_id, words=json.loads(session["words_json"]), published=bool(session["published"]),
        review_url=url_for("review_page", session_id=session_id),
        recordings={str(row["word_index"]): url_for("session_audio", session_id=session_id, word_index=row["word_index"]) for row in recordings},
        recording_metadata={str(row["word_index"]): json.loads(row["metadata_json"]) if row["metadata_json"] else None for row in recordings},
        reviews=[display_review(row) for row in reviews],
        passage_reviews=[display_review(row) for row in passage_reviews],
    )


def validate_pcm_wav(content, max_seconds):
    try:
        with wave.open(io.BytesIO(content), "rb") as audio:
            channels, width, rate, frames = audio.getnchannels(), audio.getsampwidth(), audio.getframerate(), audio.getnframes()
            if audio.getcomptype() != "NONE" or channels != 1 or width != 2:
                abort(415, description="Upload an uncompressed mono 16-bit PCM WAV recording.")
            if not 8000 <= rate <= 192000 or not frames or frames > rate * max_seconds:
                abort(400, description=f"Recording must contain audio and be at most {max_seconds} seconds.")
            if len(audio.readframes(frames + 1)) != frames * channels * width:
                abort(400, description="The WAV recording is incomplete.")
    except (wave.Error, EOFError, ValueError):
        abort(400, description="Invalid PCM WAV recording.")
    return {"sample_rate": rate, "channels": channels, "bits_per_sample": width * 8,
            "frames": frames, "duration_seconds": frames / rate, "encoding": "PCM"}


@app.post("/api/sessions/<session_id>/recordings/<int:word_index>")
def save_word(session_id, word_index):
    audio = request.files.get("file")
    if audio is None or not audio.filename:
        abort(400, description="An audio file is required.")
    mime = audio.mimetype
    if mime not in AUDIO_TYPES:
        abort(415, description="Unsupported audio format.")
    content = audio.read()
    if not content:
        abort(400, description="The recording is empty.")
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        session = session_access(db, session_id, edit=True)
        words = json.loads(session["words_json"])
        if not 0 <= word_index <= len(words):  # The passage follows the last word.
            abort(400, description="Unknown word.")
        if session["published"]:
            abort(409, description="Shared recordings cannot be changed. Start a new exercise.")
        metadata = validate_pcm_wav(content, 300 if word_index == len(words) else 30)
        raw_capture = request.form.get("capture_metadata", "{}")
        if len(raw_capture) > 4096:
            abort(400, description="Capture metadata is too large.")
        try:
            capture = json.loads(raw_capture)
        except (ValueError, TypeError):
            abort(400, description="Invalid capture metadata.")
        if not isinstance(capture, dict):
            abort(400, description="Invalid capture metadata.")
        # Browser settings are self-reported; WAV characteristics are independently verified.
        metadata["client_capture"] = capture
        mime = "audio/wav"
        folder = Path(app.config["UPLOAD_FOLDER"]) / session_id
        folder.mkdir(parents=True, exist_ok=True)
        label = (secure_filename(words[word_index].lower()) or "word") if word_index < len(words) else "passage"
        filename = f"{word_index + 1:02d}-{label}-{uuid.uuid4().hex}.{AUDIO_TYPES[mime]}"
        destination = folder / filename
        try:
            destination.write_bytes(content)
            db.execute("""
                INSERT INTO recording_takes
                    (session_id, word_index, filename, mime, metadata_json, created_at)
                VALUES (?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
            """, (session_id, word_index, filename, mime, json.dumps(metadata)))
            db.execute("INSERT OR REPLACE INTO recordings (session_id, word_index, filename, mime, metadata_json) VALUES (?, ?, ?, ?, ?)",
                       (session_id, word_index, filename, mime, json.dumps(metadata)))
            # Commit history and the latest-take selection together before reporting success.
            db.commit()
        except Exception:
            destination.unlink(missing_ok=True)
            raise
    return jsonify(saved=True), 201


@app.post("/api/sessions/<session_id>/publish")
def publish(session_id):
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        session = session_access(db, session_id, edit=True)
        word_count = len(json.loads(session["words_json"]))
        available = db.execute(
            "SELECT 1 FROM recordings WHERE session_id = ? AND word_index BETWEEN 0 AND ? LIMIT 1",
            (session_id, word_count),
        ).fetchone()
        if available is None:
            abort(409, description="Save at least one word or the reading passage before sharing.")
        if not session["published"]:
            db.execute("""
                UPDATE sessions SET published = 1, published_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                WHERE id = ?
            """, (session_id,))
    return jsonify(review_url=url_for("review_page", session_id=session_id))


@app.get("/api/sessions/<session_id>/next-review")
def next_review(session_id):
    with database() as db:
        current = session_access(db, session_id)
        if not current["published"]:
            abort(404)
        # Limit the pool before excluding the current exercise.
        candidates = db.execute("""
            SELECT id FROM (
                SELECT s.id, s.published_at, s.rowid AS creation_order
                FROM sessions AS s
                WHERE s.published = 1
                  AND EXISTS (SELECT 1 FROM recordings AS r WHERE r.session_id = s.id)
                ORDER BY s.published_at DESC, s.rowid DESC
                LIMIT 100
            ) WHERE id != ?
        """, (session_id,)).fetchall()
    selected = secrets.choice(candidates)["id"] if candidates else None
    response = jsonify(review_url=url_for("review_page", session_id=selected) if selected else None)
    response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/api/sessions/<session_id>/audio/<int:word_index>")
def session_audio(session_id, word_index):
    with database() as db:
        session = db.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        if session is None:
            abort(404)
        # Native audio controls pass the owner's token in the query for draft playback.
        token = request.args.get("token", "")
        if not session["published"] and not hmac.compare_digest(token, session["edit_token"]):
            abort(404)
        row = db.execute("SELECT filename, mime FROM recordings WHERE session_id = ? AND word_index = ?", (session_id, word_index)).fetchone()
        if row is None:
            abort(404)
    response = send_from_directory(Path(app.config["UPLOAD_FOLDER"]) / session_id, row["filename"], mimetype=row["mime"])
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["Referrer-Policy"] = "no-referrer"
    return response


@app.post("/api/sessions/<session_id>/reviews/<int:word_index>")
def save_review(session_id, word_index):
    data = request.get_json(silent=True)
    if not isinstance(data, dict) or type(data.get("intelligible")) is not bool:
        abort(400, description="Choose whether the word is intelligible.")
    comment = data.get("comment", "")
    if not isinstance(comment, str) or len(comment) > 2000:
        abort(400, description="Comments must be at most 2000 characters.")
    with database() as db:
        session = session_access(db, session_id)
        word_count = len(json.loads(session["words_json"]))
        row = db.execute("SELECT 1 FROM recordings WHERE session_id = ? AND word_index = ? AND word_index < ?", (session_id, word_index, word_count)).fetchone()
        if row is None:
            abort(404)
        db.execute("INSERT INTO reviews (session_id, word_index, intelligible, comment) VALUES (?, ?, ?, ?)",
                   (session_id, word_index, int(data["intelligible"]), comment.strip()))
    return jsonify(saved=True), 201


@app.post("/api/sessions/<session_id>/passage-reviews")
def save_passage_review(session_id):
    data = request.get_json(silent=True)
    if not isinstance(data, dict) or type(data.get("rating")) is not int or not 1 <= data["rating"] <= 7:
        abort(400, description="Choose a whole-number passage rating from 1 to 7.")
    comment = data.get("comment", "")
    if not isinstance(comment, str) or len(comment) > 2000:
        abort(400, description="Comments must be at most 2000 characters.")
    with database() as db:
        session_access(db, session_id)
        session = db.execute("SELECT words_json, published FROM sessions WHERE id = ?", (session_id,)).fetchone()
        passage_index = len(json.loads(session["words_json"]))
        if not session["published"] or db.execute(
            "SELECT 1 FROM recordings WHERE session_id = ? AND word_index = ?", (session_id, passage_index)
        ).fetchone() is None:
            abort(404)
        db.execute("INSERT INTO passage_reviews (session_id, rating, comment) VALUES (?, ?, ?)",
                   (session_id, data["rating"], comment.strip()))
    return jsonify(saved=True), 201


@app.get("/uploads/<path:filename>")
def download(filename):
    # Keep previously shared standalone recordings accessible, but never expose session data.
    if "/" in filename or Path(filename).suffix.lower() not in {".ogg", ".mp3", ".webm", ".m4a", ".wav"}:
        abort(404)
    return send_from_directory(app.config["UPLOAD_FOLDER"], filename)


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=9010)








