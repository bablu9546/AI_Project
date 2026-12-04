param(
    [switch]$ListLanguages,
    [string]$ImagePath,
    [string]$Language = "en-US"
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime

function Wait-WinRtOperation {
    param(
        [Parameter(Mandatory = $true)] [object]$Operation,
        [Parameter(Mandatory = $true)] [type]$ResultType
    )

    $method = [System.WindowsRuntimeSystemExtensions].GetMethods() |
        Where-Object {
            $_.Name -eq "AsTask" -and
            $_.IsGenericMethodDefinition -and
            $_.GetGenericArguments().Count -eq 1 -and
            $_.GetParameters().Count -eq 1 -and
            $_.GetParameters()[0].ParameterType.IsGenericType -and
            $_.GetParameters()[0].ParameterType.GetGenericTypeDefinition().FullName -eq "Windows.Foundation.IAsyncOperation``1"
        } |
        Select-Object -First 1

    if (-not $method) {
        throw "Could not initialize the Windows OCR runtime."
    }

    $task = $method.MakeGenericMethod($ResultType).Invoke($null, [object[]]@($Operation))
    return $task.GetAwaiter().GetResult()
}

$ocrType = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$languageType = [Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime]

if ($ListLanguages) {
    $languages = @($ocrType::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag })
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject $languages -Compress))
    exit 0
}

if (-not (Test-Path -LiteralPath $ImagePath -PathType Leaf)) {
    throw "Image file not found."
}

$languageObject = [Activator]::CreateInstance($languageType, [object[]]@($Language))
$engine = $ocrType::TryCreateFromLanguage($languageObject)
if (-not $engine) {
    throw "The Windows OCR language '$Language' is not installed."
}

$storageFileType = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$bitmapDecoderType = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]
$softwareBitmapType = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics, ContentType = WindowsRuntime]
$ocrResultType = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType = WindowsRuntime]
$fileOperation = $storageFileType::GetFileFromPathAsync((Resolve-Path -LiteralPath $ImagePath).Path)
$storageFile = Wait-WinRtOperation $fileOperation $storageFileType
$stream = Wait-WinRtOperation ($storageFile.OpenAsync([Windows.Storage.FileAccessMode, Windows.Storage, ContentType = WindowsRuntime]::Read)) ([Windows.Storage.Streams.IRandomAccessStream, Windows.Storage, ContentType = WindowsRuntime])
$decoder = Wait-WinRtOperation ($bitmapDecoderType::CreateAsync($stream)) $bitmapDecoderType
$bitmap = Wait-WinRtOperation ($decoder.GetSoftwareBitmapAsync()) $softwareBitmapType
$result = Wait-WinRtOperation ($engine.RecognizeAsync($bitmap)) $ocrResultType
[Console]::Out.WriteLine((ConvertTo-Json -InputObject ([string]$result.Text) -Compress))
