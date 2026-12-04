"""Image Content Extractor: a local-only desktop OCR application."""

from __future__ import annotations

import json
import logging
import os
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime
from logging.handlers import RotatingFileHandler
from pathlib import Path

# Add project-local packages before importing Pillow. The launcher uses this
# folder so startup does not depend on packages installed in global Python.
LOCAL_PACKAGES = Path(__file__).resolve().parent / ".venv" / "Lib" / "site-packages"
if LOCAL_PACKAGES.is_dir():
    sys.path.insert(0, str(LOCAL_PACKAGES))

import tkinter as tk
from tkinter import filedialog, messagebox, ttk

try:
    from PIL import Image, ImageOps, ImageTk
except ImportError:
    Image = ImageOps = ImageTk = None


APP_NAME = "Image Content Extractor"
APP_VERSION = "1.0.0"
SUPPORTED_EXTENSIONS = {
    ".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp", ".webp", ".gif", ".pbm", ".pgm", ".ppm"
}
MAX_IMAGE_PIXELS = 60_000_000
OCR_TIMEOUT_SECONDS = 300


def app_data_dir() -> Path:
    base = os.environ.get("LOCALAPPDATA") or os.environ.get("XDG_CONFIG_HOME")
    candidates = []
    if base:
        candidates.append(Path(base) / "ImageContentExtractor")
    else:
        candidates.append(Path.home() / ".config" / "ImageContentExtractor")
    candidates.extend([
        Path(__file__).resolve().parent / ".local_data",
        Path(tempfile.gettempdir()) / "ImageContentExtractor",
    ])
    for folder in candidates:
        probe = folder / f".write-check-{os.getpid()}"
        try:
            folder.mkdir(parents=True, exist_ok=True)
            with probe.open("w", encoding="utf-8"):
                pass
            probe.unlink(missing_ok=True)
            return folder
        except OSError:
            try:
                probe.unlink(missing_ok=True)
            except OSError:
                pass
            continue
    raise OSError("Could not create a writable settings and log folder.")


DATA_DIR = app_data_dir()
SETTINGS_PATH = DATA_DIR / "settings.json"
LOG_PATH = DATA_DIR / "app.log"

logger = logging.getLogger("image_content_extractor")
logger.setLevel(logging.INFO)
handler = RotatingFileHandler(LOG_PATH, maxBytes=1_000_000, backupCount=3, encoding="utf-8")
handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
logger.addHandler(handler)


