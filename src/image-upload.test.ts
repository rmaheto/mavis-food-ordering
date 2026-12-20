import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import sharp from "sharp";
import { createApp, shutdown } from "./http.ts";
import { createAdminAuth, hashSessionToken } from "./admin-auth.ts";
import { createImageUploadRoutes, IMAGE_UPLOAD_PATH, MAX_IMAGE_BYTES, readBounded, processImage, type ImageDatabase, type ImageStorage } from "./image-upload.ts";

const png = async () => sharp({ create: { width: 8, height: 6, channels: 3, background: { r: 20, g: 80, b: 140 } } }).png().toBuffer();
function multipart(itemId: string, image: Buffer, type = "image/png"): { body: Buffer; boundary: string } {
  const boundary = "image-upload-test-boundary";
  return { boundary, body: Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="itemId"\r\n\r\n${itemId}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="dish.png"\r\nContent-Type: ${type}\r\n\r\n`), image,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]) };
}

test("re-encodes supported images and builds a JPEG thumbnail", async () => {
  const input = await png();
  const outputs = await processImage(input, "image/png");
  assert.equal((await sharp(outputs.original).metadata()).format, "jpeg");
  const thumbnail = await sharp(outputs.thumbnail).metadata();
  assert.equal(thumbnail.format, "jpeg");
  assert.ok((thumbnail.width ?? 999) <= 400);
});

test("rejects unsupported signatures, declared type mismatches, executable content, and oversize images", async () => {
  await assert.rejects(processImage(Buffer.from("not an image"), "image/png"), /not a supported/);
  const image = await png();
  await assert.rejects(processImage(image, "image/jpeg"), /not a supported/);
  await assert.rejects(processImage(Buffer.from("MZ executable payload"), "image/jpeg"), /not a supported/);
  await assert.rejects(processImage(Buffer.alloc(MAX_IMAGE_BYTES + 1), "image/png"), /too large/);
});

test("bounded reader stops consuming after exceeding its limit", async () => {
  let yielded = 0;
  async function* chunks() { yielded++; yield Buffer.from("1234"); yielded++; yield Buffer.from("5678"); yielded++; yield Buffer.from("never"); }
  await assert.rejects(readBounded(chunks(), 6), /too large/);
  assert.equal(yielded, 2);
});

test("stores both generated JPEG objects before updating references and removes old objects after commit", async () => {
  const events: string[] = [];
  const database: ImageDatabase = { async queryRows(sql) {
    if (sql.startsWith("SELECT image_ref")) return [{ image_ref: "menu/11111111-1111-1111-1111-111111111111.jpg", thumbnail_ref: "menu/11111111-1111-1111-1111-111111111111-thumbnail.jpg" }];
    events.push("database"); return [{ id: 7 }];
  } };
  const storage: ImageStorage = {
    async put(_bucket, key, _data, type) { assert.match(key, /^menu\/[0-9a-f-]{36}(?:-thumbnail)?\.jpg$/); assert.equal(type, "image/jpeg"); events.push(key.includes("thumbnail") ? "thumbnail" : "original"); },
    async remove(_bucket, key) { events.push(key.includes("11111111") ? "old" : "cleanup"); },
  };
  const server = createApp(createImageUploadRoutes(database, "mavis-images", "eu-west-1", storage));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const part = multipart("7", await png());
    const response = await fetch(`${base}${IMAGE_UPLOAD_PATH}`, { method: "POST", headers: { "content-type": `multipart/form-data; boundary=${part.boundary}` }, body: new Uint8Array(part.body) });
    assert.equal(response.status, 200);
    const json = await response.json() as { imageRef: string; thumbnailRef: string };
    assert.match(json.imageRef, /^menu\/[0-9a-f-]{36}\.jpg$/);
    assert.match(json.thumbnailRef, /-thumbnail\.jpg$/);
    assert.deepEqual(events.slice(0, 3), ["original", "thumbnail", "database"]);
    assert.deepEqual(events.slice(3), ["old", "old"]);
  } finally { await shutdown(server); }
});

test("cleans up new objects after a database failure and gives a safe message", async () => {
  const events: string[] = [];
  const database: ImageDatabase = { async queryRows(sql) { if (sql.startsWith("SELECT")) return [{ image_ref: null, thumbnail_ref: null }]; throw new Error("private database detail"); } };
  const storage: ImageStorage = { async put(_b,key) { events.push(`put:${key}`); }, async remove(_b,key) { events.push(`delete:${key}`); } };
  const server = createApp(createImageUploadRoutes(database, "mavis-images", "eu-west-1", storage));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const part = multipart("7", await png());
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${IMAGE_UPLOAD_PATH}`, { method: "POST", headers: { "content-type": `multipart/form-data; boundary=${part.boundary}` }, body: new Uint8Array(part.body) });
    assert.equal(response.status, 500);
    const result = await response.text();
    assert.match(result, /image could not be saved/);
    assert.doesNotMatch(result, /private database detail/);
    assert.equal(events.filter(x => x.startsWith("delete:")).length, 2);
  } finally { await shutdown(server); }
});

