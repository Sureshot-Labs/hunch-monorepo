import { z } from "zod";

import { CATALOG_ONLY_VENUES, TRADE_ADAPTER_VENUES } from "@hunch/shared";
export const zVenue = z.enum(TRADE_ADAPTER_VENUES);
// Read contracts only. Do not silently authorize legacy trading schemas.
export const zCatalogVenue = z.enum([
  ...TRADE_ADAPTER_VENUES,
  ...CATALOG_ONLY_VENUES,
]);

export const zEthAddress = z
  .string()
  .regex(/^0x[a-fA-F0-9]{40}$/, "Invalid wallet address format");

export const zEthAddressRequired = z.preprocess(
  (v) => (v == null ? "" : v),
  z
    .string()
    .min(1, "walletAddress is required")
    .regex(/^0x[a-fA-F0-9]{40}$/, "Invalid wallet address format"),
);

export const zBytes32 = z
  .string()
  .regex(/^0x[a-fA-F0-9]{64}$/, "Invalid bytes32 format");

export const zNonEmptyString = (message: string) => z.string().min(1, message);

export const zRequiredString = (message: string) =>
  z.preprocess((v) => (v == null ? "" : v), z.string().min(1, message));

export const zCsvString = (message: string) =>
  z
    .string()
    .min(1, message)
    .transform((s) =>
      s
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean),
    );
