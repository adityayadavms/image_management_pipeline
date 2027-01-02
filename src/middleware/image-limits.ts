// src/middleware/image-limits.ts

import { Request, Response, NextFunction } from "express";
import sharp from "sharp";
import { BadRequestError } from "../errors";
import logger from "../logger";

// These match the constants in image.service.ts
const MAX_DIMENSION = 1920;
const MAX_MEGAPIXELS = 4;
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB (matches multer)

export const checkImageLimits = async (
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    if (!req.file) {
      // No file — let the controller handle this error
      next();
      return;
    }

    // ── Size check (belt-and-suspenders with multer) ────────
    if (req.file.size > MAX_FILE_SIZE) {
      throw new BadRequestError(
        `File size ${(req.file.size / 1024 / 1024).toFixed(1)}MB exceeds limit of ${MAX_FILE_SIZE / 1024 / 1024}MB`
      );
    }

    // ── Dimension check via metadata ────────────────────────
    // sharp.metadata() reads ONLY the image header — a few bytes.
    // It does NOT decode the full pixel data, so it's very fast
    // and uses almost no memory. This is why we check here
    // instead of waiting for the service layer.
    const metadata = await sharp(req.file.buffer).metadata();

    if (!metadata.width || !metadata.height) {
      throw new BadRequestError("Could not read image dimensions");
    }

    const megapixels = (metadata.width * metadata.height) / 1_000_000;

    logger.debug(
      {
        width: metadata.width,
        height: metadata.height,
        megapixels: megapixels.toFixed(2),
        size: req.file.size,
      },
      "Image limits check"
    );

    // ── Decision: reject or warn? ───────────────────────────
    // We WARN but don't reject, because the service will downscale.
    // Only reject truly extreme cases (e.g., a 100 megapixel image
    // that would use 400MB RAM just to decode for metadata).
    //
    // The threshold for rejection should be ABOVE the downscale cap,
    // because we CAN handle images up to this size — we just shrink them.
    // Only reject images that are genuinely dangerous to even decode.

    const HARD_REJECT_MEGAPIXELS = 25;  // ~5000×5000
    const HARD_REJECT_DIMENSION = 8000; // no side bigger than 8000px

    if (
      megapixels > HARD_REJECT_MEGAPIXELS ||
      metadata.width > HARD_REJECT_DIMENSION ||
      metadata.height > HARD_REJECT_DIMENSION
    ) {
      throw new BadRequestError(
        `Image too large: ${metadata.width}×${metadata.height} (${megapixels.toFixed(1)}MP). ` +
        `Maximum is ${HARD_REJECT_DIMENSION}px per side and ${HARD_REJECT_MEGAPIXELS}MP total.`
      );
    }

    next();
  } catch (err) {
    next(err);
  }
};