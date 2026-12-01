import { createHash } from "node:crypto";
import {
  checkAvatarContent,
  AVATAR_MAX_FILTER_BYTES,
} from "./social-content-filter.js";
import { eraseObjectVersions } from "./content-storage-erasure.js";
import { randomUUID } from "node:crypto";

import {
  CopyObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { tx, type Pool } from "@hunch/infra";
import { imageSize } from "image-size";

import { getContentServiceRuntime } from "../content-service-runtime.js";
import type { DbQuery } from "../db.js";
import {
  contentAssetCompleteBodySchema,
  contentAssetCreateBodySchema,
  contentAssetUpdateBodySchema,
  type ContentAssetCompleteBody,
  type ContentAssetCreateBody,
  type ContentAssetUpdateBody,
} from "../schemas/content.js";
import { ContentError } from "./content-errors.js";
import { contentAssetPublicUrl } from "./content-asset-url.js";
import {
  enqueueContentStorageDeletion as enqueueStorageDeletion,
  stagingDeletionAvailableAt as computeStagingDeletionAvailableAt,
} from "./content-asset-deletion.js";
import {
  contentActorAdminId,
  normalizeContentActor,
  userContentActor,
  type ContentActor,
  type ContentActorInput,
} from "./content-actor.js";

type AssetRow = {
  id: string;
  status: ContentAsset["status"];
  kind: ContentAsset["kind"];
  storage_key: string;
  public_url: string | null;
  original_filename: string;
  mime_type: string;
  byte_size: string | number | bigint | null;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  checksum_sha256: string | null;
  default_alt: string | null;
  default_caption: string | null;
  credit_name: string | null;
  credit_url: string | null;
  focal_x: string | number | null;
  focal_y: string | number | null;
  metadata: Record<string, unknown>;
  created_by_admin_id: string | null;
  owner_user_id?: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  ready_at: Date | string | null;
  deleted_at: Date | string | null;
};

export type ContentAsset = {
  id: string;
  status: "pending" | "verifying" | "ready" | "failed" | "deleted";
  kind: "image" | "video" | "audio" | "file";
  storageKey: string;
  publicUrl: string | null;
  originalFilename: string;
  mimeType: string;
  byteSize: number | null;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  checksumSha256: string | null;
  defaultAlt: string | null;
  defaultCaption: string | null;
  creditName: string | null;
  creditUrl: string | null;
  focalX: number | null;
  focalY: number | null;
  metadata: Record<string, unknown>;
  createdByAdminId: string | null;
  createdAt: string;
  updatedAt: string;
  readyAt: string | null;
  deletedAt: string | null;
};

export type ContentAssetUploadIntent = {
  asset: ContentAsset;
  upload: {
    method: "PUT";
    url: string;
    headers: Record<string, string>;
    expiresAt: string;
  };
};

const ASSET_COLUMNS = `
  id, status, kind, storage_key, public_url, original_filename, mime_type,
  byte_size, width, height, duration_ms, checksum_sha256, default_alt,
  default_caption, credit_name, credit_url, focal_x, focal_y, metadata,
  created_by_admin_id, owner_user_id, created_at, updated_at, ready_at, deleted_at
`;

// Account erasure can clear owner_user_id without removing an image retained
// by the CMS. The original social-upload markers survive that FK update.
export const EDITORIAL_CONTENT_ASSET_SQL = `owner_user_id is null
  and not (metadata ? 'socialUploadPolicy' or metadata ? 'avatarModerationConsentVersion')`;

const ALLOWED_MIME_BY_KIND: Record<ContentAsset["kind"], Set<string>> = {
  image: new Set([
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/avif",
    "image/gif",
  ]),
  video: new Set(["video/mp4", "video/webm"]),
  audio: new Set([
    "audio/mpeg",
    "audio/mp4",
    "audio/ogg",
    "audio/wav",
    "audio/webm",
  ]),
  file: new Set([
    "application/pdf",
    "application/zip",
    "text/plain",
    "text/csv",
    "application/json",
    "text/vtt",
  ]),
};

const MAX_BYTES_BY_KIND: Record<ContentAsset["kind"], number> = {
  image: 20_000_000,
  video: 500_000_000,
  audio: 100_000_000,
  file: 100_000_000,
};

const CONTENT_CHECKSUM_HEADER = "x-amz-checksum-sha256";

const IMAGE_MIME_BY_DETECTED_TYPE: Record<string, string> = {
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
};

const EXTENSION_BY_MIME: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "image/gif": ".gif",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/ogg": ".ogg",
  "audio/wav": ".wav",
  "audio/webm": ".webm",
  "application/pdf": ".pdf",
  "application/zip": ".zip",
  "text/plain": ".txt",
  "text/csv": ".csv",
  "application/json": ".json",
  "text/vtt": ".vtt",
};

const MAX_IMAGE_DIMENSION = 20_000;
const MAX_IMAGE_PIXELS = 100_000_000;

