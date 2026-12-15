import { z } from "zod";

export const host = "127.0.0.1";
export const bodyLimit = 4096;
export const adapterKeySchema = z.string().regex(/^[\w-]{43}$/);
export const profileName = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\0]+$/);
export const localOrigin = z
  .string()
  .max(512)
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return (
      url.origin === value &&
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.port !== "0" &&
      (url.hostname === host ||
        url.hostname === "[::1]" ||
        url.hostname === "localhost" ||
        /^(?:[a-z0-9-]+\.)+localhost$/.test(url.hostname))
    );
  });
