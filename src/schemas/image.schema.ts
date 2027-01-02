// src/schemas/image.schema.ts

import { z } from "zod";

// ─── Upload schemas ───────────────────────────────────────────────
// Defines the SHAPE of the text fields that come alongside the file
// In a multipart form upload, these arrive as text fields, not JSON

export const uploadImageSchema = z.object({
  ownerType: z
    .string()
    .min(1, "ownerType is required")
    .refine(
      (val) => ["user", "course", "assignment", "platform"].includes(val),
      { message: "ownerType must be one of: user, course, assignment, platform" }
    ),

  ownerId: z
    .string()
    .uuid("ownerId must be a valid UUID"),
});

// Extract the TypeScript type from the schema — keeps them in sync
export type UploadImageInput = z.infer<typeof uploadImageSchema>;

// ─── Retrieve schemas ─────────────────────────────────────────────
// GET /images/:id?w=320
// Two separate schemas: one for the route param, one for the query string

// Validates that :id is a proper UUID — rejects garbage before it hits the DB
export const retrieveImageParamsSchema = z.object({
  id: z
    .string()
    .uuid("id must be a valid UUID"),
});

export type RetrieveImageParams = z.infer<typeof retrieveImageParamsSchema>;

// Validates optional ?w= query parameter
// Query params arrive as strings, so we validate the string value
// Only allow widths that match our VARIANT_WIDTHS from image.service.ts
// Using .refine() instead of .enum() — same pattern as ownerType above

export const retrieveImageQuerySchema = z.object({
  w: z
    .string()
    .regex(/^\d+$/, "w must be a positive integer")
    .optional(),
});

export type RetrieveImageQuery = z.infer<typeof retrieveImageQuerySchema>;