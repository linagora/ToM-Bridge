import type { Intent, Logger } from "matrix-appservice-bridge";

import { AvatarFetchError, type AvatarUpload, type ISettingsPayload, SynapseAdminRetryMode } from "./types.js";

/** What a failed Matrix request carries, as far as this file reads it. */
type MatrixError = {
  statusCode?: number;
  errcode?: string;
  message?: string;
};

/**
 * Default maximum allowed avatar file size (5MB).
 * Prevents memory exhaustion from malicious or oversized external URLs.
 */
export const DEFAULT_MAX_AVATAR_BYTES: number = 5 * 1024 * 1024;

/**
 * Default timeout for fetching external avatar URLs (10 seconds).
 * Prevents indefinite hangs on slow or unresponsive servers.
 */
export const DEFAULT_AVATAR_FETCH_TIMEOUT_MS = 10_000;

/**
 * Configuration for avatar upload behavior.
 */
export interface AvatarConfig {
  readonly maxSizeBytes: number;
  readonly fetchTimeoutMs: number;
}

/**
 * Interface for Matrix API operations required by the profile updater.
 * Allows for dependency injection and testing.
 */
export interface MatrixApis {
  /**
   * Gets an Intent object for performing actions as a specific user.
   * @param userId - The Matrix user ID
   * @returns Intent object for the user
   */
  getIntent(userId: string): Intent;

  /**
   * Upserts a user via the Synapse admin API.
   * @param userId - The Matrix user ID
   * @param data - User data to update (displayname, avatar_url, etc.)
   */
  adminUpsertUser(userId: string, data: Record<string, string>): Promise<void>;

  /**
   * Uploads content to Matrix using the bot's credentials.
   * Used when the bot cannot masquerade as the target user.
   * @param content - The content buffer to upload
   * @param contentType - MIME type of the content
   * @param fileName - Optional file name
   * @returns The MXC URL of the uploaded content
   */
  botUploadContent(content: Buffer, contentType: string, fileName?: string): Promise<string>;

  /**
   * Reads the profile Matrix shows for a user, not from a cache.
   * @param userId - The Matrix user ID
   */
  getProfile(userId: string): Promise<MatrixProfile>;
}

export interface MatrixProfile {
  displayname?: string;
  avatar_url?: string;
}

/** cozy-stack lists the warnings of a blocked account, and "Blocked" only when it has none. */
const BLOCKED_ACCOUNT_TITLES: ReadonlySet<unknown> = new Set([
  "Blocked",
  "TOS Updated",
  "Twake has been moved",
]);

const MAX_ERROR_BODY_BYTES = 64 * 1024;

