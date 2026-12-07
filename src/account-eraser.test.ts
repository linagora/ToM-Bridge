import type { Logger } from "matrix-appservice-bridge";
import { describe, expect, it, vi } from "vitest";

import { createUserDeletedHandler, deletionTime, toSynapseLocalpart } from "./account-eraser.js";

const log = {
  info: vi.fn(),
  warn: vi.fn(),
} as unknown as Logger;

describe("toSynapseLocalpart", () => {
  // Expected values are what Synapse's map_username_to_mxid_localpart returns.
  it.each([
    [
      "John.Doe",
      "john.doe",
    ],
    [
      "user+tag",
      "user+tag",
    ],
    [
      "x/y-z_1",
      "x/y-z_1",
    ],
    [
      "_hidden",
      "=5fhidden",
    ],
    [
      "élodie",
      "=c3=a9lodie",
    ],
    [
      "a=b",
      "a=3db",
    ],
    [
      "Bob O'Neil",
      "bob=20o=27neil",
    ],
  ])("maps %j like Synapse", (username, localpart) => {
    expect(toSynapseLocalpart(username)).toBe(localpart);
  });
});

describe("createUserDeletedHandler", () => {
  const deleted = {
    userId: "User-1790342743145-tn641o",
    internalEmail: "Alice.Martin@acme.example",
    reasonCode: "user_request",
  };

  it("erases the account named after the uid", async () => {
    const eraseAccount = vi.fn(async () => {});

    await createUserDeletedHandler(eraseAccount, "example.com", "uid", log)(deleted);

    expect(eraseAccount).toHaveBeenCalledWith("@user-1790342743145-tn641o:example.com");
  });

  it("erases the account named after the email", async () => {
    const eraseAccount = vi.fn(async () => {});

    await createUserDeletedHandler(eraseAccount, "example.com", "email", log)(deleted);

    expect(eraseAccount).toHaveBeenCalledWith("@alice.martin:example.com");
  });

  it.each([
    [
      "uid",
      {
        internalEmail: "alice@example.com",
      },
    ],
    [
      "email",
      {
        userId: "alice",
      },
    ],
  ] as const)("rejects a message without the %s login, so it is dead-lettered", async (localpartFrom, message) => {
    const eraseAccount = vi.fn(async () => {});

    await expect(createUserDeletedHandler(eraseAccount, "example.com", localpartFrom, log)(message)).rejects.toThrow();
    expect(eraseAccount).not.toHaveBeenCalled();
  });

  it("skips a Matrix ID longer than Synapse allows, since no such account exists", async () => {
    const eraseAccount = vi.fn(async () => {});

    await createUserDeletedHandler(
      eraseAccount,
      "d".repeat(219),
      "email",
      log,
    )({
      internalEmail: `${"a".repeat(35)}@acme.example`,
    });

    expect(eraseAccount).not.toHaveBeenCalled();
  });

  it("refuses an unknown localpartFrom instead of guessing", () => {
    expect(() =>
      createUserDeletedHandler(
        vi.fn(async () => {}),
        "example.com",
        "UID" as unknown as "uid",
        log,
      ),
    ).toThrow('deletion.localpartFrom must be "uid" or "email", got "UID"');
  });

  describe("a deletion older than the account", () => {
    const deletedOn = {
      ...deleted,
      deletedAt: "2026-12-02T10:00:00.000Z",
    };
    const at = (iso: string): number => Date.parse(iso);

    it("keeps an account created or updated after the deletion, a member who came back", async () => {
      const eraseAccount = vi.fn(async () => {});
      const lastSeen = vi.fn(async () => at("2026-12-04T11:29:26.000Z"));

      await createUserDeletedHandler(eraseAccount, "example.com", "email", log, lastSeen)(deletedOn);

      expect(lastSeen).toHaveBeenCalledWith("@alice.martin:example.com");
      expect(eraseAccount).not.toHaveBeenCalled();
    });

    it("erases an account last seen before the deletion", async () => {
      const eraseAccount = vi.fn(async () => {});

      await createUserDeletedHandler(
        eraseAccount,
        "example.com",
        "email",
        log,
        async () => at("2026-12-01T09:00:00.000Z"),
      )(deletedOn);

      expect(eraseAccount).toHaveBeenCalledWith("@alice.martin:example.com");
    });

    it("erases when nothing says when the account was last seen", async () => {
      const eraseAccount = vi.fn(async () => {});

      await createUserDeletedHandler(eraseAccount, "example.com", "email", log, async () => null)(deletedOn);

      expect(eraseAccount).toHaveBeenCalledWith("@alice.martin:example.com");
    });

    it("erases without asking when the message does not say when the user was deleted", async () => {
      const eraseAccount = vi.fn(async () => {});
      const lastSeen = vi.fn(async () => at("2026-12-04T11:29:26.000Z"));

      await createUserDeletedHandler(eraseAccount, "example.com", "email", log, lastSeen)({
        ...deleted,
        deletedAt: "",
      });

      expect(lastSeen).not.toHaveBeenCalled();
      expect(eraseAccount).toHaveBeenCalledWith("@alice.martin:example.com");
    });

    it("fails when the account cannot be looked up, so the message is retried", async () => {
      const eraseAccount = vi.fn(async () => {});

      await expect(
        createUserDeletedHandler(
          eraseAccount,
          "example.com",
          "email",
          log,
          () => Promise.reject(new Error("Synapse answered 502")),
        )(deletedOn),
      ).rejects.toThrow("Synapse answered 502");
      expect(eraseAccount).not.toHaveBeenCalled();
    });
  });

  it("fails when the erasure fails, so the message is retried", async () => {
    const eraseAccount = vi.fn(() => Promise.reject(new Error("Synapse answered 500")));

    await expect(createUserDeletedHandler(eraseAccount, "example.com", "email", log)(deleted)).rejects.toThrow(
      "Synapse answered 500",
    );
  });
});

describe("deletionTime", () => {
  it.each([
    [
      {
        deletedAt: "2026-12-02T10:00:00.000Z",
      },
      Date.parse("2026-12-02T10:00:00.000Z"),
    ],
    [
      {
        deletedAt: "20261202100000Z",
      },
      Date.parse("2026-12-02T10:00:00.000Z"),
    ],
    [
      {
        timestamp: "2026-12-02T10:00:00.000Z",
      },
      Date.parse("2026-12-02T10:00:00.000Z"),
    ],
    [
      {
        deletedAt: "",
        timestamp: 1796205600000,
      },
      1796205600000,
    ],
    [
      {
        deletedAt: "not a date",
      },
      null,
    ],
    [
      {},
      null,
    ],
  ])("reads %j", (message, expected) => {
    expect(deletionTime(message)).toBe(expected);
  });
});
