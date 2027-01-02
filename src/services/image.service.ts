// src/services/image.service.ts

import crypto from "crypto";
import sharp from "sharp";
import { encode } from "blurhash";
import logger from "../logger";
import { imageRepository } from "../repositories/image.repository";
import { StorageService } from "../storage/storage.interface";
import { NotFoundError } from "../errors";

// The variant widths we generate — covers mobile, tablet, desktop
const VARIANT_WIDTHS = [320, 640, 1080] as const;
const MAX_DIMENSION = 1920;     // No single side wider OR taller than 1920px
const MAX_MEGAPIXELS = 4; 

// Allowed REAL image types (checked via magic bytes, not client mimetype)
const ALLOWED_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

interface IngestResult {
  id: string;
  checksum: string;
  width: number;
  height: number;
  blurhash: string | null;
  variants: Record<string, string>;
  deduplicated: boolean;
}

interface RetrieveResult {
  id: string;
  url: string;
  width: number;
  height: number;
  blurhash: string | null;
  mimeType: string;
}

export class ImageService {
  constructor(private storage: StorageService) {}

  // ─── RETRIEVE ─────────────────────────────────────────────────
  // Fetches image metadata from DB, signs a presigned URL for the
  // requested variant (or the best match), and returns it.
  //
  // Flow: findById → pick variant → sign URL → return metadata + URL

  async retrieve(id: string , w?: string): Promise<RetrieveResult> {

    // ── Step 1: Fetch the record from DB ──────────────────────
    const record = await imageRepository.findById(id);

    if (!record) {
      throw new NotFoundError("Image not found");
    }

    // ── Step 2: Get the variants map ──────────────────────────
    // Stored as JSON in Postgres, Prisma returns it as unknown
    // We know the shape: { "320": "owner/id/hash/320.webp", ... }
    const variants = record.variants as Record<string, string>;

    // Safety check — if variants is empty, something went wrong during upload
    const variantKeys = Object.keys(variants);
    if (variantKeys.length === 0) {
      throw new NotFoundError("Image variants not available");
    }

    // ── Step 3: Pick the right variant ────────────────────────
    let storageKey: string;

    if (w && variants[w]) {
      // Exact match — client asked for ?w=640 and we have a 640 variant
      storageKey = variants[w];
      logger.debug({ width: w, key: storageKey }, "Exact variant match");

    } else if (w) {
      // Client asked for a width we don't have (e.g., ?w=1080 but image was 500px)
      // Pick the nearest variant that is ≤ the requested width
      storageKey = this.pickNearestVariant(variants, parseInt(w, 10));
      logger.debug({ requested: w, key: storageKey }, "Nearest variant selected");

    } else {
      // No ?w= provided — return the largest available variant
      const largest = variantKeys
        .map(Number)
        .sort((a, b) => b - a)[0];
      storageKey = variants[String(largest)];
      logger.debug({ width: largest, key: storageKey }, "Largest variant selected");
    }

    // ── Step 4: Get a presigned URL from storage ──────────────
    // MinIO in dev, R2 in prod — both return a time-limited signed URL
    const url = await this.storage.getReadUrl(storageKey);

    logger.info({ id: record.id, key: storageKey }, "Image retrieved");

    // ── Step 5: Return metadata + URL ─────────────────────────
    return {
      id: record.id,
      url,
      width: record.width,
      height: record.height,
      blurhash: record.blurhash,
      mimeType: record.mimeType,
    };
  }

  // ─── PICK NEAREST VARIANT ───────────────────────────────────
  // When the requested width doesn't exist (e.g., image is 500px so
  // no 1080 variant), find the closest variant ≤ requested width.
  // If none is ≤ (e.g., ?w=100 but smallest is 320), return the smallest.
  //
  // Example:
  //   variants = { "320": "key/320.webp", "640": "key/640.webp" }
  //   requestedWidth = 1080
  //   → returns "key/640.webp" (largest available ≤ 1080)