def load_settings() -> dict:
    try:
        data = json.loads(SETTINGS_PATH.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def save_settings(data: dict) -> None:
    try:
        SETTINGS_PATH.write_text(json.dumps(data, indent=2), encoding="utf-8")
    except OSError:
        logger.exception("Could not save application settings")


def find_tesseract(configured: str = "") -> str | None:
    candidates: list[Path] = []
    if configured:
        candidates.append(Path(configured).expanduser())
    env_path = os.environ.get("TESSERACT_CMD")
    if env_path:
        candidates.append(Path(env_path).expanduser())
    found = shutil.which("tesseract")
    if found:
        candidates.append(Path(found))

    if os.name == "nt":
        candidates.extend([
            Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Tesseract-OCR" / "tesseract.exe",
            Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")) / "Tesseract-OCR" / "tesseract.exe",
        ])

    roots = [Path(__file__).resolve().parent / "vendor" / "tesseract"]
    if getattr(sys, "frozen", False):
        roots.extend([Path(sys.executable).resolve().parent / "tesseract", Path(getattr(sys, "_MEIPASS", "")) / "tesseract"])
    for root in roots:
        candidates.append(root / ("tesseract.exe" if os.name == "nt" else "tesseract"))

    for candidate in candidates:
        try:
            if candidate.is_file():
                return str(candidate.resolve())
        except OSError:
            continue
    return None


def available_languages(executable: str) -> list[str]:
    result = subprocess.run(
        [executable, "--list-langs"], capture_output=True, text=True,
        encoding="utf-8", errors="replace", timeout=15,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    if result.returncode != 0:
        raise RuntimeError((result.stderr or result.stdout).strip() or "Tesseract could not list languages.")
    return [line.strip() for line in result.stdout.splitlines()[1:] if line.strip()]


def powershell_executable() -> str | None:
    return shutil.which("powershell.exe") or shutil.which("powershell")


def available_windows_languages() -> list[str]:
    powershell = powershell_executable()
    script = Path(__file__).resolve().with_name("windows_ocr.ps1")
    if os.name != "nt" or not powershell or not script.is_file():
        return []
    result = subprocess.run(
        [powershell, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", str(script), "-ListLanguages"],
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=20,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    if result.returncode != 0:
        raise RuntimeError((result.stderr or result.stdout).strip() or "Windows OCR is unavailable.")
    languages = json.loads(result.stdout.strip())
    return [languages] if isinstance(languages, str) else list(languages)


def run_windows_ocr(image_path: Path, language: str, cancel: threading.Event, process_changed=None) -> str:
    powershell = powershell_executable()
    script = Path(__file__).resolve().with_name("windows_ocr.ps1")
    if not powershell or not script.is_file():
        raise RuntimeError("The Windows OCR helper is missing.")
    command = [
        powershell, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", str(script),
        "-ImagePath", str(image_path), "-Language", language,
    ]
    try:
        process = subprocess.Popen(
            command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except OSError as exc:
        raise RuntimeError(f"Could not start Windows OCR: {exc}") from exc
    if process_changed:
        process_changed(process)
    started = time.monotonic()
    try:
        while process.poll() is None:
            if cancel.is_set():
                try:
                    process.terminate()
                except OSError:
                    pass
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    process.kill()
                raise InterruptedError("Cancelled")
            if time.monotonic() - started > OCR_TIMEOUT_SECONDS:
                process.kill()
                process.communicate()
                raise TimeoutError(f"OCR exceeded the {OCR_TIMEOUT_SECONDS // 60}-minute time limit.")
            time.sleep(0.08)
        stdout, stderr = process.communicate()
    finally:
        if process_changed:
            process_changed(None)
    if process.returncode != 0:
        detail = (stderr or stdout).strip()
        raise RuntimeError(detail or f"Windows OCR exited with code {process.returncode}.")
    try:
        extracted = json.loads(stdout.strip())
    except json.JSONDecodeError as exc:
        raise RuntimeError("Windows OCR returned an invalid response.") from exc
    if not isinstance(extracted, str):
        raise RuntimeError("Windows OCR returned an unexpected response.")
    return extracted.strip()


def normalized_input(path: Path, enhance: bool, temp_dir: Path) -> list[Path]:
    """Prepare a safe, orientation-correct image for OCR; preserve TIFF pages."""
    if Image is None:
        raise RuntimeError("Pillow is missing. Install the application dependencies first.")
    prepared: list[Path] = []
    try:
        with Image.open(path) as source:
            width, height = source.size
            if width <= 0 or height <= 0 or width * height > MAX_IMAGE_PIXELS:
                raise ValueError(f"Image dimensions are too large to process ({width:,} × {height:,}).")
            frames = getattr(source, "n_frames", 1) if path.suffix.lower() in {".tif", ".tiff"} else 1
            for frame_index in range(frames):
                source.seek(frame_index)
                image = ImageOps.exif_transpose(source.copy())
                if enhance:
                    image = ImageOps.grayscale(image)
                    image = ImageOps.autocontrast(image)
                    short_side = min(image.size)
                    if short_side < 1200:
                        requested_factor = max(1, (1200 + short_side - 1) // short_side)
                        pixel_budget_factor = max(1, int((MAX_IMAGE_PIXELS / (image.width * image.height)) ** 0.5))
                        factor = min(3, requested_factor, pixel_budget_factor)
                        if factor > 1:
                            image = image.resize((image.width * factor, image.height * factor), Image.Resampling.LANCZOS)
                elif image.mode not in ("RGB", "L"):
                    image = image.convert("RGB")
                output = temp_dir / f"page_{frame_index + 1}.png"
                image.save(output, format="PNG", optimize=False)
                prepared.append(output)
    except (OSError, Image.DecompressionBombError) as exc:
        raise ValueError(f"Could not read this image: {exc}") from exc
    return prepared


def run_tesseract(executable: str, image_path: Path, language: str, psm: str, cancel: threading.Event, process_changed=None) -> str:
    command = [executable, str(image_path), "stdout", "-l", language, "--oem", "1", "--psm", psm]
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        process = subprocess.Popen(
            command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace", creationflags=flags,
        )
    except OSError as exc:
        raise RuntimeError(f"Could not start Tesseract: {exc}") from exc
    if process_changed:
        process_changed(process)

    started = time.monotonic()
    try:
        while process.poll() is None:
            if cancel.is_set():
                try:
                    process.terminate()
                except OSError:
                    pass
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    process.kill()
                raise InterruptedError("Cancelled")
            if time.monotonic() - started > OCR_TIMEOUT_SECONDS:
                process.kill()
                process.communicate()
                raise TimeoutError(f"OCR exceeded the {OCR_TIMEOUT_SECONDS // 60}-minute time limit.")
            time.sleep(0.08)
        stdout, stderr = process.communicate()
    finally:
        if process_changed:
            process_changed(None)
    if process.returncode != 0:
        detail = (stderr or stdout).strip()
        raise RuntimeError(detail or f"Tesseract exited with code {process.returncode}.")
    return stdout.strip()


class ExtractorApp:
    def __init__(self, root: tk.Tk):
        self.root = root
        self.settings = load_settings()
        self.files: list[Path] = []
        self.results: dict[Path, str] = {}
        self.statuses: dict[Path, str] = {}
        self.events: queue.Queue = queue.Queue()
        self.worker: threading.Thread | None = None
        self.cancel_event = threading.Event()
        self.process_lock = threading.Lock()
        self.active_process: subprocess.Popen | None = None
        self.engine_path = find_tesseract(str(self.settings.get("tesseract_path", "")))
        self.engine_kind: str | None = None
        self.language_codes: list[str] = []
        self.preview_image = None
        self.busy = False

        root.title(f"{APP_NAME}  ·  {APP_VERSION}")
        root.geometry("1260x800")
        root.minsize(1020, 680)
        root.configure(bg="#101318")
        self._configure_style()
        self._build_ui()
        self._bind_shortcuts()
        self._refresh_engine()
        self._poll_events()
        self.root.protocol("WM_DELETE_WINDOW", self._on_close)

    def _configure_style(self) -> None:
        style = ttk.Style(self.root)
        style.theme_use("clam")
        style.configure("TFrame", background="#101318")
        style.configure("Card.TFrame", background="#181d25")
        style.configure("TLabel", background="#101318", foreground="#e6e9ef", font=("Segoe UI", 10))
        style.configure("Muted.TLabel", background="#181d25", foreground="#919baa", font=("Segoe UI", 9))
        style.configure("CardTitle.TLabel", background="#181d25", foreground="#f4f6fa", font=("Segoe UI Semibold", 12))
        style.configure("Header.TLabel", background="#101318", foreground="#f5f7fb", font=("Segoe UI Semibold", 19))
        style.configure("Subheader.TLabel", background="#101318", foreground="#9aa4b3", font=("Segoe UI", 10))
        style.configure("TButton", background="#293140", foreground="#e8edf5", padding=(12, 8), borderwidth=0, font=("Segoe UI Semibold", 9))
        style.map("TButton", background=[("active", "#374357"), ("disabled", "#20252e")], foreground=[("disabled", "#76808e")])
        style.configure("Accent.TButton", background="#5c83f6", foreground="#ffffff", padding=(16, 9))
        style.map("Accent.TButton", background=[("active", "#7193fa"), ("disabled", "#354a7d")])
        style.configure("Danger.TButton", background="#402b31", foreground="#ffb7c0", padding=(12, 8))
        style.map("Danger.TButton", background=[("active", "#59353d")])
        style.configure("TCombobox", fieldbackground="#222833", background="#222833", foreground="#e7ebf2", arrowcolor="#e7ebf2", padding=6)
        style.map("TCombobox", fieldbackground=[("readonly", "#222833")], foreground=[("readonly", "#e7ebf2")])
        style.configure("Treeview", background="#141920", fieldbackground="#141920", foreground="#dce2ec", rowheight=31, borderwidth=0, font=("Segoe UI", 9))
        style.configure("Treeview.Heading", background="#202631", foreground="#aeb8c7", relief="flat", font=("Segoe UI Semibold", 9))
        style.map("Treeview", background=[("selected", "#2d3d5e")], foreground=[("selected", "#ffffff")])
        style.configure("Horizontal.TProgressbar", troughcolor="#262c36", background="#6d91ff", bordercolor="#262c36", lightcolor="#6d91ff", darkcolor="#6d91ff")

    def _build_ui(self) -> None:
        menu = tk.Menu(self.root, bg="#181d25", fg="#e6e9ef", activebackground="#303a4b", activeforeground="#fff", borderwidth=0)
        settings_menu = tk.Menu(menu, tearoff=False, bg="#181d25", fg="#e6e9ef", activebackground="#303a4b", activeforeground="#fff")
        settings_menu.add_command(label="Choose Tesseract executable…", command=self._choose_engine)
        settings_menu.add_command(label="Refresh languages", command=self._refresh_engine)
        menu.add_cascade(label="Settings", menu=settings_menu)
        help_menu = tk.Menu(menu, tearoff=False, bg="#181d25", fg="#e6e9ef", activebackground="#303a4b", activeforeground="#fff")
        help_menu.add_command(label="Open setup guide", command=self._open_readme)
        help_menu.add_command(label="About", command=self._about)
        menu.add_cascade(label="Help", menu=help_menu)
        self.root.config(menu=menu)

        outer = ttk.Frame(self.root, padding=(24, 19, 24, 18))
        outer.pack(fill="both", expand=True)
        header = ttk.Frame(outer)
        header.pack(fill="x", pady=(0, 18))
        titles = ttk.Frame(header)
        titles.pack(side="left", fill="x", expand=True)
        ttk.Label(titles, text="Image Content Extractor", style="Header.TLabel").pack(anchor="w")
        ttk.Label(titles, text="Read text from images on this device. Your files stay on your computer.", style="Subheader.TLabel").pack(anchor="w", pady=(3, 0))
        self.engine_badge = tk.Label(header, text="●  Checking OCR engine", bg="#242a35", fg="#c4ccda", padx=12, pady=8, font=("Segoe UI Semibold", 9))
        self.engine_badge.pack(side="right", anchor="center")

        body = ttk.Frame(outer)
        body.pack(fill="both", expand=True)
        body.columnconfigure(0, weight=5, uniform="column")
        body.columnconfigure(1, weight=6, uniform="column")
        body.rowconfigure(0, weight=1)

        left = ttk.Frame(body, style="Card.TFrame", padding=16)
        left.grid(row=0, column=0, sticky="nsew", padx=(0, 9))
        right = ttk.Frame(body, style="Card.TFrame", padding=16)
        right.grid(row=0, column=1, sticky="nsew", padx=(9, 0))
        left.rowconfigure(2, weight=1)
        left.columnconfigure(0, weight=1)
        right.rowconfigure(3, weight=1)
        right.columnconfigure(0, weight=1)

        ltitle = ttk.Frame(left, style="Card.TFrame")
        ltitle.grid(row=0, column=0, sticky="ew", pady=(0, 11))
        ttk.Label(ltitle, text="1. Add images", style="CardTitle.TLabel").pack(side="left")
        ttk.Label(ltitle, text="PNG · JPG · TIFF · BMP · WEBP", style="Muted.TLabel").pack(side="right")

        actions = ttk.Frame(left, style="Card.TFrame")
        actions.grid(row=1, column=0, sticky="ew", pady=(0, 9))
        self.add_button = ttk.Button(actions, text="＋  Upload photo(s)", command=self._add_files)
        self.add_button.pack(side="left")
        ttk.Button(actions, text="Add folder", command=self._add_folder).pack(side="left", padx=(7, 0))
        self.remove_button = ttk.Button(actions, text="Remove", command=self._remove_selected)
        self.remove_button.pack(side="right")

        table_wrap = ttk.Frame(left, style="Card.TFrame")
        table_wrap.grid(row=2, column=0, sticky="nsew")
        table_wrap.rowconfigure(0, weight=1)
        table_wrap.columnconfigure(0, weight=1)
        self.file_table = ttk.Treeview(table_wrap, columns=("name", "status"), show="headings", selectmode="extended")
        self.file_table.heading("name", text="FILE")
        self.file_table.heading("status", text="STATUS")
        self.file_table.column("name", width=300, minwidth=150, anchor="w")
        self.file_table.column("status", width=100, minwidth=85, anchor="center")
        scroll = ttk.Scrollbar(table_wrap, orient="vertical", command=self.file_table.yview)
        self.file_table.configure(yscrollcommand=scroll.set)
        self.file_table.grid(row=0, column=0, sticky="nsew")
        scroll.grid(row=0, column=1, sticky="ns")
        self.file_table.bind("<<TreeviewSelect>>", self._on_select)
        self.file_table.bind("<Double-1>", lambda _e: self._open_selected_file())

        preview_card = ttk.Frame(left, style="Card.TFrame")
        preview_card.grid(row=3, column=0, sticky="ew", pady=(12, 0))
        preview_card.columnconfigure(0, weight=1)
        ttk.Label(preview_card, text="IMAGE PREVIEW", style="Muted.TLabel").grid(row=0, column=0, sticky="w", padx=11, pady=(9, 5))
        self.preview = tk.Label(preview_card, text="Select an image to preview", bg="#11151b", fg="#76808e", height=8, font=("Segoe UI", 10))
        self.preview.grid(row=1, column=0, sticky="ew", padx=8, pady=(0, 8))
        self.file_count = ttk.Label(left, text="No images added", style="Muted.TLabel")
        self.file_count.grid(row=4, column=0, sticky="w", pady=(9, 0))

        rtitle = ttk.Frame(right, style="Card.TFrame")
        rtitle.grid(row=0, column=0, sticky="ew", pady=(0, 10))
        ttk.Label(rtitle, text="2. Extract data", style="CardTitle.TLabel").pack(side="left")
        self.options_label = ttk.Label(rtitle, text="Local OCR", style="Muted.TLabel")
        self.options_label.pack(side="right")

        settings_row = ttk.Frame(right, style="Card.TFrame")
        settings_row.grid(row=1, column=0, sticky="new", pady=(0, 11))
        settings_row.columnconfigure(0, weight=1)
        settings_row.columnconfigure(1, weight=1)
        lang_col = ttk.Frame(settings_row, style="Card.TFrame")
        lang_col.grid(row=0, column=0, sticky="ew", padx=(0, 8))
        mode_col = ttk.Frame(settings_row, style="Card.TFrame")
        mode_col.grid(row=0, column=1, sticky="ew", padx=(8, 0))
        ttk.Label(lang_col, text="LANGUAGE CODE(S)", style="Muted.TLabel").pack(anchor="w", pady=(0, 5))
        self.language_var = tk.StringVar(value=str(self.settings.get("language", "eng")))
        self.language_box = ttk.Combobox(lang_col, textvariable=self.language_var, values=("eng",), state="normal")
        self.language_box.pack(fill="x")
        self.language_box.configure(validate="key", validatecommand=(self.root.register(self._validate_language), "%P"))
        ttk.Label(lang_col, text="Combine installed codes with +, e.g. eng+fra", style="Muted.TLabel").pack(anchor="w", pady=(4, 0))
        ttk.Label(mode_col, text="PAGE LAYOUT", style="Muted.TLabel").pack(anchor="w", pady=(0, 5))
        self.psm_var = tk.StringVar(value=str(self.settings.get("psm", "3")))
        self.psm_box = ttk.Combobox(mode_col, textvariable=self.psm_var, state="readonly", values=("3  ·  Automatic", "6  ·  One text block", "11  ·  Scattered text"))
        self.psm_box.pack(fill="x")
        psm_value = str(self.settings.get("psm", "3"))
        self.psm_var.set({"3": "3  ·  Automatic", "6": "6  ·  One text block", "11": "11  ·  Scattered text"}.get(psm_value, "3  ·  Automatic"))

        improve_row = ttk.Frame(settings_row, style="Card.TFrame")
        improve_row.grid(row=1, column=0, columnspan=2, sticky="ew", pady=(13, 0))
        self.enhance_var = tk.BooleanVar(value=bool(self.settings.get("enhance", True)))
        self.enhance_check = tk.Checkbutton(improve_row, text="Improve low-quality scans (grayscale, contrast, upscale)", variable=self.enhance_var, bg="#181d25", fg="#d8dee8", activebackground="#181d25", activeforeground="#fff", selectcolor="#222833", font=("Segoe UI", 9), bd=0, highlightthickness=0)
        self.enhance_check.pack(anchor="w")

        output_header = ttk.Frame(right, style="Card.TFrame")
        output_header.grid(row=2, column=0, sticky="ew", pady=(1, 8))
        ttk.Label(output_header, text="EXTRACTED TEXT", style="Muted.TLabel").pack(side="left")
        self.copy_button = ttk.Button(output_header, text="Copy", command=self._copy_text)
        self.copy_button.pack(side="right")
        self.save_button = ttk.Button(output_header, text="Save .txt", command=self._save_text)
        self.save_button.pack(side="right", padx=(0, 7))

        output_wrap = ttk.Frame(right, style="Card.TFrame")
        output_wrap.grid(row=3, column=0, sticky="nsew")
        output_wrap.rowconfigure(0, weight=1)
        output_wrap.columnconfigure(0, weight=1)
        self.output = tk.Text(output_wrap, wrap="word", undo=True, bg="#11151b", fg="#e4e9f1", insertbackground="#ffffff", selectbackground="#3d5685", relief="flat", padx=14, pady=13, font=("Consolas", 10), spacing1=2, spacing3=2)
        output_scroll = ttk.Scrollbar(output_wrap, orient="vertical", command=self.output.yview)
        self.output.configure(yscrollcommand=output_scroll.set)
        self.output.grid(row=0, column=0, sticky="nsew")
        output_scroll.grid(row=0, column=1, sticky="ns")
        self.output.insert("1.0", "Extracted text will appear here. Select one or more images, choose the language, then start extraction.")
        self.output.configure(fg="#778392")
        self.output.bind("<FocusIn>", self._clear_placeholder)

        footer = ttk.Frame(right, style="Card.TFrame")
        footer.grid(row=4, column=0, sticky="ew", pady=(13, 0))
        footer.columnconfigure(0, weight=1)
        self.status_var = tk.StringVar(value="Ready")
        ttk.Label(footer, textvariable=self.status_var, style="Muted.TLabel").grid(row=0, column=0, sticky="w")
        self.progress = ttk.Progressbar(footer, mode="determinate", length=120)
        self.progress.grid(row=0, column=1, sticky="ew", padx=(10, 9))
        self.cancel_button = ttk.Button(footer, text="Cancel", style="Danger.TButton", command=self._cancel, state="disabled")
        self.cancel_button.grid(row=0, column=2)
        self.extract_button = ttk.Button(footer, text="Extract data  →", style="Accent.TButton", command=self._start_extraction)
        self.extract_button.grid(row=0, column=3, padx=(8, 0))

    def _bind_shortcuts(self) -> None:
        self.root.bind("<Control-o>", lambda _e: self._add_files())
        self.root.bind("<Control-Return>", lambda _e: self._start_extraction())
        self.root.bind("<Control-s>", lambda _e: self._save_text())
        self.root.bind("<Delete>", lambda _e: self._remove_selected())

    @staticmethod
    def _validate_language(value: str) -> bool:
        return bool(re.fullmatch(r"[A-Za-z0-9_+.-]*", value))

    def _refresh_engine(self) -> None:
        self.engine_path = find_tesseract(str(self.settings.get("tesseract_path", "")))
        self.engine_kind = None
        self.language_codes = []
        if self.engine_path:
            try:
                self.language_codes = available_languages(self.engine_path)
                if self.language_codes:
                    self.engine_kind = "tesseract"
            except Exception:
                logger.exception("Could not query Tesseract languages; trying Windows OCR")
        if self.engine_kind is None:
            try:
                self.language_codes = available_windows_languages()
                if self.language_codes:
                    self.engine_kind = "windows"
            except Exception:
                logger.exception("Could not query Windows OCR languages")

        if not self.engine_kind:
            self.language_box.configure(values=())
            self.engine_badge.configure(text="●  OCR engine unavailable", bg="#43292e", fg="#ffb8bf")
            self.psm_box.configure(state="disabled")
            self.status_var.set("No local OCR engine found. See Help → Open setup guide")
            return

        self.language_box.configure(values=self.language_codes)
        if self.engine_kind == "windows":
            self.engine_badge.configure(text="●  Windows OCR ready", bg="#20382f", fg="#a2e5c1")
            self.options_label.configure(text="Built into Windows · offline")
            self.psm_box.configure(state="disabled")
            preferred_language = "en-US" if "en-US" in self.language_codes else self.language_codes[0]
        else:
            self.engine_badge.configure(text="●  Tesseract OCR ready", bg="#20382f", fg="#a2e5c1")
            self.options_label.configure(text="Local OCR · offline")
            self.psm_box.configure(state="readonly")
            preferred_language = "eng" if "eng" in self.language_codes else self.language_codes[0]
        if self.language_var.get() not in self.language_codes:
            self.language_var.set(preferred_language)
        self.status_var.set(f"Ready · {len(self.language_codes)} local OCR language(s) available")

    def _add_files(self) -> None:
        paths = filedialog.askopenfilenames(
            title="Choose images",
            filetypes=[("Supported images", "*.png *.jpg *.jpeg *.tif *.tiff *.bmp *.webp *.gif *.pbm *.pgm *.ppm"), ("All files", "*.*")],
        )
        self._add_paths(Path(p) for p in paths)

    def _add_folder(self) -> None:
        folder = filedialog.askdirectory(title="Choose a folder containing images")
        if not folder:
            return
        paths = (p for p in Path(folder).rglob("*") if p.is_file() and p.suffix.lower() in SUPPORTED_EXTENSIONS)
        self._add_paths(paths)

    def _add_paths(self, paths) -> None:
        existing = {str(p.resolve()).casefold() for p in self.files}
        added = 0
        for path in paths:
            if path.suffix.lower() not in SUPPORTED_EXTENSIONS or not path.is_file():
                continue
            key = str(path.resolve()).casefold()
            if key in existing:
                continue
            existing.add(key)
            path = path.resolve()
            self.files.append(path)
            self.statuses[path] = "Waiting"
            self.file_table.insert("", "end", iid=str(len(self.files) - 1), values=(path.name, "Waiting"), tags=(str(len(self.files) - 1),))
            added += 1
        self._update_file_count()
        if added:
            last_id = str(len(self.files) - 1)
            self.file_table.selection_set(last_id)
            self.file_table.focus(last_id)
            self._show_preview(self.files[-1])
        elif not self.files:
            self._show_preview(None)

    def _update_file_count(self) -> None:
        count = len(self.files)
        self.file_count.configure(text=f"{count} image{'s' if count != 1 else ''} in queue" if count else "No images added")

    def _selected_indices(self) -> list[int]:
        indices = []
        for iid in self.file_table.selection():
            try:
                index = int(iid)
                if 0 <= index < len(self.files):
                    indices.append(index)
            except ValueError:
                pass
        return indices

    def _remove_selected(self) -> None:
        if self.busy:
            return
        removed = set(self._selected_indices())
        if not removed:
            return
        old_files = self.files
        self.files = [p for i, p in enumerate(old_files) if i not in removed]
        self.results = {p: value for p, value in self.results.items() if p in self.files}
        self.statuses = {p: value for p, value in self.statuses.items() if p in self.files}
        for iid in self.file_table.get_children():
            self.file_table.delete(iid)
        for i, path in enumerate(self.files):
            self.file_table.insert("", "end", iid=str(i), values=(path.name, self.statuses.get(path, "Waiting")))
        self._update_file_count()
        self._render_output()
        self._show_preview(None)

    def _on_select(self, _event=None) -> None:
        indices = self._selected_indices()
        if indices:
            path = self.files[indices[0]]
            self._show_preview(path)
            if path in self.results:
                self._render_output(focus_path=path)

    def _show_preview(self, path: Path | None) -> None:
        self.preview_image = None
        if path is None:
            self.preview.configure(image="", text="Select an image to preview")
            return
        if Image is None:
            self.preview.configure(image="", text=f"{path.name}\nInstall Pillow to enable image previews")
            return
        try:
            with Image.open(path) as image:
                image = ImageOps.exif_transpose(image).convert("RGB")
                image.thumbnail((560, 190), Image.Resampling.LANCZOS)
                self.preview_image = ImageTk.PhotoImage(image)
            self.preview.configure(image=self.preview_image, text="")
        except Exception:
            self.preview.configure(image="", text=f"Preview unavailable\n{path.name}")

    def _clear_placeholder(self, _event=None) -> None:
        if self.output.get("1.0", "end-1c").startswith("Extracted text will appear here."):
            self.output.delete("1.0", "end")
            self.output.configure(fg="#e4e9f1")

    def _start_extraction(self) -> None:
        if self.busy:
            return
        if not self.files:
            messagebox.showinfo(APP_NAME, "Add one or more images first.", parent=self.root)
            return
        if not self.engine_kind:
            messagebox.showerror(APP_NAME, "No local OCR engine is available. See Help → Open setup guide.", parent=self.root)
            return
        language = self.language_var.get().strip()
        if not language or not self._validate_language(language):
            messagebox.showerror(APP_NAME, "Enter a valid Tesseract language code, such as eng or eng+fra.", parent=self.root)
            return
        if self.engine_kind == "windows":
            missing = [] if language in self.language_codes else [language]
        else:
            requested = [part for part in language.split("+") if part]
            missing = [code for code in requested if code not in self.language_codes]
        if missing:
            messagebox.showerror(APP_NAME, f"OCR language not available locally: {', '.join(missing)}\n\nInstall the language pack/model and select Settings → Refresh languages.", parent=self.root)
            return

        psm = self.psm_var.get().split()[0] if self.engine_kind == "tesseract" else "3"
        self.settings.update({"language": language, "psm": psm, "enhance": self.enhance_var.get(), "tesseract_path": self.engine_path or ""})
        save_settings(self.settings)
        self.results.clear()
        self.statuses = {p: "Waiting" for p in self.files}
        for i, path in enumerate(self.files):
            self.file_table.set(str(i), "status", "Waiting")
        self.cancel_event.clear()
        self.busy = True
        self.progress.configure(maximum=len(self.files), value=0)
        self.extract_button.configure(state="disabled")
        self.cancel_button.configure(state="normal")
        self.add_button.configure(state="disabled")
        self.remove_button.configure(state="disabled")
        self.status_var.set(f"Preparing {len(self.files)} image{'s' if len(self.files) != 1 else ''}…")
        self.output.configure(fg="#e4e9f1")
        self._clear_placeholder()
        self._render_output()
        snapshot = list(self.files)
        executable = self.engine_path
        engine_kind = self.engine_kind
        enhance = self.enhance_var.get()
        self.worker = threading.Thread(target=self._worker_main, args=(snapshot, executable, engine_kind, language, psm, enhance), daemon=True)
        self.worker.start()

    def _worker_main(self, paths: list[Path], executable: str | None, engine_kind: str, language: str, psm: str, enhance: bool) -> None:
        completed = 0
        for index, path in enumerate(paths, start=1):
            if self.cancel_event.is_set():
                self.events.put(("item", path, None, "Cancelled", None))
                continue
            self.events.put(("progress", index, len(paths), path))
            started = time.monotonic()
            try:
                if Image is None:
                    raise RuntimeError("Pillow is not installed. See the setup guide.")
                with tempfile.TemporaryDirectory(prefix="ice-ocr-") as temp_name:
                    prepared = normalized_input(path, enhance, Path(temp_name))
                    chunks = []
                    for page_number, image_path in enumerate(prepared, start=1):
                        if self.cancel_event.is_set():
                            raise InterruptedError("Cancelled")
                        if engine_kind == "windows":
                            text = run_windows_ocr(image_path, language, self.cancel_event, self._set_active_process)
                        else:
                            if not executable:
                                raise RuntimeError("Tesseract executable is not configured.")
                            text = run_tesseract(executable, image_path, language, psm, self.cancel_event, self._set_active_process)
                        if len(prepared) > 1:
                            chunks.append(f"[Page {page_number}]\n{text}".rstrip())
                        else:
                            chunks.append(text)
                    extracted = "\n\n".join(chunks).strip()
                elapsed = time.monotonic() - started
                status = "Done" if extracted else "No text found"
                completed += 1
                self.events.put(("item", path, extracted, status, elapsed))
            except InterruptedError:
                self.events.put(("item", path, None, "Cancelled", None))
            except Exception as exc:
                logger.exception("OCR failed for %s", path.name)
                self.events.put(("item", path, None, "Error", str(exc)))
        self.events.put(("finished", completed, self.cancel_event.is_set()))

    def _poll_events(self) -> None:
        try:
            while True:
                event = self.events.get_nowait()
                if event[0] == "progress":
                    _, index, total, path = event
                    self.status_var.set(f"Reading {path.name}  ·  {index} of {total}")
                    self.statuses[path] = "Reading"
                    try:
                        row_index = self.files.index(path)
                        self.file_table.set(str(row_index), "status", "Reading…")
                    except (ValueError, tk.TclError):
                        pass
                    self.progress.configure(value=index - 1)
                elif event[0] == "item":
                    _, path, text, status, detail = event
                    self.statuses[path] = status
                    if text is not None:
                        self.results[path] = text
                    try:
                        row_index = self.files.index(path)
                        self.file_table.set(str(row_index), "status", status)
                    except (ValueError, tk.TclError):
                        pass
                    if status == "Error" and detail:
                        logger.error("OCR error for %s: %s", path.name, detail)
                        self.status_var.set(f"Could not read {path.name}: {detail[:150]}")
                    self._render_output()
                    if text:
                        self.output.see("end")
                elif event[0] == "finished":
                    _, completed, cancelled = event
                    self.busy = False
                    self.worker = None
                    self.extract_button.configure(state="normal")
                    self.cancel_button.configure(state="disabled")
                    self.add_button.configure(state="normal")
                    self.remove_button.configure(state="normal")
                    self.progress.configure(value=len(self.files))
                    if cancelled:
                        self.status_var.set(f"Cancelled · {completed} image(s) processed")
                    else:
                        empty = sum(1 for value in self.results.values() if not value)
                        self.status_var.set(f"Finished · {completed} image(s) processed" + (f" · {empty} had no detectable text" if empty else ""))
                    self._persist_ui_settings()
        except queue.Empty:
            pass
        self.root.after(100, self._poll_events)

    def _render_output(self, focus_path: Path | None = None) -> None:
        self.output.configure(state="normal")
        self.output.delete("1.0", "end")
        if not self.results:
            if not self.busy:
                self.output.insert("1.0", "Extracted text will appear here. Select one or more images, choose the language, then start extraction.")
                self.output.configure(fg="#778392")
            else:
                self.output.configure(fg="#e4e9f1")
            return
        self.output.configure(fg="#e4e9f1")
        result_paths = [p for p in self.files if p in self.results]
        if len(self.files) <= 1:
            self.output.insert("1.0", self.results[result_paths[0]] if result_paths else "")
        elif focus_path and focus_path in self.results and not self.busy:
            self.output.insert("1.0", self.results[focus_path])
        else:
            chunks = []
            for path in result_paths:
                text = self.results[path]
                chunks.append(f"===== {path.name} =====\n{text}".rstrip())
            self.output.insert("1.0", "\n\n".join(chunks))
        self.output.edit_modified(False)

    def _cancel(self) -> None:
        if self.busy:
            self.cancel_event.set()
            self._stop_active_process()
            self.cancel_button.configure(state="disabled")
            self.status_var.set("Stopping OCR…")

    def _set_active_process(self, process: subprocess.Popen | None) -> None:
        with self.process_lock:
            self.active_process = process

    def _stop_active_process(self) -> None:
        with self.process_lock:
            process = self.active_process
        if process is not None and process.poll() is None:
            try:
                process.terminate()
            except OSError:
                pass

    def _copy_text(self) -> None:
        text = self.output.get("1.0", "end-1c")
        if not text or text.startswith("Extracted text will appear here."):
            return
        self.root.clipboard_clear()
        self.root.clipboard_append(text)
        self.status_var.set("Extracted text copied to clipboard")

    def _save_text(self) -> None:
        text = self.output.get("1.0", "end-1c")
        if not text or text.startswith("Extracted text will appear here."):
            messagebox.showinfo(APP_NAME, "There is no extracted text to save yet.", parent=self.root)
            return
        default_name = "extracted_text.txt"
        selected = self._selected_indices()
        if len(self.files) == 1 and selected:
            default_name = f"{self.files[selected[0]].stem}_text.txt"
        path = filedialog.asksaveasfilename(
            title="Save extracted text", defaultextension=".txt", initialfile=default_name,
            filetypes=[("Text file", "*.txt"), ("All files", "*.*")],
        )
        if not path:
            return
        try:
            Path(path).write_text(text, encoding="utf-8")
            self.status_var.set(f"Saved text to {Path(path).name}")
        except OSError as exc:
            messagebox.showerror(APP_NAME, f"Could not save the text file.\n\n{exc}", parent=self.root)

    def _open_selected_file(self) -> None:
        indices = self._selected_indices()
        if not indices:
            return
        path = self.files[indices[0]]
        try:
            if os.name == "nt":
                os.startfile(path)  # type: ignore[attr-defined]
            elif sys.platform == "darwin":
                subprocess.Popen(["open", str(path)])
            else:
                subprocess.Popen(["xdg-open", str(path)])
        except OSError as exc:
            messagebox.showerror(APP_NAME, f"Could not open the image.\n\n{exc}", parent=self.root)

    def _choose_engine(self) -> None:
        path = filedialog.askopenfilename(
            title="Choose the Tesseract OCR executable",
            filetypes=[("Tesseract executable", "tesseract.exe" if os.name == "nt" else "tesseract"), ("All files", "*.*")],
        )
        if path:
            self.settings["tesseract_path"] = path
            save_settings(self.settings)
            self._refresh_engine()

    def _open_readme(self) -> None:
        readme = Path(__file__).resolve().parent / "README.md"
        try:
            if os.name == "nt":
                os.startfile(readme)  # type: ignore[attr-defined]
            else:
                subprocess.Popen(["xdg-open" if sys.platform != "darwin" else "open", str(readme)])
        except OSError:
            messagebox.showinfo(APP_NAME, f"Setup guide: {readme}", parent=self.root)

    def _about(self) -> None:
        engine = "Windows OCR" if self.engine_kind == "windows" else "Tesseract OCR"
        messagebox.showinfo(APP_NAME, f"{APP_NAME} {APP_VERSION}\n\nOffline image-to-text extraction powered by {engine}.\n\nThe app has no network features, telemetry, or cloud processing.", parent=self.root)

    def _persist_ui_settings(self) -> None:
        self.settings.update({"language": self.language_var.get().strip(), "psm": self.psm_var.get().split()[0], "enhance": self.enhance_var.get(), "tesseract_path": self.engine_path or ""})
        save_settings(self.settings)

    def _on_close(self) -> None:
        if self.busy:
            self.cancel_event.set()
            self._stop_active_process()
        self._persist_ui_settings()
        self.root.destroy()


def main() -> None:
    if Image is None:
        # Keep the startup failure clear while still using the regular GUI shell.
        try:
            root = tk.Tk()
            root.withdraw()
            messagebox.showerror(APP_NAME, "Pillow is not installed.\n\nRun: py -m pip install -r requirements.txt", parent=root)
            root.destroy()
        except tk.TclError:
            print("Pillow is not installed. Install dependencies with: py -m pip install -r requirements.txt")
        return
    try:
        root = tk.Tk()
    except tk.TclError as exc:
        print(f"Could not start the desktop interface: {exc}")
        return
    ExtractorApp(root)
    root.mainloop()


if __name__ == "__main__":
    main()
