import { createHmac, timingSafeEqual } from "node:crypto";
export function equalSecret(a, b) {
  const left = Buffer.from(a || ""),
    right = Buffer.from(b || "");
  return left.length === right.length && timingSafeEqual(left, right);
}
export function sessionCookie(password, secure = true) {
  const expires = String(Date.now() + 7 * 86400000);
  const signed =
    expires +
    "." +
    createHmac("sha256", password).update(expires).digest("hex");
  return `radar_session=${signed}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=604800${secure ? "; Secure" : ""}`;
}
export function authenticated(req, password) {
  const value = (req.headers.cookie || "")
    .split(";")
    .map((x) => x.trim())
    .find((x) => x.startsWith("radar_session="))
    ?.slice(14);
  if (!value) return false;
  const [expires, signature] = value.split(".");
  if (!/^\d+$/.test(expires) || Number(expires) <= Date.now()) return false;
  return equalSecret(
    signature,
    createHmac("sha256", password).update(expires).digest("hex"),
  );
}
