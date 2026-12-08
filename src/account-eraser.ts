import type { Logger } from "matrix-appservice-bridge";

import type { DeletionConfig } from "./types.js";

/** Deactivates and erases one Matrix account. */
export type EraseAccount = (matrixId: string) => Promise<void>;

/**
 * When the account last showed it belongs to a live member, in milliseconds:
 * its creation or the newest settings the bridge applied for it. Null when
 * nothing says.
 */
export type AccountLastSeen = (matrixId: string) => Promise<number | null>;

// LDAP GeneralizedTime, e.g. 20261202100000Z
const GENERALIZED_TIME = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:[.,]\d+)?Z$/;

function toMillis(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== "string" || value.trim() === "") {
    return null;
  }

  const generalized = GENERALIZED_TIME.exec(value.trim());
  if (generalized) {
    const [, year, month, day, hour, minute, second] = generalized.map(Number);
    return Date.UTC(year!, month! - 1, day!, hour!, minute!, second!);
  }

  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * When the user was deleted, in milliseconds: the message's `deletedAt`, else
 * its `timestamp`. Null when neither is a date.
 */
export function deletionTime(message: Record<string, unknown>): number | null {
  return toMillis(message.deletedAt) ?? toMillis(message.timestamp);
}

// Synapse's MXID_LOCALPART_ALLOWED_CHARACTERS minus "=", which its mapping escapes
const MXID_LOCALPART_CHARACTER = /^[a-z0-9._/+-]$/;

// Synapse refuses to register a longer user ID, so no such account exists
const MAX_USERID_LENGTH = 255;

/**
 * The localpart Synapse gives an SSO user whose login is `username`, following
 * its `map_username_to_mxid_localpart`: ASCII letters lowercased, any other
 * byte outside the localpart grammar escaped as `=xx`, and a leading `_`
 * escaped too.
 */
export function toSynapseLocalpart(username: string): string {
  let localpart = "";

  for (const byte of new TextEncoder().encode(username.replace(/[A-Z]/g, (c) => c.toLowerCase()))) {
    const character = String.fromCharCode(byte);
    localpart += MXID_LOCALPART_CHARACTER.test(character) ? character : `=${byte.toString(16).padStart(2, "0")}`;
  }

  return localpart.replace(/^_/, "=5f");
}

/**
 * The login the homeserver's SSO mapping built the localpart from: the
 * directory uid, or the local part of the email.
 */
function loginOf(message: Record<string, unknown>, localpartFrom: DeletionConfig["localpartFrom"]): string {
  if (localpartFrom === "uid") {
    const { userId } = message;
    if (typeof userId !== "string" || userId === "") {
      throw new Error("user.deleted: the message has no userId");
    }
    return userId;
  }

  const { internalEmail } = message;
  const at = typeof internalEmail === "string" ? internalEmail.indexOf("@") : -1;
  if (typeof internalEmail !== "string" || at <= 0) {
    throw new Error("user.deleted: the message has no internalEmail");
  }
  return internalEmail.slice(0, at);
}

/**
 * Builds the handler for `user.deleted` messages. A message the bridge cannot
 * map to an account throws, so it ends in the dead-letter queue instead of
 * leaving the account in place without a trace.
 *
 * Deletions wait in the queue until a bridge consumes them, which can be long
 * after they happened: the queue is declared before the tenant runs a bridge
 * that reads it. A member deleted then invited again with the same email gets
 * the same Matrix ID, so a deletion older than the account's last sign of
 * life is about a previous member and is skipped. Without a date in the
 * message, or anything saying when the account was last seen, it erases.
 */
export function createUserDeletedHandler(
  eraseAccount: EraseAccount,
  domain: string,
  localpartFrom: DeletionConfig["localpartFrom"],
  log: Logger,
  lastSeen?: AccountLastSeen,
): (message: Record<string, unknown>) => Promise<void> {
  // A wrong mode would erase someone else's account, so an unknown one stops the bridge
  if (localpartFrom !== "uid" && localpartFrom !== "email") {
    throw new Error(`deletion.localpartFrom must be "uid" or "email", got ${JSON.stringify(localpartFrom)}`);
  }

  return async (message: Record<string, unknown>): Promise<void> => {
    const matrixId = `@${toSynapseLocalpart(loginOf(message, localpartFrom))}:${domain}`;
    if (matrixId.length > MAX_USERID_LENGTH) {
      log.warn(`${matrixId} is longer than a Matrix user ID can be, so there is no account to erase`);
      return;
    }

    const deletedAt = deletionTime(message);
    if (deletedAt !== null && lastSeen) {
      const seenAt = await lastSeen(matrixId);
      if (seenAt !== null && seenAt > deletedAt) {
        log.warn(
          `${matrixId} was created or updated on ${new Date(seenAt).toISOString()}, after its deletion on ${new Date(
            deletedAt,
          ).toISOString()}: it belongs to a member who came back, so it is kept`,
        );
        return;
      }
    }

    await eraseAccount(matrixId);
    log.info(`Erased the Matrix account ${matrixId}`);
  };
}
