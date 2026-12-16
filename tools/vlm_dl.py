"""可靠下载器：流式写入 + 长度校验 + 重试，不做 Range 续传（镜像的 Range 不可靠）。"""
import pathlib
import sys
import time
import urllib.request

FILES = [
    # (url, 目标路径)
    ("https://hf-mirror.com/prithivMLmods/dots.ocr-GGUF/resolve/main/dots.ocr.mmproj-q8_0.gguf",
     "models/vlm/dots/dots.ocr.mmproj-q8_0.gguf"),
    ("https://hf-mirror.com/ggml-org/GLM-OCR-GGUF/resolve/main/mmproj-GLM-OCR-Q8_0.gguf",
     "models/vlm/glm/mmproj-GLM-OCR-Q8_0.gguf"),
    ("https://hf-mirror.com/AnandSingh/hunyuanocr-GGUF/resolve/main/HunyuanOCR-Q4_K_M.gguf",
     "models/vlm/hunyuan/HunyuanOCR-Q4_K_M.gguf"),
    ("https://hf-mirror.com/AnandSingh/hunyuanocr-GGUF/resolve/main/mmproj-HunyuanOCR-F16.gguf",
     "models/vlm/hunyuan/mmproj-HunyuanOCR-F16.gguf"),
    ("https://gh-proxy.com/https://github.com/ggml-org/llama.cpp/releases/download/b13007/llama-b13007-bin-win-cuda-12.4-x64.zip",
     "_dl/llama-cuda.zip"),
    ("https://gh-proxy.com/https://github.com/ggml-org/llama.cpp/releases/download/b13007/cudart-llama-bin-win-cuda-12.4-x64.zip",
     "_dl/cudart.zip"),
]


def fetch(url: str, target: pathlib.Path, tries: int = 4) -> bool:
    target.parent.mkdir(parents=True, exist_ok=True)
    for attempt in range(1, tries + 1):
        started = time.time()
        tmp = target.parent / (target.name + ".part")
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "LocalOCR/1.0"})
            with urllib.request.urlopen(req, timeout=120) as resp:
                total = int(resp.headers.get("Content-Length") or 0)
                done = 0
                with tmp.open("wb") as fh:
                    while True:
                        chunk = resp.read(1 << 20)
                        if not chunk:
                            break
                        fh.write(chunk)
                        done += len(chunk)
            size = tmp.stat().st_size
            if total and size != total:
                raise IOError(f"长度不符 {size} != {total}")
            tmp.replace(target)
            rate = size / 1048576 / max(time.time() - started, 0.1)
            print(f"OK  {target.name:38} {size/1048576:8.1f} MB  {rate:5.1f} MB/s", flush=True)
            return True
        except Exception as exc:
            print(f"ERR {target.name:38} 第{attempt}次: {exc}", flush=True)
            tmp.unlink(missing_ok=True)
            time.sleep(4)
    return False


def main() -> int:
    only = sys.argv[1] if len(sys.argv) > 1 else ""
    failures = 0
    for url, rel in FILES:
        target = pathlib.Path(rel)
        if only and only not in rel:
            continue
        if target.exists() and target.stat().st_size > 1024 * 1024:
            print(f"SKIP {target.name} 已存在 {target.stat().st_size/1048576:.1f} MB", flush=True)
            continue
        if not fetch(url, target):
            failures += 1
    print(f"done, failures={failures}", flush=True)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
