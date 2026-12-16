// HTTP 基座：只负责发请求、解析、把后端错误统一成 Error。
// 业务模块一律通过 postJSON/getJSON，不直接 fetch（上传除外，见 manuscript.js）。

export async function request(url, options = {}) {
  const response = await fetch(url, options);
  const type = response.headers.get("content-type") || "";
  const data = type.includes("application/json")
    ? await response.json().catch(() => ({}))
    : await response.text();
  if (!response.ok) {
    const message = (data && data.error) || `请求失败（${response.status}）`;
    throw new Error(message);
  }
  return data;
}

// 服务端每次启动随机生成的访问令牌，index.html 由后端注入 <meta name="ocr-token">
export function apiToken() {
  const meta = document.querySelector('meta[name="ocr-token"]');
  return (meta && meta.content) || "";
}

export function postJSON(url, body) {
  return request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-OCR-Token": apiToken() },
    body: JSON.stringify(body || {}),
  });
}

export function getJSON(url) {
  return request(url);
}
