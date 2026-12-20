import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { DeleteObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import sharp from "sharp";
import { routeKey } from "./http.ts";
import type { Routes } from "./http.ts";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_REQUEST_BYTES = MAX_IMAGE_BYTES + 128 * 1024;
export const IMAGE_UPLOAD_PATH = "/admin/api/menu/items/image";
const ALLOWED_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
export interface ImageDatabase { queryRows(text: string, values?: readonly unknown[]): Promise<unknown[]> }
export interface ImageStorage {
  put(bucket: string, key: string, body: Buffer, contentType: string): Promise<void>;
  remove(bucket: string, key: string): Promise<void>;
}
export class UploadError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.name = "UploadError"; this.status = status; }
}
function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(body));
}
export async function readBounded(source: AsyncIterable<Uint8Array>, limit = MAX_REQUEST_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of source) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (bytes.length > limit - size) throw new UploadError("The upload is too large. Choose an image up to 10 MB.", 413);
    size += bytes.length; chunks.push(bytes);
  }
  return Buffer.concat(chunks, size);
}
interface MultipartFile { data: Buffer; contentType: string }
export function parseMultipart(body: Buffer, contentType: string | undefined): { itemId: string; file: MultipartFile } {
  if (contentType === undefined || !/^multipart\/form-data\s*;/i.test(contentType)) throw new UploadError("Choose an image file to upload.");
  const match = /(?:^|;)\s*boundary=(?:"([A-Za-z0-9'()+_,./:=?-]{1,70})"|([A-Za-z0-9'()+_,./:=?-]{1,70}))(?:;|$)/i.exec(contentType);
  const boundary = match?.[1] ?? match?.[2];
  if (boundary === undefined) throw new UploadError("The upload request is invalid.");
  const delimiter = Buffer.from(`--${boundary}`), separator = Buffer.from("\r\n\r\n");
  let cursor = 0, itemId: string | undefined, file: MultipartFile | undefined;
  if (!body.subarray(0, delimiter.length).equals(delimiter)) throw new UploadError("The upload request is invalid.");
  cursor = delimiter.length;
  while (cursor < body.length) {
    if (body.subarray(cursor, cursor + 2).toString() === "--") break;
    if (body.subarray(cursor, cursor + 2).toString() !== "\r\n") throw new UploadError("The upload request is invalid.");
    cursor += 2;
    const headerEnd = body.indexOf(separator, cursor);
    if (headerEnd < 0 || headerEnd - cursor > 4096) throw new UploadError("The upload request is invalid.");
    const headerText = body.subarray(cursor, headerEnd).toString("latin1");
    const disposition = /^content-disposition:\s*form-data;\s*name="(itemId|image)"(?:;\s*filename="[^"\r\n]{0,255}")?\s*$/im.exec(headerText);
    if (disposition === null) throw new UploadError("The upload request is invalid.");
    cursor = headerEnd + separator.length;
    const next = body.indexOf(Buffer.concat([Buffer.from("\r\n"), delimiter]), cursor);
    if (next < 0) throw new UploadError("The upload request is invalid.");
    const value = body.subarray(cursor, next);
    if (disposition[1] === "itemId") {
      if (itemId !== undefined || value.length > 32) throw new UploadError("The upload request is invalid.");
      itemId = value.toString("utf8");
    } else {
      if (file !== undefined) throw new UploadError("Choose one image file.");
      const declared = /^content-type:\s*([^\r\n]+)$/im.exec(headerText)?.[1]?.trim().toLowerCase();
      if (declared === undefined) throw new UploadError("The image type could not be verified.");
      file = { data: value, contentType: declared };
    }
    cursor = next + 2 + delimiter.length;
  }
  if (itemId === undefined || !/^[1-9][0-9]{0,18}$/.test(itemId) || file === undefined) throw new UploadError("Choose an image file to upload.");
  return { itemId, file };
}
function actualType(data: Buffer): string | undefined {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (data.length >= 12 && data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return undefined;
}
function looksExecutable(data: Buffer): boolean {
  const p = data.subarray(0, 512);
  return p.subarray(0, 2).toString("ascii") === "MZ" || p.subarray(0, 4).toString("ascii") === "\x7fELF"
    || p.subarray(0, 2).toString("ascii") === "#!" || /^\s*(?:<\?xml|<!doctype\s+html|<html|<svg|<script)/i.test(p.toString("utf8"));
}
export async function processImage(data: Buffer, declaredType: string): Promise<{ original: Buffer; thumbnail: Buffer }> {
  if (!data.length) throw new UploadError("Choose a non-empty image file.");
  if (data.length > MAX_IMAGE_BYTES) throw new UploadError("The image is too large. Choose an image up to 10 MB.", 413);
  const detected = actualType(data);
  if (detected === undefined || !ALLOWED_TYPES.has(declaredType) || declaredType !== detected || looksExecutable(data)) throw new UploadError("The file is not a supported JPEG, PNG or WebP image.");
  try {
    const options = { limitInputPixels: 40_000_000, failOn: "warning" as const, animated: false };
    const metadata = await sharp(data, options).metadata();
    const expected = detected === "image/jpeg" ? "jpeg" : detected === "image/png" ? "png" : "webp";
    if (metadata.format !== expected) throw new UploadError("The image content does not match its declared type.");
    const original = await sharp(data, options).rotate().jpeg({ quality: 85 }).toBuffer();
    const thumbnail = await sharp(data, options).rotate().resize({ width: 400, height: 400, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
    return { original, thumbnail };
  } catch (error) {
    if (error instanceof UploadError) throw error;
    throw new UploadError("The image could not be decoded. Choose a valid JPEG, PNG or WebP image.");
  }
}
function record(value: unknown): Record<string, unknown> { return typeof value === "object" && value !== null ? value as Record<string, unknown> : {}; }
function storedKey(value: unknown): string | undefined { return typeof value === "string" && /^menu\/[0-9a-f-]{36}(?:-thumbnail)?\.jpg$/.test(value) ? value : undefined; }
function s3Storage(client: S3Client): ImageStorage {
  return {
    async put(bucket, key, body, contentType) { await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType })); },
    async remove(bucket, key) { await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })); },
  };
}
export function createImageUploadRoutes(database: ImageDatabase, bucket: string | undefined, region: string, storage?: ImageStorage): Routes {
  const routes: Routes = new Map(), objects = storage ?? s3Storage(new S3Client({ region }));
  routes.set(routeKey("POST", IMAGE_UPLOAD_PATH), async (req, res) => {
    if (bucket === undefined) { json(res, 503, { error: "uploads_unavailable", message: "Image uploads are unavailable." }); return; }
    const length = req.headers["content-length"];
    if (typeof length === "string" && /^\d+$/.test(length) && Number(length) > MAX_REQUEST_BYTES) {
      req.pause(); json(res, 413, { error: "upload_too_large", message: "The upload is too large. Choose an image up to 10 MB." }); return;
    }
    try {
      const { itemId, file } = parseMultipart(await readBounded(req), req.headers["content-type"]);
      const image = await processImage(file.data, file.contentType);
      const existing = await database.queryRows("SELECT image_ref, thumbnail_ref FROM menu_items WHERE id = $1", [itemId]);
      if (!existing.length) { json(res, 404, { error: "not_found", message: "The menu item could not be found." }); return; }
      const previous = record(existing[0]), uuid = randomUUID(), imageKey = `menu/${uuid}.jpg`, thumbnailKey = `menu/${uuid}-thumbnail.jpg`;
      try {
        await objects.put(bucket, imageKey, image.original, "image/jpeg");
        await objects.put(bucket, thumbnailKey, image.thumbnail, "image/jpeg");
        const updated = await database.queryRows("UPDATE menu_items SET image_ref = $1, thumbnail_ref = $2, updated_at = now() WHERE id = $3 RETURNING id", [imageKey, thumbnailKey, itemId]);
        if (!updated.length) throw new Error("missing item");
      } catch {
        await Promise.allSettled([objects.remove(bucket, imageKey), objects.remove(bucket, thumbnailKey)]);
        json(res, 500, { error: "upload_failed", message: "The image could not be saved. Please try again." }); return;
      }
      const old = [storedKey(previous.image_ref), storedKey(previous.thumbnail_ref)].filter((key): key is string => key !== undefined);
      await Promise.allSettled(old.map(key => objects.remove(bucket, key)));
      json(res, 200, { id: itemId, imageRef: imageKey, thumbnailRef: thumbnailKey });
    } catch (error) {
      if (error instanceof UploadError) { json(res, error.status, { error: error.status === 413 ? "upload_too_large" : "invalid_image", message: error.message }); return; }
      json(res, 500, { error: "upload_failed", message: "The image could not be saved. Please try again." });
    }
  });
  return routes;
}
export function createS3ImageStorage(region: string): ImageStorage { return s3Storage(new S3Client({ region })); }
