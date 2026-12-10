import { test, expect } from "./fixtures.ts";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { createImageryLinks } from "../../server/imagery-links.mjs";

test("Studio alone returns blank denied thumbnails and real images after authorization", async ({ page }) => {
  let signedIn = false, reads = 0;
  const realImage = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ioAAAAASUVORK5CYII=", "base64");
  let thumbnailUrl = "";
  let links: Awaited<ReturnType<typeof createImageryLinks>>;
  const server = createServer(async (req, res) => {
    const path = new URL(req.url || "/", "http://local").pathname;
    if (path === "/fixture") {
      res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
      res.end(`<!doctype html><html><body style="background:white"><img id="thumbnail" src="${thumbnailUrl}" alt="Preview"></body></html>`);
    } else if (!links || !await links.handle(req, res, path)) {
      res.writeHead(404); res.end();
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test server address.");
    const origin = `http://127.0.0.1:${address.port}`;
    links = await createImageryLinks({
      origin, secret: randomBytes(32), targetOrigin: () => origin,
      bridge: {
        linkBase: () => origin + "/geoportal/studio-assets/imagery/",
        path: (path: string) => path.startsWith("/geoportal/studio-assets/imagery/") ? path.slice("/geoportal/studio-assets".length) : null,
        authorizeAsset: async () => {
          if (!signedIn) throw Object.assign(new Error("Not signed in"), { status: 401 });
        }
      },
      sources: { enabled: true, privateAsset: () => null, openAsset: async () => {
        reads++;
        return { size: realImage.length, body: Readable.from([realImage]) };
      } }
    });
    if (!links) throw new Error("Missing test imagery links.");
    const object = { kind: "azure", location: "https://storage.test/private/", path: "thumbnail.png" };
    thumbnailUrl = links.link(object, "publisher", "age", { owner: "org:publisher", groups: [] }, object);
    const denied = page.waitForResponse(response => response.url() === thumbnailUrl);
    await page.goto(origin + "/fixture");
    expect((await denied).status()).toBe(401);
    await expect(page.locator("#thumbnail")).toHaveJSProperty("naturalWidth", 1);
    expect(await page.locator("#thumbnail").evaluate((image: HTMLImageElement) => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Missing canvas context.");
      context.drawImage(image, 0, 0);
      return context.getImageData(0, 0, 1, 1).data[3];
    })).toBe(0);
    expect(reads).toBe(0);
    signedIn = true;
    const allowed = page.waitForResponse(response => response.url() === thumbnailUrl);
    await page.reload();
    expect((await allowed).status()).toBe(200);
    await expect(page.locator("#thumbnail")).toHaveJSProperty("naturalWidth", 1);
    expect(reads).toBe(1);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