test("missing bucket makes uploads unavailable without touching the database", async () => {
  let touched = false;
  const database: ImageDatabase = { async queryRows() { touched = true; return []; } };
  const server = createApp(createImageUploadRoutes(database, undefined, "eu-west-1", { async put() {}, async remove() {} }));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${IMAGE_UPLOAD_PATH}`, { method: "POST" });
    assert.equal(response.status, 503);
    assert.match(await response.text(), /Image uploads are unavailable/);
    assert.equal(touched, false);
  } finally { await shutdown(server); }
});

test("accepts JPEG and WebP input and decodes files with supported signatures strictly", async () => {
  for (const [type, image] of [["image/jpeg", await sharp(await png()).jpeg().toBuffer()], ["image/webp", await sharp(await png()).webp().toBuffer()]] as const) {
    const result = await processImage(image, type);
    assert.equal((await sharp(result.original).metadata()).format, "jpeg");
    assert.equal((await sharp(result.thumbnail).metadata()).format, "jpeg");
  }
  const damaged = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from("invalid image payload")]);
  await assert.rejects(processImage(damaged, "image/png"), /could not be decoded/);
});

test("storage failure removes new objects and leaves item references untouched", async () => {
  const events: string[] = [];
  const database: ImageDatabase = { async queryRows(sql) {
    if (sql.startsWith("SELECT")) return [{ image_ref: null, thumbnail_ref: null }];
    events.push("update"); return [{ id: 7 }];
  } };
  const storage: ImageStorage = {
    async put(_bucket, key) { events.push(key.includes("thumbnail") ? "thumbnail" : "original"); if (key.includes("thumbnail")) throw new Error("private storage detail"); },
    async remove(_bucket, key) { events.push(key.includes("thumbnail") ? "remove thumbnail" : "remove original"); },
  };
  const server = createApp(createImageUploadRoutes(database, "mavis-images", "eu-west-1", storage));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const part = multipart("7", await png());
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${IMAGE_UPLOAD_PATH}`, { method: "POST", headers: { "content-type": `multipart/form-data; boundary=${part.boundary}` }, body: new Uint8Array(part.body) });
    assert.equal(response.status, 500);
    assert.match(await response.text(), /image could not be saved/);
    assert.deepEqual(events.slice(0, 2), ["original", "thumbnail"]);
    assert.ok(events.includes("remove original") && events.includes("remove thumbnail"));
    assert.equal(events.includes("update"), false);
  } finally { await shutdown(server); }
});

test("image upload refuses an unknown administrator session and an incorrect request token", async () => {
  const validSession = "known-session-token";
  const auth = createAdminAuth({ async queryRows(_sql, values = []) {
    if (values[0] === hashSessionToken(validSession)) return [{ admin_id: 3, csrf_token: "known-csrf-token" }];
    return [];
  } });
  const database: ImageDatabase = { async queryRows() { throw new Error("upload route should not run"); } };
  const server = createApp(createImageUploadRoutes(database, "mavis-images", "eu-west-1", { async put() {}, async remove() {} }), auth.authorize);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${IMAGE_UPLOAD_PATH}`;
  try {
    const invalidSession = await fetch(url, { method: "POST", headers: { cookie: "admin_session=wrong-session", "x-csrf-token": "known-csrf-token" } });
    assert.equal(invalidSession.status, 401);
    const invalidToken = await fetch(url, { method: "POST", headers: { cookie: `admin_session=${validSession}`, "x-csrf-token": "wrong-token" } });
    assert.equal(invalidToken.status, 403);
  } finally { await shutdown(server); }
});
