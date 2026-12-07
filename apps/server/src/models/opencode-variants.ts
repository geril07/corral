import { z } from "zod";

export const OpenCodeVariantNames = z
  .array(z.object({ id: z.string().min(1) }))
  .transform((variants) => variants.map((variant) => variant.id));
