import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const newId = (prefix: string) => `${prefix}_${randomBytes(9).toString("base64url")}`;
export const newApiKey = () => `tmt_${randomBytes(24).toString("base64url")}`;
export const month = (d = new Date()) => d.toISOString().slice(0, 7);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(sha256(a)), y = Buffer.from(sha256(b));
  return a.length > 0 && b.length > 0 && timingSafeEqual(x, y);
};