/** Any server may be behind an avatar URL, so the size read is capped. */
async function readSmallJson(response: Response): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_ERROR_BODY_BYTES) {
      return null;
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * A blocked account stays so until someone unblocks it, so retrying is useless.
 * cozy-stack answers 402 when a payment is missing, else a 503 that only the
 * title of its error tells from an outage.
 */
async function isBlockedAccount(response: Response): Promise<boolean> {
  if (response.status === 402) {
    return true;
  }
  if (response.status !== 503) {
    return false;
  }
  const errors = await readSmallJson(response).catch(() => null);
  return Array.isArray(errors) && errors.some((error) => BLOCKED_ACCOUNT_TITLES.has(error?.title));
}

/**
 * Handles Matrix profile updates (display name and avatar) with configurable
 * retry strategies using either standard Matrix client API or Synapse admin API.
 *
 * Supports three retry modes:
 * - DISABLED: Only uses standard API, fails if forbidden
 * - FALLBACK: Tries standard API first, falls back to admin API on M_FORBIDDEN
 * - EXCLUSIVE: Only uses admin API
 */
export class MatrixProfileUpdater {
  constructor(
    private readonly apis: MatrixApis,
    private readonly retryMode: SynapseAdminRetryMode,
    private readonly logger: Logger,
    private readonly avatarConfig: AvatarConfig = {
      maxSizeBytes: DEFAULT_MAX_AVATAR_BYTES,
      fetchTimeoutMs: DEFAULT_AVATAR_FETCH_TIMEOUT_MS,
    },
  ) {}

  /**
   * Updates a user's display name in Matrix.
   * Uses either the Synapse admin API or the standard intent API
   * based on the configured retry mode.
   * @param userId - The Matrix user ID to update
   * @param newDisplayname - The new display name to set
   */
  async updateDisplayName(userId: string, newDisplayname: string): Promise<void> {
    this.logger.debug(`Updating display name for ${userId} (retryMode=${this.retryMode})`);

    if (this.retryMode === SynapseAdminRetryMode.EXCLUSIVE) {
      this.logger.debug(`Using admin API exclusively for display name update: ${userId}`);
      await this.#updateDisplayNameAdmin(userId, newDisplayname);
      return;
    }

    const intent = this.apis.getIntent(userId);

    try {
      this.logger.debug(`Attempting standard API display name update for ${userId}`);
      await intent.setDisplayName(newDisplayname);
      this.logger.info(`Updated display name for ${userId} to "${newDisplayname}"`);
    } catch (caught) {
      const err = caught as MatrixError | undefined;
      this.logger.warn(
        `Failed to update display name via standard API for ${userId}: ${
          err?.errcode || err?.message || "Unknown error"
        }`,
      );

      if (
        (err?.errcode === "M_FORBIDDEN" || err?.errcode === "M_EXCLUSIVE") &&
        this.retryMode === SynapseAdminRetryMode.FALLBACK
      ) {
        this.logger.info(`Falling back to admin API for display name ${userId}`);
        await this.#updateDisplayNameAdmin(userId, newDisplayname);
      } else {
        this.logger.error(`Cannot update display name for ${userId}, exhausted all methods`);
        throw err;
      }
    }
  }

  /**
   * Updates a user's display name using the Synapse admin API.
   * This bypasses normal permission checks and requires the bot to have admin privileges.
   * @param userId - The Matrix user ID to update
   * @param newDisplayname - The new display name to set
   */
  async #updateDisplayNameAdmin(userId: string, newDisplayname: string): Promise<void> {
    this.logger.debug(`Calling admin API to update display name for ${userId}`);

    try {
      await this.apis.adminUpsertUser(userId, {
        displayname: newDisplayname,
      });
      this.logger.info(`Updated display name via admin API for ${userId} to "${newDisplayname}"`);
    } catch (error) {
      this.logger.error(
        `Admin API failed to update display name for ${userId}: ${
          error instanceof Error ? error.message : "Unknown error"
        }`,
      );
      throw error;
    }
  }

  /**
   * Downloads an avatar from an external URL and returns the buffer and content type.
   * @param userId - The Matrix user ID (for logging)
   * @param avatarUrl - The HTTP(S) URL to download from
   * @returns Object containing the buffer and content type, or null when the account is blocked
   * @throws {AvatarFetchError} If download times out, exceeds size limit, or HTTP error
   */
  async #downloadAvatar(
    userId: string,
    avatarUrl: string,
  ): Promise<{
    buffer: Buffer;
    contentType: string;
  } | null> {
    this.logger.info(`Downloading avatar from external URL for ${userId}: ${avatarUrl}`);

    const controller = new AbortController();
    // Validate and sanitize timeout value to prevent DoS attacks
    // Ensures timeout is a positive finite number within reasonable bounds
    const timeoutMs = Math.max(
      1000, // Minimum 1 second
      Math.min(
        60_000, // Maximum 60 seconds
        Number(this.avatarConfig.fetchTimeoutMs) || DEFAULT_AVATAR_FETCH_TIMEOUT_MS,
      ),
    );
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(avatarUrl, {
        signal: controller.signal,
      });

      // Reads the body of a 503, so the timeout must still be running
      const blocked = await isBlockedAccount(response);
      clearTimeout(timeout);
      if (blocked) {
        this.logger.warn(`Skipping avatar for ${userId}: ${avatarUrl} belongs to a blocked account`);
        return null;
      }

      if (!response.ok) {
        throw new AvatarFetchError(`HTTP ${response.status}: ${response.statusText}`);
      }

      // Pre-check content-length header if available
      const contentLength = Number(response.headers.get("content-length") || 0);
      if (contentLength > this.avatarConfig.maxSizeBytes) {
        throw new AvatarFetchError(`Avatar too large: ${contentLength} bytes (max ${this.avatarConfig.maxSizeBytes})`);
      }

      const contentType = response.headers.get("content-type") ?? "image/png";

      // Download and validate actual size
      const arrayBuffer = await response.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);

      if (buffer.length > this.avatarConfig.maxSizeBytes) {
        throw new AvatarFetchError(`Avatar too large: ${buffer.length} bytes (max ${this.avatarConfig.maxSizeBytes})`);
      }

      this.logger.debug(`Downloaded avatar for ${userId}: ${buffer.length} bytes, type=${contentType}`);

      return {
        buffer,
        contentType,
      };
    } catch (error) {
      clearTimeout(timeout);

      if (error instanceof Error && error.name === "AbortError") {
        const timeoutError = new AvatarFetchError(`Avatar fetch timed out after ${timeoutMs}ms`);
        this.logger.error(`Failed to download avatar for ${userId} from ${avatarUrl}: ${timeoutError.message}`);
        throw timeoutError;
      }

      this.logger.error(
        `Failed to download avatar for ${userId} from ${avatarUrl}: ${
          error instanceof Error ? error.message : "Unknown error"
        }`,
      );
      throw error;
    }
  }

  /**
   * Resolves an avatar URL to an MXC URL.
   * If the URL is already an MXC URL, returns it as-is.
   * If the URL is an HTTP/HTTPS URL, downloads with timeout and size validation,
   * then uploads it to Synapse using appropriate credentials based on retry mode.
   * @param userId - The Matrix user ID (used for logging and intent)
   * @param avatarUrl - The avatar URL to resolve (can be mxc:// or http(s)://)
   * @returns The MXC URL for the avatar, or null when the account is blocked
   * @throws {AvatarFetchError} If download times out, exceeds size limit, or HTTP error
   */
  async #resolveAvatarUrl(userId: string, avatarUrl: string): Promise<string | null> {
    if (avatarUrl.startsWith("mxc://")) {
      this.logger.debug(`Avatar URL is already MXC format: ${avatarUrl}`);
      return avatarUrl;
    }

    const downloaded = await this.#downloadAvatar(userId, avatarUrl);
    if (!downloaded) {
      return null;
    }
    const { buffer, contentType } = downloaded;

    // In EXCLUSIVE mode, always upload using bot credentials
    if (this.retryMode === SynapseAdminRetryMode.EXCLUSIVE) {
      this.logger.debug(`Using bot credentials for avatar upload (exclusive mode): ${userId}`);
      const mxcUrl = await this.apis.botUploadContent(buffer, contentType, "avatar");
      this.logger.info(`Uploaded avatar via bot for ${userId}: ${mxcUrl}`);
      return mxcUrl;
    }

    // Try uploading as the user first
    try {
      this.logger.debug(`Attempting avatar upload as user: ${userId}`);
      const intent = this.apis.getIntent(userId);
      const mxcUrl = await intent.matrixClient.uploadContent(buffer, contentType, "avatar");
      this.logger.info(`Uploaded avatar to Synapse for ${userId}: ${mxcUrl}`);
      return mxcUrl;
    } catch (caught) {
      const error = caught as MatrixError | undefined;
      // In FALLBACK mode, try bot upload on M_FORBIDDEN
      if (
        (error?.errcode === "M_FORBIDDEN" || error?.errcode === "M_EXCLUSIVE") &&
        this.retryMode === SynapseAdminRetryMode.FALLBACK
      ) {
        this.logger.info(`Falling back to bot credentials for avatar upload: ${userId}`);
        const mxcUrl = await this.apis.botUploadContent(buffer, contentType, "avatar");
        this.logger.info(`Uploaded avatar via bot for ${userId}: ${mxcUrl}`);
        return mxcUrl;
      }

      this.logger.error(
        `Failed to upload avatar for ${userId}: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
      throw error;
    }
  }

  /**
   * Updates a user's avatar URL in Matrix.
   * Uses either the Synapse admin API or the standard intent API
   * based on the configured retry mode.
   * If the avatar URL is not an MXC URL, it will be downloaded and uploaded first.
   * @param userId - The Matrix user ID to update
   * @param avatarUrl - The avatar URL to set (can be mxc:// or http(s)://)
   * @returns The mxc URL set on the profile, or null when the avatar was skipped
   */
  async updateAvatar(userId: string, avatarUrl: string): Promise<string | null> {
    const resolvedUrl = await this.#resolveAvatarUrl(userId, avatarUrl);
    if (!resolvedUrl) {
      return null;
    }

    this.logger.debug(`Updating avatar for ${userId} (retryMode=${this.retryMode})`);

    if (this.retryMode === SynapseAdminRetryMode.EXCLUSIVE) {
      this.logger.debug(`Using admin API exclusively for avatar update: ${userId}`);
      await this.#updateAvatarAdmin(userId, resolvedUrl);
      return resolvedUrl;
    }

    const intent = this.apis.getIntent(userId);

    try {
      this.logger.debug(`Attempting standard API avatar update for ${userId}`);
      await intent.setAvatarUrl(resolvedUrl);
      this.logger.info(`Updated avatar for ${userId} to "${resolvedUrl}"`);
    } catch (caught) {
      const err = caught as MatrixError | undefined;
      this.logger.warn(
        `Failed to update avatar via standard API for ${userId}: ${err?.errcode || err?.message || "Unknown error"}`,
      );

      if (
        (err?.errcode === "M_FORBIDDEN" || err?.errcode === "M_EXCLUSIVE") &&
        this.retryMode === SynapseAdminRetryMode.FALLBACK
      ) {
        this.logger.info(`Falling back to admin API for avatar ${userId}`);
        await this.#updateAvatarAdmin(userId, resolvedUrl);
      } else {
        this.logger.error(`Cannot update avatar for ${userId}, exhausted all methods`);
        throw err;
      }
    }
    return resolvedUrl;
  }

  /**
   * Updates a user's avatar using the Synapse admin API.
   * This bypasses normal permission checks and requires the bot to have admin privileges.
   * @param userId - The Matrix user ID to update
   * @param avatarUrl - The new avatar MXC URL to set
   */
  async #updateAvatarAdmin(userId: string, avatarUrl: string): Promise<void> {
    this.logger.debug(`Calling admin API to update avatar for ${userId}`);

    try {
      await this.apis.adminUpsertUser(userId, {
        avatar_url: avatarUrl,
      });
      this.logger.info(`Updated avatar via admin API for ${userId} to "${avatarUrl}"`);
    } catch (error) {
      this.logger.error(
        `Admin API failed to update avatar for ${userId}: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
      throw error;
    }
  }

  /**
   * Writes the display name and avatar of a payload, without reading the
   * profile: the degraded mode, without the database, has nothing to compare.
   * @param userId - The Matrix user ID
   * @param payload - The settings to show
   */
  async processChanges(userId: string, payload: ISettingsPayload): Promise<void> {
    if (payload.display_name) {
      await this.updateDisplayName(userId, payload.display_name);
    }
    if (payload.avatar) {
      await this.updateAvatar(userId, payload.avatar);
    }
  }

  /**
   * Makes the Matrix profile show the given settings, writing only what it
   * shows otherwise. An http(s) avatar is downloaded again only when the
   * profile does not show the mxc URL it became on its last upload.
   * @param userId - The Matrix user ID
   * @param payload - The settings to show
   * @param lastAvatar - The source URL and mxc URL of the last avatar uploaded
   * @returns The avatar uploaded, to remember with the settings, or null
   */
  async reconcile(
    userId: string,
    payload: ISettingsPayload,
    lastAvatar: AvatarUpload | null,
  ): Promise<AvatarUpload | null> {
    const profile = (await this.#readProfile(userId)) ?? (await this.#createAccount(userId));

    if (payload.display_name && payload.display_name !== profile.displayname) {
      await this.updateDisplayName(userId, payload.display_name);
    }

    const avatar = payload.avatar;
    if (!avatar) {
      return null;
    }
    if (avatar.startsWith("mxc://")) {
      if (avatar !== profile.avatar_url) {
        await this.updateAvatar(userId, avatar);
      }
      return null;
    }
    if (lastAvatar?.source === avatar && lastAvatar.mxc === profile.avatar_url) {
      return null;
    }
    const mxc = await this.updateAvatar(userId, avatar);
    return mxc
      ? {
          source: avatar,
          mxc,
        }
      : null;
  }

  /** The profile Matrix shows, null for a user it does not know yet. */
  async #readProfile(userId: string): Promise<MatrixProfile | null> {
    try {
      return await this.apis.getProfile(userId);
    } catch (caught) {
      // Synapse answers 404 M_UNKNOWN "No row found (profiles)" for an account it does not have
      const error = caught as MatrixError | undefined;
      if (error?.statusCode === 404 || error?.errcode === "M_NOT_FOUND") {
        return null;
      }
      throw caught;
    }
  }

  /**
   * Creates the account of a user the homeserver does not have yet: one that
   * `user.created` never announced, on-prem or from before event-driven
   * provisioning, and that never logged in to chat.
   * @returns The profile of the new account, empty
   */
  async #createAccount(userId: string): Promise<MatrixProfile> {
    if (this.retryMode === SynapseAdminRetryMode.EXCLUSIVE) {
      await this.apis.adminUpsertUser(userId, {});
    } else {
      try {
        await this.apis.getIntent(userId).ensureRegistered();
      } catch (caught) {
        const err = caught as MatrixError | undefined;
        if (
          (err?.errcode === "M_FORBIDDEN" || err?.errcode === "M_EXCLUSIVE") &&
          this.retryMode === SynapseAdminRetryMode.FALLBACK
        ) {
          await this.apis.adminUpsertUser(userId, {});
        } else {
          throw caught;
        }
      }
    }
    this.logger.info(`Created the Matrix account of ${userId}`);
    return {};
  }
}
