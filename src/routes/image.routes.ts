// src/routes/image.routes.ts

import { Router } from "express";
import { authenticate } from "../middleware/authenticate";
import { authorize } from "../middleware/authorize";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { upload } from "../middleware/upload";
import {
  uploadImageSchema,
  retrieveImageParamsSchema,
  retrieveImageQuerySchema,
} from "../schemas/image.schema";
import { ImageController } from "../controllers/image.controller";
import { ImageService } from "../services/image.service";
import { MinioStorage } from "../storage/minio.storage";
import { checkImageLimits } from "../middleware/image-limits";

const router = Router();

// ── Dependency wiring ──────────────────────────────────────
// Controller needs Service, Service needs Storage
// This is "poor man's dependency injection" — simple and explicit
const storage = new MinioStorage();
const imageService = new ImageService(storage);
const imageController = new ImageController(imageService);

// ── POST /images ───────────────────────────────────────────
// Middleware executes LEFT to RIGHT, each one is a gate:
//
//   authenticate → multer → validateBody → authorize → controller
//   "who?"        "parse"   "valid?"       "allowed?"  "do it"
//
router.post(
  "/images",
  authenticate,                        // 1. Verify JWT → req.user
  upload.single("file"),               // 2. Parse multipart → req.file (10MB multer cap)
  checkImageLimits,                    // 3. NEW: Check pixel dimensions (header only)
  validateBody(uploadImageSchema),     // 4. Validate ownerType + ownerId
  authorize("user", "admin"),          // 5. Check role
  imageController.upload               // 6. Process and store
);

// ── GET /images/:id?w=320 ─────────────────────────────────
// Much simpler than POST — no file upload, no body
//
//   authenticate → validateParams → validateQuery → authorize → controller
//   "who?"        ":id ok?"        "?w= ok?"       "allowed?"   "fetch it"
//
router.get(
  "/images/:id",
  authenticate,                                    // 1. Verify JWT → req.user
  validateParams(retrieveImageParamsSchema),        // 2. Validate :id is a UUID
  validateQuery(retrieveImageQuerySchema),          // 3. Validate ?w= is 320|640|1080 or absent
  authorize("user", "admin"),                       // 4. Check role is allowed
  imageController.retrieve                          // 5. Fetch metadata + sign URL
);

export default router;