function iso(value: Date | string | null): string | null {
  if (value == null) return null;
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function requiredIso(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function assetFromRow(row: AssetRow): ContentAsset {
  return {
    id: row.id,
    status: row.status,
    kind: row.kind,
    storageKey: row.storage_key,
    publicUrl: row.public_url,
    originalFilename: row.original_filename,
    mimeType: row.mime_type,
    byteSize: row.byte_size == null ? null : Number(row.byte_size),
    width: row.width,
    height: row.height,
    durationMs: row.duration_ms,
    checksumSha256: row.checksum_sha256,
    defaultAlt: row.default_alt,
    defaultCaption: row.default_caption,
    creditName: row.credit_name,
    creditUrl: row.credit_url,
    focalX: row.focal_x == null ? null : Number(row.focal_x),
    focalY: row.focal_y == null ? null : Number(row.focal_y),
    metadata: row.metadata,
    createdByAdminId: row.created_by_admin_id,
    createdAt: requiredIso(row.created_at),
    updatedAt: requiredIso(row.updated_at),
    readyAt: iso(row.ready_at),
    deletedAt: iso(row.deleted_at),
  };
}

async function insertContentAssetAudit(
  db: DbQuery,
  input: {
    action: string;
    assetId: string;
    actor: ContentActor;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  await db.query(
    `
      insert into content_audit_events (
        action, asset_id, actor_admin_id, actor_kind,
        actor_service_principal_id, actor_label, metadata, actor_user_id
      ) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
    `,
    [
      input.action,
      input.assetId,
      contentActorAdminId(input.actor),
      input.actor.kind,
      input.actor.kind === "service" ? input.actor.id : null,
      input.actor.label,
      JSON.stringify(input.metadata ?? {}),
      input.actor.kind === "user" ? input.actor.id : null,
    ],
  );
}

function storageConfigured(): boolean {
  return getContentServiceRuntime().assetStorageConfigured;
}

let storageClient: S3Client | null = null;

function requireStorage(): S3Client {
  const config = getContentServiceRuntime();
  if (!storageConfigured()) {
    throw new ContentError(
      "content_storage_unavailable",
      "Content object storage is not configured",
      503,
    );
  }
  const staticCredentials = config.assetStaticCredentialsConfigured
    ? {
        credentials: {
          accessKeyId: config.assetS3AccessKeyId,
          secretAccessKey: config.assetS3SecretAccessKey,
        },
      }
    : {};
  storageClient ??= new S3Client({
    ...(config.assetS3Endpoint ? { endpoint: config.assetS3Endpoint } : {}),
    region: config.assetS3Region,
    forcePathStyle: config.assetS3ForcePathStyle,
    ...staticCredentials,
  });
  return storageClient;
}

function extensionForMime(mimeType: string): string {
  const extension = EXTENSION_BY_MIME[mimeType.toLowerCase()];
  if (!extension) throw new Error(`Missing extension mapping for ${mimeType}`);
  return extension;
}

function stagingStorageKey(assetId: string, mimeType: string): string {
  return `content-staging/${assetId}${extensionForMime(mimeType)}`;
}

function publicStorageKey(
  assetId: string,
  mimeType: string,
  checksumSha256: string,
): string {
  return `content/${checksumSha256.slice(0, 2)}/${assetId}-${checksumSha256.slice(0, 16)}${extensionForMime(mimeType)}`;
}

function assertUploadPolicy(
  body: ContentAssetCreateBody,
  maximumBytes = MAX_BYTES_BY_KIND[body.kind],
) {
  if (!ALLOWED_MIME_BY_KIND[body.kind].has(body.mimeType.toLowerCase())) {
    throw new ContentError(
      "content_asset_kind_mismatch",
      `MIME type ${body.mimeType} is not allowed for ${body.kind}`,
      422,
    );
  }
  if (body.expectedByteSize > maximumBytes) {
    throw new ContentError(
      "content_asset_kind_mismatch",
      `${body.kind} exceeds the ${maximumBytes} byte limit`,
      413,
    );
  }
}

export async function createContentAssetUpload(
  pool: Pool,
  rawBody: ContentAssetCreateBody,
  actorInput: ContentActorInput,
  userPolicy?: { maximumBytes: number; revision: string },
): Promise<ContentAssetUploadIntent> {
  const actor = normalizeContentActor(actorInput);
  const config = getContentServiceRuntime();
  const body = contentAssetCreateBodySchema.parse(rawBody);
  if (actor.kind === "user" && (!userPolicy || body.kind !== "image")) {
    throw new ContentError(
      "content_asset_kind_mismatch",
      "A user image upload requires its policy",
      400,
    );
  }
  if (actor.kind === "user") {
    if (!body.avatarModerationConsent)
      throw new ContentError(
        "avatar_consent_required",
        "Permission is required for the photo safety check",
        422,
      );
    if (
      !["image/jpeg", "image/png"].includes(body.mimeType.toLowerCase()) ||
      body.expectedByteSize > AVATAR_MAX_FILTER_BYTES
    )
      throw new ContentError(
        "avatar_unsupported",
        "Choose a JPEG or PNG smaller than 5 MB",
        422,
      );
  }
  assertUploadPolicy(
    body,
    actor.kind === "user" ? userPolicy?.maximumBytes : undefined,
  );
  const client = requireStorage();
  const assetId = randomUUID();
  const key = stagingStorageKey(assetId, body.mimeType);
  const encodedChecksum = Buffer.from(body.checksumSha256, "hex").toString(
    "base64",
  );
  const command = new PutObjectCommand({
    Bucket: config.assetS3Bucket,
    Key: key,
    // Bind the payload with the checksum rather than Content-Length. Browsers
    // own Content-Length and cannot reliably reproduce a caller-signed header.
    // Completion independently verifies both the stored size and checksum.
    ContentType: body.mimeType,
    ChecksumSHA256: encodedChecksum,
  });
  const expiresAt = new Date(Date.now() + config.assetUploadTtlSec * 1_000);
  const url = await getSignedUrl(client, command, {
    expiresIn: config.assetUploadTtlSec,
    // The browser sends this header from the upload intent, so it must remain
    // in X-Amz-SignedHeaders instead of being hoisted into the query string.
    unhoistableHeaders: new Set([CONTENT_CHECKSUM_HEADER]),
  });
  const asset = await tx(pool, async (db) => {
    if (actor.kind === "user") {
      const owner = await db.query(
        `select id from users where id=$1 and is_active and social_suspended_at is null for share`,
        [actor.id],
      );
      if (!owner.rows[0])
        throw new ContentError(
          "content_asset_not_found",
          "Profile unavailable",
          403,
        );
    }
    const { rows } = await db.query<AssetRow>(
      `
        insert into content_assets (
          id, status, kind, storage_key, public_url, original_filename, mime_type,
          byte_size, checksum_sha256, default_alt, default_caption, credit_name,
          credit_url, metadata, created_by_admin_id, owner_user_id
        ) values (
          $1, 'pending', $2, $3, null, $4, $5, $6, $7, $8, $9, $10, $11,
          $12::jsonb, $13, $14
        )
        returning ${ASSET_COLUMNS}
      `,
      [
        assetId,
        body.kind,
        key,
        body.originalFilename,
        body.mimeType.toLowerCase(),
        body.expectedByteSize,
        body.checksumSha256,
        body.defaultAlt ?? null,
        body.defaultCaption ?? null,
        body.creditName ?? null,
        body.creditUrl ?? null,
        JSON.stringify({
          ...(actor.kind === "user"
            ? {
                socialUploadPolicy: userPolicy,
                avatarModerationConsentVersion: 1,
              }
            : (body.metadata ?? {})),
          uploadExpiresAt: expiresAt.toISOString(),
        }),
        contentActorAdminId(actor),
        actor.kind === "user" ? actor.id : null,
      ],
    );
    await insertContentAssetAudit(db, {
      action: "asset.upload_created",
      assetId,
      actor,
    });
    return rows[0];
  });
  return {
    asset: assetFromRow(asset),
    upload: {
      method: "PUT",
      url,
      headers: {
        "content-type": body.mimeType.toLowerCase(),
        [CONTENT_CHECKSUM_HEADER]: encodedChecksum,
      },
      expiresAt: expiresAt.toISOString(),
    },
  };
}

function stagingDeletionAvailableAt(metadata?: Record<string, unknown>): Date {
  return computeStagingDeletionAvailableAt({
    uploadTtlSec: getContentServiceRuntime().assetUploadTtlSec,
    uploadExpiresAt: metadata?.uploadExpiresAt,
  });
}

function encodedChecksum(checksumSha256: string): string {
  return Buffer.from(checksumSha256, "hex").toString("base64");
}

function copySource(key: string): string {
  return [getContentServiceRuntime().assetS3Bucket, ...key.split("/")]
    .map(encodeURIComponent)
    .join("/");
}

async function readObjectPrefix(
  client: S3Client,
  key: string,
): Promise<Buffer> {
  const object = await client.send(
    new GetObjectCommand({
      Bucket: getContentServiceRuntime().assetS3Bucket,
      Key: key,
      Range: "bytes=0-1048575",
    }),
  );
  if (!object.Body) throw new Error("Object body is empty");
  return Buffer.from(await object.Body.transformToByteArray());
}

function hasAsciiAt(bytes: Buffer, offset: number, value: string): boolean {
  return (
    bytes.subarray(offset, offset + value.length).toString("ascii") === value
  );
}

function isUtf8Text(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function bytesMatchMime(mimeType: string, bytes: Buffer): boolean {
  switch (mimeType) {
    case "image/jpeg":
      return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case "image/png":
      return bytes
        .subarray(0, 8)
        .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case "image/gif":
      return hasAsciiAt(bytes, 0, "GIF87a") || hasAsciiAt(bytes, 0, "GIF89a");
    case "image/webp":
      return hasAsciiAt(bytes, 0, "RIFF") && hasAsciiAt(bytes, 8, "WEBP");
    case "image/avif":
      return (
        hasAsciiAt(bytes, 4, "ftyp") &&
        /avi[fs]/.test(bytes.subarray(8, 32).toString("ascii"))
      );
    case "video/mp4":
    case "audio/mp4":
      return hasAsciiAt(bytes, 4, "ftyp");
    case "video/webm":
    case "audio/webm":
      return bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    case "audio/mpeg":
      return (
        hasAsciiAt(bytes, 0, "ID3") ||
        (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)
      );
    case "audio/ogg":
      return hasAsciiAt(bytes, 0, "OggS");
    case "audio/wav":
      return hasAsciiAt(bytes, 0, "RIFF") && hasAsciiAt(bytes, 8, "WAVE");
    case "application/pdf":
      return hasAsciiAt(bytes, 0, "%PDF-");
    case "application/zip":
      return (
        bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) ||
        bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
      );
    case "text/vtt":
      return (
        isUtf8Text(bytes) &&
        bytes.toString("utf8").trimStart().startsWith("WEBVTT")
      );
    case "application/json": {
      if (!isUtf8Text(bytes)) return false;
      const first = bytes.toString("utf8").trimStart()[0];
      return first === "{" || first === "[";
    }
    case "text/plain":
    case "text/csv":
      return isUtf8Text(bytes);
    default:
      return false;
  }
}

async function failAssetVerification(
  pool: Pool,
  assetId: string,
  stagingKey: string,
  targetKey: string,
  issues: string[],
  promotionAttempted = false,
): Promise<void> {
  await tx(pool, async (db) => {
    const { rows } = await db.query<{
      id: string;
      metadata: Record<string, unknown>;
    }>(
      `
        update content_assets
        set status = 'failed', metadata = metadata || $2::jsonb
        where id = $1 and status = 'verifying'
        returning id,metadata
      `,
      [assetId, JSON.stringify({ completionIssues: issues })],
    );
    if (rows[0]) {
      await enqueueStorageDeletion(
        db,
        stagingKey,
        stagingDeletionAvailableAt(rows[0].metadata),
      );
      await enqueueStorageDeletion(db, targetKey, new Date(), {
        reopenAfterPossibleWrite: promotionAttempted,
      });
      return;
    }
    const { rows: currentRows } = await db.query<{
      status: string;
      metadata: Record<string, unknown>;
    }>("select status,metadata from content_assets where id = $1 for update", [
      assetId,
    ]);
    // A COMMIT acknowledgement can be lost after the database has already
    // made the asset ready. Never delete the promoted public object in that
    // ambiguous state; deleting the staging source remains safe/idempotent.
    if (currentRows[0]?.status === "ready") {
      await enqueueStorageDeletion(
        db,
        stagingKey,
        stagingDeletionAvailableAt(currentRows[0].metadata),
      );
      return;
    }
    if (promotionAttempted) {
      // Account deletion/stale reclaim can remove this object while CopyObject
      // is still in flight. A later completed copy needs a fresh cleanup even
      // when the earlier deletion job completed, or the asset row is gone.
      await enqueueStorageDeletion(db, targetKey, new Date(), {
        reopenAfterPossibleWrite: true,
      });
      await enqueueStorageDeletion(
        db,
        stagingKey,
        stagingDeletionAvailableAt(currentRows[0]?.metadata),
      );
    }
  });
}

class AssetVerificationOwnerChanged extends Error {}

export async function completeContentAssetUpload(
  pool: Pool,
  assetId: string,
  rawBody: ContentAssetCompleteBody,
  actorInput: ContentActorInput = null,
  verifyAvatar: (bytes: Uint8Array) => Promise<void> = checkAvatarContent,
): Promise<ContentAsset> {
  const actor = normalizeContentActor(actorInput);
  const body = contentAssetCompleteBodySchema.parse(rawBody);
  const client = requireStorage();
  const claim = await tx(pool, async (db) => {
    const { rows } = await db.query<AssetRow>(
      `select ${ASSET_COLUMNS} from content_assets where id = $1 for update`,
      [assetId],
    );
    const existing = rows[0];
    if (
      !existing ||
      existing.status === "deleted" ||
      (actor.kind === "user" && existing.owner_user_id !== actor.id)
    ) {
      throw new ContentError(
        "content_asset_not_found",
        "Content asset not found",
        404,
      );
    }
    if (existing.status === "ready") {
      if (
        Number(existing.byte_size) !== body.byteSize ||
        existing.checksum_sha256 !== body.checksumSha256
      ) {
        throw new ContentError(
          "content_asset_complete_mismatch",
          "Completed asset parameters do not match the original upload",
          409,
        );
      }
      return { existing, ready: true as const };
    }
    if (existing.status !== "pending") {
      throw new ContentError(
        "content_asset_busy",
        "Content asset is already being verified or has failed",
        409,
      );
    }
    if (!existing.checksum_sha256) {
      throw new ContentError(
        "content_asset_not_ready",
        "A checksum is required before an asset can be verified",
        422,
      );
    }
    const targetKey = publicStorageKey(
      existing.id,
      existing.mime_type,
      existing.checksum_sha256,
    );
    const { rows: claimedRows } = await db.query<AssetRow>(
      `
        update content_assets
        set
          status = 'verifying',
          metadata = metadata || $2::jsonb
        where id = $1 and status = 'pending'
        returning ${ASSET_COLUMNS}
      `,
      [assetId, JSON.stringify({ verificationTargetKey: targetKey })],
    );
    if (!claimedRows[0]) {
      throw new ContentError(
        "content_asset_busy",
        "Content asset verification was claimed concurrently",
        409,
      );
    }
    return { existing: claimedRows[0], ready: false as const, targetKey };
  });
  if (claim.ready) return assetFromRow(claim.existing);

  const existing = claim.existing;
  const requiresAvatarCheck = existing.owner_user_id != null;
  const targetKey = claim.targetKey;
  const checksumSha256 = existing.checksum_sha256;
  if (!checksumSha256) {
    throw new Error("Claimed content asset is missing its required checksum");
  }
  const issues: string[] = [];
  let verifiedWidth: number | null = null;
  let verifiedHeight: number | null = null;
  let verifiedVersionId: string | undefined;
  let verifiedETag: string | undefined;
  let avatarBytes: Buffer | undefined;
  async function inspectStorage<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (
        (error as { $metadata?: { httpStatusCode?: number } })?.$metadata
          ?.httpStatusCode === 404
      )
        throw error;
      throw new ContentError(
        "content_storage_unavailable",
        "Photo storage is temporarily unavailable; retry this upload",
        503,
      );
    }
  }
  try {
    const head = await inspectStorage(() =>
      client.send(
        new HeadObjectCommand({
          Bucket: getContentServiceRuntime().assetS3Bucket,
          Key: existing.storage_key,
          ChecksumMode: "ENABLED",
        }),
      ),
    );
    verifiedVersionId = head.VersionId;
    verifiedETag = head.ETag;
    const storedSize = Number(head.ContentLength ?? -1);
    const storedType = head.ContentType?.toLowerCase() ?? "";
    if (
      storedSize !== body.byteSize ||
      storedSize !== Number(existing.byte_size)
    ) {
      issues.push("uploaded byte size does not match the upload intent");
    }
    if (storedType !== existing.mime_type.toLowerCase()) {
      issues.push("uploaded MIME type does not match the upload intent");
    }
    if (body.checksumSha256 !== existing.checksum_sha256) {
      issues.push("reported checksum does not match the upload intent");
    }
    const expectedChecksum = encodedChecksum(checksumSha256);
    if (!head.ChecksumSHA256) {
      issues.push(
        "object storage did not return a verifiable SHA-256 checksum",
      );
    } else if (head.ChecksumSHA256 !== expectedChecksum) {
      issues.push("uploaded checksum does not match the upload intent");
    }

    let prefix: Buffer;
    if (requiresAvatarCheck) {
      const object = await inspectStorage(() =>
        client.send(
          new GetObjectCommand({
            Bucket: getContentServiceRuntime().assetS3Bucket,
            Key: existing.storage_key,
            VersionId: verifiedVersionId,
            IfMatch: verifiedETag,
            Range: `bytes=0-${AVATAR_MAX_FILTER_BYTES}`,
          }),
        ),
      );
      const objectBody = object.Body;
      if (!objectBody)
        throw new ContentError(
          "content_storage_unavailable",
          "Photo storage did not return the image; retry this upload",
          503,
        );
      avatarBytes = Buffer.from(
        await inspectStorage(() => objectBody.transformToByteArray()),
      );
      if (
        avatarBytes.length > AVATAR_MAX_FILTER_BYTES ||
        createHash("sha256").update(avatarBytes).digest("hex") !==
          checksumSha256
      )
        issues.push("avatar bytes do not match the upload intent");
      prefix = avatarBytes;
    } else {
      prefix = await inspectStorage(() =>
        readObjectPrefix(client, existing.storage_key),
      );
    }
    if (!bytesMatchMime(existing.mime_type.toLowerCase(), prefix)) {
      issues.push("uploaded bytes do not match the declared MIME type");
    }
    if (existing.kind === "image") {
      const dimensions = imageSize(prefix);
      if (!dimensions.width || !dimensions.height) {
        throw new Error("Image dimensions are unavailable");
      }
      const width = dimensions.width;
      const height = dimensions.height;
      const detectedMime = dimensions.type
        ? IMAGE_MIME_BY_DETECTED_TYPE[dimensions.type]
        : null;
      if (!detectedMime || detectedMime !== existing.mime_type.toLowerCase()) {
        issues.push("uploaded image bytes do not match the declared MIME type");
      }
      verifiedWidth = width;
      verifiedHeight = height;
      if (
        width > MAX_IMAGE_DIMENSION ||
        height > MAX_IMAGE_DIMENSION ||
        width * height > MAX_IMAGE_PIXELS
      ) {
        issues.push("uploaded image exceeds the safe dimension or pixel limit");
      }
      if (body.width && body.width !== width) {
        issues.push("reported image width does not match the uploaded object");
      }
      if (body.height && body.height !== height) {
        issues.push("reported image height does not match the uploaded object");
      }
    }
  } catch (error) {
    if (
      error instanceof ContentError &&
      error.code === "content_storage_unavailable"
    ) {
      await pool.query(
        `update content_assets set status='pending' where id=$1 and status='verifying'
          and storage_key=$2 and metadata->>'verificationTargetKey'=$3`,
        [assetId, existing.storage_key, targetKey],
      );
      throw error;
    }
    issues.push(
      `uploaded object could not be inspected: ${
        error instanceof Error ? error.message.slice(0, 1_000) : "unknown error"
      }`,
    );
  }
  if (issues.length > 0) {
    const publicIssues = issues.map((issue) =>
      issue.startsWith("uploaded object could not be inspected:")
        ? "uploaded object could not be inspected"
        : issue,
    );
    await failAssetVerification(
      pool,
      assetId,
      existing.storage_key,
      targetKey,
      publicIssues,
    );
    throw new ContentError(
      "content_asset_not_ready",
      "Uploaded object failed verification",
      422,
      publicIssues,
    );
  }
  if (requiresAvatarCheck) {
    try {
      if (
        existing.metadata.avatarModerationConsentVersion !== 1 ||
        !avatarBytes
      )
        throw new ContentError(
          "avatar_consent_required",
          "Permission is required for the photo safety check",
          422,
        );
      await verifyAvatar(avatarBytes);
    } catch (error) {
      if (
        error instanceof ContentError &&
        error.code === "avatar_check_unavailable"
      ) {
        // Retry the same private upload; provider outages do not label a user as abusive.
        await pool.query(
          `update content_assets set status='pending' where id=$1 and status='verifying'
            and storage_key=$2 and metadata->>'verificationTargetKey'=$3`,
          [assetId, existing.storage_key, targetKey],
        );
      } else {
        await failAssetVerification(
          pool,
          assetId,
          existing.storage_key,
          targetKey,
          ["photo safety check rejected"],
        );
      }
      throw error;
    }
  }
  const promotionIntent = randomUUID();
  // Persist before sending the remote write. Only an acknowledged request may
  // remove its own intent; process death leaves a durable worker obligation.
  await tx(pool, (db) =>
    db.query(
      `insert into content_promotion_intents(id,asset_id,storage_key) values($1,$2,$3)`,
      [promotionIntent, assetId, targetKey],
    ),
  );
  try {
    await client.send(
      new CopyObjectCommand({
        Bucket: getContentServiceRuntime().assetS3Bucket,
        Key: targetKey,
        CopySource:
          copySource(existing.storage_key) +
          (verifiedVersionId
            ? `?versionId=${encodeURIComponent(verifiedVersionId)}`
            : ""),
        CopySourceIfMatch: verifiedETag,
        ChecksumAlgorithm: "SHA256",
        MetadataDirective: "REPLACE",
        ContentType: existing.mime_type,
        // User media must revalidate in browsers after erasure. Keep a short
        // shared-cache lifetime; the worker also invalidates CloudFront.
        CacheControl: existing.owner_user_id
          ? "public, max-age=0, s-maxage=300, must-revalidate"
          : "public, max-age=31536000, immutable",
      }),
    );
    const promotedHead = await client.send(
      new HeadObjectCommand({
        Bucket: getContentServiceRuntime().assetS3Bucket,
        Key: targetKey,
        ChecksumMode: "ENABLED",
      }),
    );
    if (
      Number(promotedHead.ContentLength ?? -1) !== body.byteSize ||
      promotedHead.ChecksumSHA256 !== encodedChecksum(checksumSha256)
    ) {
      throw new Error("Promoted object failed immutable copy verification");
    }
    return await tx(pool, async (db) => {
      // Lifecycle operations lock users before assets. Follow that order, and
      // resolve the current owner after the remote copy: a merge may have
      // transferred this upload and removed the requesting account meanwhile.
      let readyActor = actor;
      if (actor.kind === "user") {
        const { rows: owners } = await db.query<{ id: string }>(
          `select id from users where id=(select owner_user_id from content_assets where id=$1) for key share`,
          [assetId],
        );
        if (!owners[0]) throw new AssetVerificationOwnerChanged();
        readyActor = userContentActor(owners[0].id);
      }
      const { rows: updatedRows } = await db.query<AssetRow>(
        `
          update content_assets
          set
            status = 'ready',
            storage_key = $2,
            public_url = $3,
            byte_size = $4,
            checksum_sha256 = $5,
            width = $6,
            height = $7,
            duration_ms = null,
            ready_at = now(),
            deleted_at = null,
            metadata = metadata - 'verificationTargetKey' - 'completionIssues'
          where id = $1 and status = 'verifying'
            and ($8::uuid is null or owner_user_id=$8)
          returning ${ASSET_COLUMNS}
        `,
        [
          assetId,
          targetKey,
          contentAssetPublicUrl(targetKey),
          body.byteSize,
          checksumSha256,
          verifiedWidth,
          verifiedHeight,
          readyActor.kind === "user" ? readyActor.id : null,
        ],
      );
      if (!updatedRows[0]) {
        if (actor.kind === "user") throw new AssetVerificationOwnerChanged();
        throw new ContentError(
          "content_asset_busy",
          "Content asset changed while verification was in progress",
          409,
        );
      }
      await db.query(`delete from content_promotion_intents where id=$1`, [
        promotionIntent,
      ]);
      await enqueueStorageDeletion(
        db,
        existing.storage_key,
        stagingDeletionAvailableAt(existing.metadata),
      );
      await insertContentAssetAudit(db, {
        action: "asset.ready",
        assetId,
        actor: readyActor,
      });
      return assetFromRow(updatedRows[0]);
    });
  } catch (error) {
    if (error instanceof AssetVerificationOwnerChanged) {
      // Ownership can change while waiting for the user lock. Preserve the
      // verified bytes and let the current owner retry instead of permanently
      // failing/erasing a valid transferred avatar. Deleted assets still take
      // the normal late-copy cleanup path below.
      const reset = await pool.query(
        `update content_assets set status='pending' where id=$1 and status='verifying'
          and storage_key=$2 and metadata->>'verificationTargetKey'=$3 returning id`,
        [assetId, existing.storage_key, targetKey],
      );
      if (reset.rowCount) {
        throw new ContentError(
          "content_asset_busy",
          "Asset ownership changed; retry completion from the current account",
          409,
        );
      }
    }
    await failAssetVerification(
      pool,
      assetId,
      existing.storage_key,
      targetKey,
      ["asset promotion failed"],
      true,
    );
    if (error instanceof AssetVerificationOwnerChanged)
      throw new ContentError(
        "content_asset_busy",
        "Content asset changed while verification was in progress",
        409,
      );
    if (error instanceof ContentError) throw error;
    throw new ContentError(
      "content_asset_not_ready",
      "Uploaded object could not be promoted safely",
      502,
      ["asset promotion failed"],
    );
  }
}

export async function getContentAsset(
  db: DbQuery,
  assetId: string,
): Promise<ContentAsset | null> {
  const { rows } = await db.query<AssetRow>(
    `select ${ASSET_COLUMNS} from content_assets where id = $1 limit 1`,
    [assetId],
  );
  return rows[0] ? assetFromRow(rows[0]) : null;
}

export async function updateContentAsset(
  pool: Pool,
  assetId: string,
  rawBody: ContentAssetUpdateBody,
  actorInput: ContentActorInput,
): Promise<ContentAsset> {
  const actor = normalizeContentActor(actorInput);
  const body = contentAssetUpdateBodySchema.parse(rawBody);
  return tx(pool, async (db) => {
    const { rows } = await db.query<AssetRow>(
      `
        update content_assets
        set
          default_alt = case when $2 then $3 else default_alt end,
          default_caption = case when $4 then $5 else default_caption end,
          credit_name = case when $6 then $7 else credit_name end,
          credit_url = case when $8 then $9 else credit_url end,
          focal_x = case when $10 then $11 else focal_x end,
          focal_y = case when $12 then $13 else focal_y end
        where id = $1 and status <> 'deleted'
        returning ${ASSET_COLUMNS}
      `,
      [
        assetId,
        body.defaultAlt !== undefined,
        body.defaultAlt ?? null,
        body.defaultCaption !== undefined,
        body.defaultCaption ?? null,
        body.creditName !== undefined,
        body.creditName ?? null,
        body.creditUrl !== undefined,
        body.creditUrl ?? null,
        body.focalX !== undefined,
        body.focalX ?? null,
        body.focalY !== undefined,
        body.focalY ?? null,
      ],
    );
    if (!rows[0]) {
      throw new ContentError(
        "content_asset_not_found",
        "Content asset not found",
        404,
      );
    }
    await insertContentAssetAudit(db, {
      action: "asset.metadata_updated",
      assetId,
      actor,
    });
    return assetFromRow(rows[0]);
  });
}

function encodeAssetCursor(at: string, id: string): string {
  return Buffer.from(
    JSON.stringify({ kind: "asset", at, id }),
    "utf8",
  ).toString("base64url");
}

function decodeAssetCursor(raw: string): { at: string; id: string } {
  try {
    const value = JSON.parse(
      Buffer.from(raw, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    if (
      value.kind !== "asset" ||
      typeof value.at !== "string" ||
      !Number.isFinite(new Date(value.at).getTime()) ||
      typeof value.id !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        value.id,
      )
    ) {
      throw new Error("invalid asset cursor");
    }
    return { at: value.at, id: value.id };
  } catch {
    throw new ContentError(
      "content_cursor_invalid",
      "Invalid asset cursor",
      400,
    );
  }
}

export async function listContentAssets(
  db: DbQuery,
  inputs: {
    limit: number;
    cursor?: string;
    kind?: ContentAsset["kind"];
    status?: ContentAsset["status"];
    editorialOnly?: boolean;
  },
): Promise<{ items: ContentAsset[]; nextCursor: string | null }> {
  const values: unknown[] = [];
  const where: string[] = inputs.editorialOnly
    ? [EDITORIAL_CONTENT_ASSET_SQL]
    : [];
  if (inputs.kind) {
    values.push(inputs.kind);
    where.push(`kind = $${values.length}`);
  }
  if (inputs.status) {
    values.push(inputs.status);
    where.push(`status = $${values.length}`);
  }
  const cursor = inputs.cursor ? decodeAssetCursor(inputs.cursor) : null;
  if (cursor) {
    values.push(cursor.at, cursor.id);
    where.push(
      `(created_at, id) < ($${values.length - 1}::timestamptz, $${values.length}::uuid)`,
    );
  }
  values.push(inputs.limit + 1);
  const { rows } = await db.query<AssetRow>(
    `
      select ${ASSET_COLUMNS}
      from content_assets
      ${where.length > 0 ? `where ${where.join(" and ")}` : ""}
      order by created_at desc, id desc
      limit $${values.length}
    `,
    values,
  );
  const hasMore = rows.length > inputs.limit;
  const items = rows.slice(0, inputs.limit).map(assetFromRow);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      hasMore && last ? encodeAssetCursor(last.createdAt, last.id) : null,
  };
}

export async function deleteContentAsset(
  pool: Pool,
  assetId: string,
  actorInput: ContentActorInput = null,
): Promise<ContentAsset> {
  const actor = normalizeContentActor(actorInput);
  return tx(pool, async (db) => {
    const { rows } = await db.query<AssetRow>(
      `select ${ASSET_COLUMNS} from content_assets where id = $1 for update`,
      [assetId],
    );
    const existing = rows[0];
    if (
      !existing ||
      (actor.kind === "user" && existing.owner_user_id !== actor.id)
    ) {
      throw new ContentError(
        "content_asset_not_found",
        "Content asset not found",
        404,
      );
    }
    if (existing.status === "deleted") return assetFromRow(existing);
    if (existing.status === "verifying") {
      throw new ContentError(
        "content_asset_busy",
        "Wait for asset verification to finish before deleting it",
        409,
      );
    }
    const { rows: usageRows } = await db.query<{ count: string }>(
      `select ((select count(*) from content_asset_usages where asset_id = $1)
        + (select count(*) from users where avatar_asset_id = $1)
        + (select count(*) from curated_feed_profiles where avatar_asset_id = $1)
        + (select count(*) from curated_feed_posts where status='published' and author_avatar_asset_id=$1))::text as count`,
      [assetId],
    );
    if (Number(usageRows[0]?.count ?? 0) > 0) {
      throw new ContentError(
        "content_asset_in_use",
        "Content asset is referenced by an article, profile, or published post",
        409,
      );
    }
    const { rows: updatedRows } = await db.query<AssetRow>(
      `
        update content_assets
        set status = 'deleted', deleted_at = now()
        where id = $1
        returning ${ASSET_COLUMNS}
      `,
      [assetId],
    );
    await enqueueStorageDeletion(
      db,
      existing.storage_key,
      existing.storage_key.startsWith("content-staging/")
        ? stagingDeletionAvailableAt(existing.metadata)
        : new Date(),
    );
    const verificationTarget = existing.metadata.verificationTargetKey;
    if (typeof verificationTarget === "string" && verificationTarget) {
      await enqueueStorageDeletion(db, verificationTarget);
    }
    await insertContentAssetAudit(db, {
      action: "asset.deleted",
      assetId,
      actor,
    });
    return assetFromRow(updatedRows[0]);
  });
}

export async function deleteStoredContentObject(
  storageKey: string,
): Promise<void> {
  await eraseObjectVersions(
    requireStorage(),
    getContentServiceRuntime().assetS3Bucket,
    storageKey,
  );
}

export function isContentStorageConfigured(): boolean {
  return storageConfigured();
}

export async function reclaimStaleContentAssetUploads(
  pool: Pool,
  limit: number,
): Promise<number> {
  return tx(pool, async (db) => {
    const { rows } = await db.query<AssetRow>(
      `
        select ${ASSET_COLUMNS}
        from content_assets
        where (
          status = 'verifying' and updated_at < now() - interval '10 minutes'
        ) or (
          status = 'pending' and created_at < now() - interval '24 hours'
        )
        order by updated_at, id
        for update skip locked
        limit $1
      `,
      [limit],
    );
    for (const row of rows) {
      await db.query(
        `
          update content_assets
          set
            status = 'failed',
            metadata = metadata || '{"completionIssues":["upload or verification expired"]}'::jsonb
          where id = $1
        `,
        [row.id],
      );
      await enqueueStorageDeletion(
        db,
        row.storage_key,
        row.storage_key.startsWith("content-staging/")
          ? stagingDeletionAvailableAt(row.metadata)
          : new Date(),
      );
      const target = row.metadata.verificationTargetKey;
      if (typeof target === "string" && target) {
        await enqueueStorageDeletion(db, target);
      }
    }
    return rows.length;
  });
}
