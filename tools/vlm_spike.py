"""P0 探针：带图请求 llama-server，验证 JSON 输出与逐 token logprobs。

用法：python _vlm_spike.py <图片> [--prompt 文本] [--max-side 1280] [--json]
"""
import argparse
import base64
import io
import json
import pathlib
import sys
import time
import urllib.request

from PIL import Image

PORT = 8099


def encode(path: str, max_side: int) -> tuple[str, tuple[int, int]]:
    img = Image.open(path).convert("RGB")
    w, h = img.size
    scale = min(1.0, max_side / max(w, h))
    if scale < 1.0:
        img = img.resize((int(w * scale), int(h * scale)), Image.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    data = base64.b64encode(buf.getvalue()).decode()
    return f"data:image/png;base64,{data}", img.size


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("image")
    ap.add_argument("--prompt", default="逐字转写图中的全部文字，按行输出。禁止纠错、禁止改写、禁止补标点。只输出 JSON。")
    ap.add_argument("--max-side", type=int, default=1280)
    ap.add_argument("--max-tokens", type=int, default=512)
    ap.add_argument("--json-mode", action="store_true")
    args = ap.parse_args()

    image_url, size = encode(args.image, args.max_side)
    print(f"image: {args.image} -> {size[0]}x{size[1]}", flush=True)

    payload = {
        "model": "dots",
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": args.prompt},
                    {"type": "image_url", "image_url": {"url": image_url}},
                ],
            }
        ],
        "temperature": 0,
        "top_k": 1,
        "max_tokens": args.max_tokens,
        "logprobs": True,
        "top_logprobs": 3,
    }
    if args.json_mode:
        payload["response_format"] = {"type": "json_object"}

    req = urllib.request.Request(
        f"http://127.0.0.1:{PORT}/v1/chat/completions",
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"},
    )
    started = time.time()
    with urllib.request.urlopen(req, timeout=1800) as resp:
        body = json.loads(resp.read().decode("utf-8"))
    elapsed = time.time() - started

    choice = (body.get("choices") or [{}])[0]
    message = choice.get("message") or {}
    content = message.get("content") or ""
    logprobs = choice.get("logprobs") or {}
    items = logprobs.get("content") or []

    print(f"elapsed: {elapsed:.1f}s  tokens: {body.get('usage', {})}")
    print(f"content ({len(content)} chars):")
    print(content[:1200])
    print(f"\nlogprobs items: {len(items)}")
    for item in items[:8]:
        print(f"  token={item.get('token')!r} logprob={item.get('logprob')}")
    if items:
        probs = [pow(2.718281828, i["logprob"]) for i in items if "logprob" in i]
        print(f"  mean prob: {sum(probs)/len(probs):.4f}  min: {min(probs):.4f}")

    out = pathlib.Path("_dl") / f"spike-{int(time.time())}.json"
    out.write_text(json.dumps(body, ensure_ascii=False, indent=2), encoding="utf-8")
    print("saved:", out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
