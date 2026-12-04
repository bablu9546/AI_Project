# Image Content Extractor

A local Windows desktop application that extracts printed text from images and lets you copy or save the result as UTF-8 text. OCR runs on your computer through Tesseract. The app contains no network client, telemetry, cloud API, or upload step.

It is an OCR tool for text visible in images. It does not identify objects or describe scenes.

## Requirements

- Windows 10 or 11
- Python 3.10 or newer with Tkinter
- Pillow (for image preview, orientation correction, and scan enhancement)
- A local OCR language pack. The app uses Windows' built-in OCR when available; Tesseract 4 or newer is an optional alternative for additional languages.

Python's standard `tkinter` module is included with most Windows Python installers. If Tkinter is missing, rerun the Python installer and include **Tcl/Tk and IDLE**.

## First-time setup

1. The app checks Windows' built-in OCR language packs first when Tesseract is not installed. This computer currently has `en-US` and `en-GB` available.
2. From this folder, create the project environment and install the Python image dependency:

   ```powershell
   py -3 -m venv .venv
   .\.venv\Scripts\python.exe -m pip install -r requirements.txt
   ```

3. Start the app by double-clicking `run_windows.bat`, or run:

   ```powershell
   py -3 app.py
   ```

4. Choose an installed language code in the language field. Windows OCR codes look like `en-US`; Tesseract codes look like `eng`. If Tesseract is installed, the app uses it; otherwise it falls back to Windows OCR.

The application does not download models or contact a service. Once Python, Pillow, and a local OCR language pack are present, it can run disconnected from the internet.

## Fully offline setup

For computers that cannot access the internet, prepare these files on a connected computer and move them using approved removable media:

- A Python installer that includes Tkinter
- A Pillow wheel compatible with that Python version and architecture
- Windows OCR language packs for the languages you need, if not already installed; or a Tesseract installer/portable distribution and its `.traineddata` files
- This project folder

Put the wheel in a folder such as `offline_wheels`, then install without contacting a package index:

```powershell
py -3 -m pip install --no-index --find-links .\offline_wheels Pillow
```

Tesseract needs its `tessdata` folder alongside the engine or in its configured data location. The app discovers installed languages when it starts. You can also place a portable engine at `vendor\tesseract\tesseract.exe` and its `tessdata` directory under `vendor\tesseract\`.

## Use

- **Add images** selects one or more files. **Add folder** searches a folder and its subfolders.
- Supported formats: PNG, JPEG, TIFF (including multipage TIFF), BMP, WEBP, GIF, PBM, PGM, and PPM.
- Select one or more local language codes. The layout modes are automatic, one text block, and scattered text.
- Scan enhancement applies grayscale, contrast adjustment, orientation correction, and upscaling to small images. Turn it off to OCR original pixels with orientation correction only.
- Start extraction with **Extract text** or `Ctrl+Enter`. Results appear in the text panel; multi-image results include the source filename. Use **Copy** or **Save .txt** to take the text out.
- `Ctrl+O` adds images, `Ctrl+S` saves the text, and `Delete` removes selected queue items.

## Local data and privacy

Images are read from their selected paths and processed locally. Temporary enhanced images are removed when processing finishes. Extracted text is held in memory and is not retained when the app closes. Preferences and rotating diagnostic logs are kept under `%LOCALAPPDATA%\ImageContentExtractor`. Logs record filenames and error details, not successful OCR output. No files are sent anywhere by this application.

## Troubleshooting

- **No OCR language available:** add a Windows OCR language pack, or install Tesseract and its language data. For Tesseract, set the executable through **Settings → Choose Tesseract executable…**.
- **Language model not installed:** add the relevant `.traineddata` file to Tesseract's `tessdata` folder, then choose **Settings → Refresh languages**.
- **No text found:** try scan enhancement, choose the matching language, and check that the image contains clear, readable text.
- **Can't install Pillow offline:** use a wheel built for the computer's Python version and architecture.

## Project files

- `app.py` — desktop UI and local OCR pipeline
- `requirements.txt` — Python dependency
- `run_windows.bat` — Windows launcher
