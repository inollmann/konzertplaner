# Texterkennung für den Festival-Spielplan

Gebaut mit `scripts/build_ocr_model.py` (Aufruf steht dort). Nichts von Hand
ändern; ein neuer Stand bekommt einen neuen Ordner, der Pfad steht in
`static/js/schedule-ocr-worker.js`.

| Datei | Herkunft | Lizenz |
|---|---|---|
| `ort.wasm.min.mjs`, `ort-wasm-simd-threaded.*` | npm `onnxruntime-web` 1.31.1, unverändert | MIT |
| `detect.onnx.gz` | PP-OCRv3 (Text finden) aus PyPI `rapidocr-onnxruntime` 1.2.3, unverändert | Apache-2.0 |
| `recognise.onnx.gz` | PP-OCRv6 small (Text lesen) aus PyPI `rapidocr` 3.10.1, **geändert**: nur lateinische Zeichen | Apache-2.0 |
| `model.json` | Zeichen zu den Ausgaben des Lesemodells, Dateigrößen | |

Die Modelle stammen von PaddleOCR (Baidu), siehe `rapidocr-MODEL_LICENSES.txt`.
Die `.gz`-Dateien schickt Flask mit `Content-Encoding: gzip`, der Browser
entpackt sie selbst.

SHA-256:

```
ddfc6e6de0955211fbc3cb7095e83885f03017a3d769e712ead8ac50b056329c  detect.onnx.gz
88c54205b36d2539db355fda334085465e837b71b777a2049c7973a69a17be1c  ort-wasm-simd-threaded.wasm.gz
aaed51472fdb00d8ff5b5f2c65f92ad9b80025e6449073bee6cf4e13f989dead  recognise.onnx.gz
30ed0b5cd1182ede931fea448afb567d4dc705ec957af09f108a2be5f770dac3  ort-wasm-simd-threaded.mjs
c21d9c326d453a4a61398270c804d5979e118540597cb0c07f7b3d64e6098234  ort.wasm.min.mjs
e3f057856403cda90f540150c0c8205260d31a345dabae1eff59074162824208  model.json
```