  private pickNearestVariant(variants: Record<string, string>,requestedWidth: number): string {
    // Parse variant keys as numbers and sort descending
    const widths = Object.keys(variants)
      .map(Number)
      .sort((a, b) => b - a);  // [1080, 640, 320] or [640, 320] etc.

    // Find the first (largest) width that is ≤ requested
    const best = widths.find((w) => w <= requestedWidth);

    if (best !== undefined) {
      return variants[String(best)];
    }

    // Edge case: all variants are larger than requested (e.g., ?w=100)
    // Return the smallest available — better than nothing
    const smallest = widths[widths.length - 1];
    return variants[String(smallest)];
  }

  // ─── INGEST (existing) ──────────────────────────────────────

  async ingest(buffer: Buffer,ownerType: string,ownerId: string): Promise<IngestResult> {

    // ── Step 1: Magic bytes check ──────────────────────────────
    // Dynamic import because file-type is ESM-only
    const { fileTypeFromBuffer } = await import("file-type");
    const typeResult = await fileTypeFromBuffer(buffer);

    if (!typeResult || !ALLOWED_TYPES.has(typeResult.mime)) {
      throw new ImageValidationError(
        `File type ${typeResult?.mime ?? "unknown"} is not allowed`
      );
    }

    logger.debug({ mime: typeResult.mime }, "Magic bytes verified");

    // ── Step 2: Checksum + dedup ───────────────────────────────
    const checksum = crypto
      .createHash("sha256")
      .update(buffer)
      .digest("hex");

    // Check if we already have this exact image
    const existing = await imageRepository.findByChecksum(checksum);
    if (existing) {
      logger.info({ checksum, existingId: existing.id }, "Duplicate detected");
      return {
        id: existing.id,
        checksum: existing.checksum,
        width: existing.width,
        height: existing.height,
        blurhash: existing.blurhash,
        variants: existing.variants as Record<string, string>,
        deduplicated: true,
      };
    }

    // ── Step 3: Sharp processing ───────────────────────────────
    // Get original dimensions
    const metadata = await sharp(buffer).metadata();
    const originalWidth = metadata.width!;
    const originalHeight = metadata.height!;

    logger.debug({ width: originalWidth, height: originalHeight },"Original dimensions");

    let processBuffer = buffer;
    let effectiveWidth = originalWidth;
    let effectiveHeight = originalHeight;

    // Check if ANY dimension exceeds the cap, or total pixels exceed megapixel limit
    const totalMegapixels = (originalWidth * originalHeight) / 1_000_000;
    const needsDownscale =originalWidth > MAX_DIMENSION ||originalHeight > MAX_DIMENSION ||
                                                                totalMegapixels > MAX_MEGAPIXELS;

    if (needsDownscale) {
      logger.info(
        { originalWidth, originalHeight, totalMegapixels: totalMegapixels.toFixed(2) },
        "Image exceeds limits — downscaling source"
      );

      // sharp's .resize({ width, height, fit: "inside" }) shrinks the image
      // so it fits WITHIN the box, keeping aspect ratio.
      // A 320×8000 image → fit inside 1920×1920 → becomes 77×1920
      // A 4000×3000 image → fit inside 1920×1920 → becomes 1920×1440
      const downscaled = await sharp(buffer)
        .resize({
          width: MAX_DIMENSION,
          height: MAX_DIMENSION,
          fit: "inside",            // key: keeps aspect ratio, no cropping
          withoutEnlargement: true, // don't upscale small images
        })
        .rotate()
        .withMetadata({})
        .toBuffer({ resolveWithObject: true });

      processBuffer = downscaled.data;
      effectiveWidth = downscaled.info.width;
      effectiveHeight = downscaled.info.height;

      logger.debug(
        { newWidth: effectiveWidth, newHeight: effectiveHeight },
        "Source downscaled"
      );
    }

    // Generate variant keys and buffers
    // Key format: {ownerType}/{ownerId}/{checksum}/{width}.webp
    const variants: Record<string, string> = {};
    const uploadPromises: Promise<void>[] = [];

    for (const width of VARIANT_WIDTHS) {
      // Don't upscale — if original is 500px wide, skip the 1080 variant
      if (width > effectiveWidth) {
        logger.debug({ width }, "Skipping variant (would upscale)");
        continue;
      }

      // Resize, strip EXIF, convert to WebP
      const variantBuffer = await sharp(processBuffer)
        .resize(width)          // height auto-calculated to keep aspect ratio
        .rotate()               // auto-rotate based on EXIF orientation
        .withMetadata({})       // strip ALL metadata (EXIF, GPS, camera info)  
        .webp({ quality: 80 })  // WebP at 80% quality — good balance
        .toBuffer();

      // Build the storage key (the "path" in MinIO/R2)
      const key = `${ownerType}/${ownerId}/${checksum}/${width}.webp`;
      variants[String(width)] = key;

      // Queue the upload (we'll run them in parallel)
      uploadPromises.push(
        this.storage.put(key, variantBuffer, "image/webp")
      );

      logger.debug(
        { width, size: variantBuffer.length, key },
        "Variant created"
      );
    }


    // ── Fallback: if original is smaller than all VARIANT_WIDTHS ────
    // The image still needs at least one WebP variant stored.
    // We keep the original dimensions (no upscaling) but still convert
    // to WebP for consistent format and smaller file size.
    if (Object.keys(variants).length === 0) {
      logger.info(
        { originalWidth },
        "Image smaller than all variant widths — storing at original size"
      );

      const variantBuffer = await sharp(processBuffer)
        .rotate()
        .withMetadata({})
        .webp({ quality: 80 })
        .toBuffer();

      const key = `${ownerType}/${ownerId}/${checksum}/${originalWidth}.webp`;
      variants[String(originalWidth)] = key;

      uploadPromises.push(
        this.storage.put(key, variantBuffer, "image/webp")
      );

      logger.debug(
        { width: originalWidth, size: variantBuffer.length, key },
        "Original-size variant created"
      );
    }

    // ── Step 4: Blurhash ───────────────────────────────────────
    // Use a small version for speed (32px wide is plenty for a blur)
    let blurhashString: string | null = null;
    try {
      const { data, info } = await sharp(processBuffer)
        .resize(32)
        .ensureAlpha()         // blurhash needs RGBA
        .raw()                 // raw pixel data, not encoded
        .toBuffer({ resolveWithObject: true });

      blurhashString = encode(
        new Uint8ClampedArray(data),
        info.width,
        info.height,
        4,  // x components (detail level)
        3   // y components
      );

      logger.debug({ blurhash: blurhashString }, "Blurhash generated");
    } catch (err) {
      // Blurhash is nice-to-have, not critical — log and continue
      logger.warn(err, "Blurhash generation failed");
    }

    // ── Step 5: Upload variants to storage ─────────────────────
    await Promise.all(uploadPromises);
    logger.info(
      { variantCount: uploadPromises.length },
      "All variants uploaded"
    );

    // ── Step 6: Save metadata to database ──────────────────────
    const record = await imageRepository.create({
      checksum,
      mimeType: typeResult.mime,
      width: effectiveWidth,           // ← was originalWidth
      height: effectiveHeight,         // ← was originalHeight
      size: buffer.length,             // ← original upload size (for analytics)
      blurhash: blurhashString,
      ownerType,
      ownerId,
      variants,
    });

    logger.info({ id: record.id, checksum }, "Image ingested");

    return {
      id: record.id,
      checksum: record.checksum,
      width: record.width,
      height: record.height,
      blurhash: record.blurhash,
      variants: record.variants as Record<string, string>,
      deduplicated: false,
    };
  }
}

// Custom error for image validation failures
export class ImageValidationError extends Error {
  public statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = "ImageValidationError";
  }
}