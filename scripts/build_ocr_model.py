r"""Build static/vendor/ocr-<version>/ from the published packages.

    uv run --no-project --with onnx python scripts/build_ocr_model.py \
        <rapidocr wheel> <rapidocr-onnxruntime wheel> <onnxruntime-web tgz> \
        static/vendor/ocr-<version>

Get the packages with `pip download --no-deps rapidocr rapidocr-onnxruntime==1.2.3`
and `npm pack onnxruntime-web`. The old package has the smaller model for finding
text (PP-OCRv3), which did better on festival posters than that of PP-OCRv6.
The recogniser knows 18,708 characters, most of them
Chinese. Only the Latin ones are kept, which halves the file and saves memory;
all other weights stay as they are.
"""

import gzip
import json
import sys
import tarfile
import unicodedata
import zipfile
from pathlib import Path

import onnx
from onnx import numpy_helper

DETECT = "rapidocr_onnxruntime/models/ch_PP-OCRv3_det_infer.onnx"
RECOGNISE = "rapidocr/models/PP-OCRv6_rec_small.onnx"
RUNTIME = ("ort.wasm.min.mjs", "ort-wasm-simd-threaded.mjs")
WASM = "ort-wasm-simd-threaded.wasm"


def is_latin(char: str) -> bool:
    """Latin letters with accents, digits and the punctuation used in names."""
    if len(char) != 1:
        return False
    if ord(char) < 0x7F or char in "–—’‘“”„…•€×·´":
        return True
    return ord(char) < 0x250 and unicodedata.category(char)[0] == "L"


def prune(model: onnx.ModelProto) -> tuple[onnx.ModelProto, list[str]]:
    """Drop the output classes of all other characters. Returns the model and the
    characters by class; class 0 is the blank, the last one the space."""
    meta = {p.key: p.value for p in model.metadata_props}
    chars = ["", *meta["character"].splitlines(), " "]
    keep = [i for i, c in enumerate(chars) if i in (0, len(chars) - 1) or is_latin(c)]
    pruned = 0
    for tensor in model.graph.initializer:
        if tensor.dims and tensor.dims[-1] == len(chars):
            weights = numpy_helper.to_array(tensor)[..., keep]
            tensor.CopyFrom(numpy_helper.from_array(weights.copy(), tensor.name))
            pruned += 1
    if pruned != 2:  # weights and bias of the last layer
        raise SystemExit(f"Expected 2 tensors with {len(chars)} classes, found {pruned}")
    model.graph.output[0].type.tensor_type.shape.dim[-1].dim_value = len(keep)
    del model.graph.value_info[:]  # stale shapes
    del model.metadata_props[:]
    onnx.checker.check_model(model)
    return model, [chars[i] for i in keep]


def main(wheel: str, old_wheel: str, runtime: str, target: str) -> None:
    out = Path(target)
    out.mkdir(parents=True, exist_ok=True)
    sizes = {}  # unpacked, for the progress bar

    def pack(name: str, data: bytes) -> None:
        sizes[name] = len(data)
        (out / f"{name}.gz").write_bytes(gzip.compress(data, 9, mtime=0))

    with tarfile.open(runtime) as t:
        for name in RUNTIME:
            (out / name).write_bytes(t.extractfile(f"package/dist/{name}").read())
        pack(WASM, t.extractfile(f"package/dist/{WASM}").read())
    with zipfile.ZipFile(old_wheel) as z:
        pack("detect.onnx", z.read(DETECT))
    with zipfile.ZipFile(wheel) as z:
        model, chars = prune(onnx.load_from_string(z.read(RECOGNISE)))
        pack("recognise.onnx", model.SerializeToString())
        for name in z.namelist():
            if name.endswith((".dist-info/licenses/LICENSE", "MODEL_LICENSES.md")):
                (out / f"rapidocr-{Path(name).name}").write_bytes(z.read(name))
    (out / "model.json").write_text(
        json.dumps({"sizes": sizes, "characters": chars}, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )


if __name__ == "__main__":
    main(*sys.argv[1:])
