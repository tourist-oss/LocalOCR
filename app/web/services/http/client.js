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

export function postJSON(url, body) {
  return request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
}

export function getJSON(url) {
  return request(url);
}
