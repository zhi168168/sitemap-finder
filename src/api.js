export async function requestApi(path, method = "GET", data) {
  const response = await fetch("/api/" + path, {
    method,
    headers: data ? { "Content-Type": "application/json" } : undefined,
    body: data ? JSON.stringify(data) : undefined,
    credentials: "same-origin",
  });
  const text = await response.text();
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    if (response.status === 404)
      throw new Error(
        "后端接口未部署（HTTP 404），请确认部署了包含 Vercel API 的最新版本",
      );
    throw new Error(
      `后端未返回有效数据（HTTP ${response.status}），请检查部署日志后重试`,
    );
  }
  if (!response.ok)
    throw new Error(value.error || `请求失败（HTTP ${response.status}）`);
  if (
    path.startsWith("state") &&
    (!Array.isArray(value.sources) || !Array.isArray(value.links))
  )
    throw new Error("后端返回了不兼容的数据，请重新部署最新版本");
  return value;
}
