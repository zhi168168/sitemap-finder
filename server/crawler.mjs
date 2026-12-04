import http from "node:http";
import https from "node:https";
import dns from "node:dns/promises";
import net from "node:net";
import { gunzipSync } from "node:zlib";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { getDomain } from "tldts";

export function normalizeUrl(value) {
  const u = new URL(value);
  if (!["http:", "https:"].includes(u.protocol) || u.username || u.password)
    throw new Error("请输入不含账号密码的 HTTP / HTTPS 地址");
  u.hash = "";
  return u.href;
}
export function domainOf(value) {
  const hostname = new URL(value).hostname;
  return getDomain(hostname, { allowPrivateDomains: true }) || hostname;
}
export function publicAddress(address) {
  if (net.isIPv4(address)) {
    const [a, b] = address.split(".").map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  if (net.isIPv6(address))
    return (
      /^2[0-9a-f]{3}:/i.test(address) &&
      !/^2001:(?:0:|db8:)/i.test(address) &&
      !/^2002:/i.test(address)
    );
  return false;
}
export async function fetchXml(value, redirects = 0, signal) {
  const u = new URL(normalizeUrl(value));
  const hostname = u.hostname.replace(/^\[|\]$/g, "");
  const addresses = await dns.lookup(hostname, { all: true });
  if (!addresses.length || addresses.some((x) => !publicAddress(x.address)))
    throw new Error("仅支持公开互联网的站点地图地址");
  const selected = addresses[0];
  const result = await new Promise((resolve, reject) => {
    const req = (u.protocol === "https:" ? https : http).get(
      u,
      {
        signal,
        timeout: 25000,
        lookup: (_hostname, opts, cb) =>
          opts.all
            ? cb(null, [selected])
            : cb(null, selected.address, selected.family),
        headers: {
          "User-Agent": "SitemapRadar/1.0",
          Accept: "application/xml,text/xml,*/*",
          "Accept-Encoding": "gzip",
        },
      },
      (res) => {
        if (
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          resolve({ redirect: new URL(res.headers.location, u).href });
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`请求失败：HTTP ${res.statusCode}`));
          return;
        }
        let size = 0;
        const chunks = [];
        res.on("data", (c) => {
          size += c.length;
          if (size > 15 * 1024 * 1024)
            res.destroy(new Error("站点地图超过 15 MB 下载上限"));
          else chunks.push(c);
        });
        res.on("error", reject);
        res.on("end", () => resolve({ buffer: Buffer.concat(chunks) }));
      },
    );
    req.on("timeout", () => req.destroy(new Error("请求超时（25 秒）")));
    req.on("error", reject);
  });
  if (result.redirect) {
    if (redirects >= 5) throw new Error("重定向次数过多");
    return fetchXml(result.redirect, redirects + 1, signal);
  }
  let buffer = result.buffer;
  if (buffer[0] === 0x1f && buffer[1] === 0x8b)
    buffer = gunzipSync(buffer, { maxOutputLength: 50 * 1024 * 1024 });
  if (buffer.length > 50 * 1024 * 1024)
    throw new Error("解压后超过 50 MB 上限");
  return buffer.toString("utf8");
}
export function parseSitemap(xml) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml))
    throw new Error("不支持含 DTD / ENTITY 的 XML");
  if (XMLValidator.validate(xml) !== true)
    throw new Error("站点地图 XML 格式无效");
  const parsed = new XMLParser({
    ignoreAttributes: true,
    removeNSPrefix: true,
    parseTagValue: false,
    trimValues: true,
  }).parse(xml);
  const arr = (value) =>
    value == null ? [] : Array.isArray(value) ? value : [value];
  const loc = (item) => {
    if (typeof item?.loc !== "string")
      throw new Error("站点地图条目缺少 loc 地址");
    return normalizeUrl(item.loc);
  };
  if (Object.hasOwn(parsed, "sitemapindex"))
    return { children: arr(parsed.sitemapindex?.sitemap).map(loc), urls: [] };
  if (Object.hasOwn(parsed, "urlset"))
    return {
      children: [],
      urls: arr(parsed.urlset?.url).map((x) => ({
        url: loc(x),
        lastmod: typeof x.lastmod === "string" ? x.lastmod : null,
      })),
    };
  throw new Error("未找到 urlset 或 sitemapindex，请填写 XML 站点地图地址");
}
export async function crawl(url, loader = fetchXml, options = {}) {
  const pending = [url],
    visited = new Set(),
    found = new Map();
  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;
  const maxUrls = options.maxUrls ?? 200000;
  const signal = AbortSignal.timeout(timeoutMs);
  while (pending.length) {
    if (signal.aborted) throw new Error("本次检查超时，请分开添加子地图");
    const next = pending.shift();
    if (visited.has(next)) continue;
    if (visited.size >= 200)
      throw new Error("子地图超过 200 个，本次未更新基线，请分开添加");
    visited.add(next);
    const parsed = parseSitemap(await loader(next, 0, signal));
    pending.push(...parsed.children);
    for (const item of parsed.urls) {
      found.set(item.url, item);
      if (found.size > maxUrls)
        throw new Error(
          `链接超过 ${maxUrls.toLocaleString()} 条，请分开添加子地图`,
        );
    }
  }
  return [...found.values()];
}
