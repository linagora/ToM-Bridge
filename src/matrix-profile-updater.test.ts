import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";

import { type MatrixApis, MatrixProfileUpdater } from "./matrix-profile-updater.js";
import { type ISettingsPayload, SynapseAdminRetryMode } from "./types.js";

type AnyFn = (...args: any[]) => any;

describe("MatrixProfileUpdater", () => {
  let mockApis: { [K in keyof MatrixApis]: Mock<AnyFn> };
  let mockIntent: any;
  let mockLogger: any;
  let mockMatrixClient: any;

  beforeEach(() => {
    // Create mock matrix client
    mockMatrixClient = {
      uploadContentFromUrl: vi.fn(),
      uploadContent: vi.fn(),
    };

    // Create mock intent
    mockIntent = {
      setDisplayName: vi.fn(),
      setAvatarUrl: vi.fn(),
      matrixClient: mockMatrixClient,
    } as any;

    // Create mock APIs
    mockApis = {
      getIntent: vi.fn().mockReturnValue(mockIntent),
      adminUpsertUser: vi.fn(),
      botUploadContent: vi.fn().mockResolvedValue("mxc://example.com/bot-uploaded"),
      getProfile: vi.fn().mockResolvedValue({}),
    };

    // Create mock logger
    mockLogger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    } as any;

    // Mock global fetch
    global.fetch = vi.fn<AnyFn>() as unknown as typeof fetch;
  });

  describe("updateDisplayName", () => {
    describe("DISABLED mode", () => {
      let updater: MatrixProfileUpdater;

      beforeEach(() => {
        updater = new MatrixProfileUpdater(mockApis, SynapseAdminRetryMode.DISABLED, mockLogger, {
          maxSizeBytes: 5 * 1024 * 1024,
          fetchTimeoutMs: 10_000,
        });
      });

      it("should use intent API successfully", async () => {
        mockIntent.setDisplayName.mockResolvedValue(undefined);

        await updater.updateDisplayName("@user:example.com", "John Doe");

        expect(mockApis.getIntent).toHaveBeenCalledWith("@user:example.com");
        expect(mockIntent.setDisplayName).toHaveBeenCalledWith("John Doe");
        expect(mockApis.adminUpsertUser).not.toHaveBeenCalled();
        expect(mockLogger.info).toHaveBeenCalledWith('Updated display name for @user:example.com to "John Doe"');
      });

      it("should throw error on failure without fallback", async () => {
        const error = new Error("Network error");
        mockIntent.setDisplayName.mockRejectedValue(error);

        await expect(updater.updateDisplayName("@user:example.com", "John Doe")).rejects.toThrow("Network error");

        expect(mockApis.adminUpsertUser).not.toHaveBeenCalled();
        expect(mockLogger.error).toHaveBeenCalledWith(
          "Cannot update display name for @user:example.com, exhausted all methods",
        );
      });

      it("should throw on M_FORBIDDEN without fallback", async () => {
        const error = {
          errcode: "M_FORBIDDEN",
          message: "Forbidden",
        };
        mockIntent.setDisplayName.mockRejectedValue(error);

        await expect(updater.updateDisplayName("@user:example.com", "John Doe")).rejects.toMatchObject({
          errcode: "M_FORBIDDEN",
        });

        expect(mockApis.adminUpsertUser).not.toHaveBeenCalled();
      });
    });

    describe("EXCLUSIVE mode", () => {
      let updater: MatrixProfileUpdater;

      beforeEach(() => {
        updater = new MatrixProfileUpdater(mockApis, SynapseAdminRetryMode.EXCLUSIVE, mockLogger);
      });

      it("should use admin API only", async () => {
        mockApis.adminUpsertUser.mockResolvedValue(undefined);

        await updater.updateDisplayName("@user:example.com", "John Doe");

        expect(mockApis.adminUpsertUser).toHaveBeenCalledWith("@user:example.com", {
          displayname: "John Doe",
        });
        expect(mockIntent.setDisplayName).not.toHaveBeenCalled();
        expect(mockLogger.info).toHaveBeenCalledWith(
          'Updated display name via admin API for @user:example.com to "John Doe"',
        );
      });

      it("should throw error on admin API failure", async () => {
        const error = new Error("Admin API error");
        mockApis.adminUpsertUser.mockRejectedValue(error);

        await expect(updater.updateDisplayName("@user:example.com", "John Doe")).rejects.toThrow("Admin API error");

        expect(mockLogger.error).toHaveBeenCalledWith(
          "Admin API failed to update display name for @user:example.com: Admin API error",
        );
      });
    });

    describe("FALLBACK mode", () => {
      let updater: MatrixProfileUpdater;

      beforeEach(() => {
        updater = new MatrixProfileUpdater(mockApis, SynapseAdminRetryMode.FALLBACK, mockLogger, {
          maxSizeBytes: 5 * 1024 * 1024,
          fetchTimeoutMs: 10_000,
        });
      });

      it("should use intent API successfully without fallback", async () => {
        mockIntent.setDisplayName.mockResolvedValue(undefined);

        await updater.updateDisplayName("@user:example.com", "John Doe");

        expect(mockIntent.setDisplayName).toHaveBeenCalledWith("John Doe");
        expect(mockApis.adminUpsertUser).not.toHaveBeenCalled();
        expect(mockLogger.info).toHaveBeenCalledWith('Updated display name for @user:example.com to "John Doe"');
      });

      it("should fall back to admin API on M_FORBIDDEN", async () => {
        const error = {
          errcode: "M_FORBIDDEN",
          message: "Forbidden",
        };
        mockIntent.setDisplayName.mockRejectedValue(error);
        mockApis.adminUpsertUser.mockResolvedValue(undefined);

        await updater.updateDisplayName("@user:example.com", "John Doe");

        expect(mockIntent.setDisplayName).toHaveBeenCalledWith("John Doe");
        expect(mockApis.adminUpsertUser).toHaveBeenCalledWith("@user:example.com", {
          displayname: "John Doe",
        });
        expect(mockLogger.info).toHaveBeenCalledWith("Falling back to admin API for display name @user:example.com");
        expect(mockLogger.info).toHaveBeenCalledWith(
          'Updated display name via admin API for @user:example.com to "John Doe"',
        );
      });

      it("should throw on non-M_FORBIDDEN errors", async () => {
        const error = {
          errcode: "M_UNKNOWN",
          message: "Unknown error",
        };
        mockIntent.setDisplayName.mockRejectedValue(error);

        await expect(updater.updateDisplayName("@user:example.com", "John Doe")).rejects.toMatchObject({
          errcode: "M_UNKNOWN",
        });

        expect(mockApis.adminUpsertUser).not.toHaveBeenCalled();
        expect(mockLogger.error).toHaveBeenCalledWith(
          "Cannot update display name for @user:example.com, exhausted all methods",
        );
      });
    });
  });

  describe("updateAvatar", () => {
    describe("MXC URL handling", () => {
      let updater: MatrixProfileUpdater;

      beforeEach(() => {
        updater = new MatrixProfileUpdater(mockApis, SynapseAdminRetryMode.DISABLED, mockLogger, {
          maxSizeBytes: 5 * 1024 * 1024,
          fetchTimeoutMs: 10_000,
        });
      });

      it("should use MXC URL directly without upload", async () => {
        const mxcUrl = "mxc://example.com/abc123";
        mockIntent.setAvatarUrl.mockResolvedValue(undefined);

        await updater.updateAvatar("@user:example.com", mxcUrl);

        expect(mockMatrixClient.uploadContentFromUrl).not.toHaveBeenCalled();
        expect(mockIntent.setAvatarUrl).toHaveBeenCalledWith(mxcUrl);
        expect(mockLogger.debug).toHaveBeenCalledWith(`Avatar URL is already MXC format: ${mxcUrl}`);
      });
    });

    describe("HTTP URL handling", () => {
      let updater: MatrixProfileUpdater;

      beforeEach(() => {
        updater = new MatrixProfileUpdater(mockApis, SynapseAdminRetryMode.DISABLED, mockLogger, {
          maxSizeBytes: 5 * 1024 * 1024,
          fetchTimeoutMs: 10_000,
        });
      });

      it("should upload HTTP URL via fetch and uploadContent", async () => {
        const httpUrl = "https://example.com/avatar.png";
        const mxcUrl = "mxc://example.com/uploaded123";
        const mockBuffer = Buffer.from("fake-image-data");

        // Mock fetch response
        const mockResponse = {
          ok: true,
          headers: {
            get: vi.fn((header: string) => {
              if (header === "content-type") return "image/png";
              if (header === "content-length") return "1024";
              return null;
            }),
          },
          arrayBuffer: vi.fn().mockResolvedValue(mockBuffer.buffer),
        };
        (global.fetch as unknown as Mock<AnyFn>).mockResolvedValue(mockResponse);

        mockMatrixClient.uploadContent.mockResolvedValue(mxcUrl);
        mockIntent.setAvatarUrl.mockResolvedValue(undefined);

        await updater.updateAvatar("@user:example.com", httpUrl);

        expect(global.fetch).toHaveBeenCalledWith(
          httpUrl,
          expect.objectContaining({
            signal: expect.any(AbortSignal),
          }),
        );
        expect(mockMatrixClient.uploadContent).toHaveBeenCalledWith(expect.any(Buffer), "image/png", "avatar");
        expect(mockIntent.setAvatarUrl).toHaveBeenCalledWith(mxcUrl);
        expect(mockLogger.info).toHaveBeenCalledWith(
          `Downloading avatar from external URL for @user:example.com: ${httpUrl}`,
        );
        expect(mockLogger.info).toHaveBeenCalledWith(`Uploaded avatar to Synapse for @user:example.com: ${mxcUrl}`);
      });

      it("should propagate upload errors", async () => {
        const httpUrl = "https://example.com/avatar.png";
        const error = new Error("Upload failed");

        // Mock fetch to succeed
        const mockBuffer = Buffer.from("fake-image-data");
        const mockResponse = {
          ok: true,
          headers: {
            get: vi.fn((header: string) => {
              if (header === "content-type") return "image/png";
              if (header === "content-length") return "1024";
              return null;
            }),
          },
          arrayBuffer: vi.fn().mockResolvedValue(mockBuffer.buffer),
        };
        (global.fetch as unknown as Mock<AnyFn>).mockResolvedValue(mockResponse);

        // But uploadContent fails
        mockMatrixClient.uploadContent.mockRejectedValue(error);

        await expect(updater.updateAvatar("@user:example.com", httpUrl)).rejects.toThrow("Upload failed");

        expect(mockIntent.setAvatarUrl).not.toHaveBeenCalled();
        expect(mockLogger.error).toHaveBeenCalledWith(`Failed to upload avatar for @user:example.com: Upload failed`);
      });

      it("should reject avatars exceeding size limit via content-length header", async () => {
        const httpUrl = "https://example.com/huge-avatar.png";
        const tooLargeSize = 6 * 1024 * 1024; // 6MB (exceeds 5MB limit)

        const mockResponse = {
          ok: true,
          headers: {
            get: vi.fn((header: string) => {
              if (header === "content-type") return "image/png";
              if (header === "content-length") return String(tooLargeSize);
              return null;
            }),
          },
          arrayBuffer: vi.fn(),
        };
        (global.fetch as unknown as Mock<AnyFn>).mockResolvedValue(mockResponse);

        await expect(updater.updateAvatar("@user:example.com", httpUrl)).rejects.toThrow("Avatar too large");

        expect(mockResponse.arrayBuffer).not.toHaveBeenCalled();
        expect(mockIntent.setAvatarUrl).not.toHaveBeenCalled();
      });

      it("should reject avatars exceeding size limit after download", async () => {
        const httpUrl = "https://example.com/avatar.png";
        const tooLargeBuffer = Buffer.alloc(6 * 1024 * 1024); // 6MB

        const mockResponse = {
          ok: true,
          headers: {
            get: vi.fn((header: string) => {
              if (header === "content-type") return "image/png";
              // No content-length header
              return null;
            }),
          },
          arrayBuffer: vi.fn().mockResolvedValue(tooLargeBuffer.buffer),
        };
        (global.fetch as unknown as Mock<AnyFn>).mockResolvedValue(mockResponse);

        await expect(updater.updateAvatar("@user:example.com", httpUrl)).rejects.toThrow("Avatar too large");

        expect(mockMatrixClient.uploadContent).not.toHaveBeenCalled();
        expect(mockIntent.setAvatarUrl).not.toHaveBeenCalled();
      });

      it("should timeout on slow avatar downloads", async () => {
        vi.useFakeTimers();
        const httpUrl = "https://example.com/slow-avatar.png";

        // Mock fetch to simulate abort
        (global.fetch as unknown as Mock<AnyFn>).mockImplementation((_url, options) => {
          return new Promise((_resolve, reject) => {
            // Simulate the abort signal behavior
            if (options?.signal) {
              options.signal.addEventListener("abort", () => {
                const abortError = new Error("The operation was aborted");
                abortError.name = "AbortError";
                reject(abortError);
              });
            }
          });
        });

        const updatePromise = updater.updateAvatar("@user:example.com", httpUrl);

        // Fast-forward time to trigger timeout
        vi.advanceTimersByTime(10000);

        await expect(updatePromise).rejects.toThrow("Avatar fetch timed out after 10000ms");

        expect(mockIntent.setAvatarUrl).not.toHaveBeenCalled();

        vi.useRealTimers();
      });

      it("should handle HTTP errors from external URLs", async () => {
        const httpUrl = "https://example.com/missing.png";

        const mockResponse = {
          ok: false,
          status: 404,
          statusText: "Not Found",
        };
        (global.fetch as unknown as Mock<AnyFn>).mockResolvedValue(mockResponse);

        await expect(updater.updateAvatar("@user:example.com", httpUrl)).rejects.toThrow("HTTP 404: Not Found");

        expect(mockIntent.setAvatarUrl).not.toHaveBeenCalled();
      });
    });

    describe("DISABLED mode", () => {
      let updater: MatrixProfileUpdater;

      beforeEach(() => {
        updater = new MatrixProfileUpdater(mockApis, SynapseAdminRetryMode.DISABLED, mockLogger, {
          maxSizeBytes: 5 * 1024 * 1024,
          fetchTimeoutMs: 10_000,
        });
      });

      it("should use intent API successfully", async () => {
        const mxcUrl = "mxc://example.com/abc123";
        mockIntent.setAvatarUrl.mockResolvedValue(undefined);

        await updater.updateAvatar("@user:example.com", mxcUrl);

        expect(mockIntent.setAvatarUrl).toHaveBeenCalledWith(mxcUrl);
        expect(mockApis.adminUpsertUser).not.toHaveBeenCalled();
      });

      it("should throw on error without fallback", async () => {
        const mxcUrl = "mxc://example.com/abc123";
        const error = new Error("Network error");
        mockIntent.setAvatarUrl.mockRejectedValue(error);

        await expect(updater.updateAvatar("@user:example.com", mxcUrl)).rejects.toThrow("Network error");

        expect(mockApis.adminUpsertUser).not.toHaveBeenCalled();
      });
    });

    describe("EXCLUSIVE mode", () => {
      let updater: MatrixProfileUpdater;

      beforeEach(() => {
        updater = new MatrixProfileUpdater(mockApis, SynapseAdminRetryMode.EXCLUSIVE, mockLogger, {
          maxSizeBytes: 5 * 1024 * 1024,
          fetchTimeoutMs: 10_000,
        });
      });

      it("should use admin API only", async () => {
        const mxcUrl = "mxc://example.com/abc123";
        mockApis.adminUpsertUser.mockResolvedValue(undefined);

        await updater.updateAvatar("@user:example.com", mxcUrl);

        expect(mockApis.adminUpsertUser).toHaveBeenCalledWith("@user:example.com", {
          avatar_url: mxcUrl,
        });
        expect(mockIntent.setAvatarUrl).not.toHaveBeenCalled();
      });

      it("should upload HTTP URL avatar using bot credentials", async () => {
        const httpUrl = "https://example.com/avatar.png";
        const mockBuffer = Buffer.from("fake image data");
        const mockResponse = {
          ok: true,
          headers: {
            get: vi.fn((header: string) => {
              if (header === "content-type") return "image/png";
              if (header === "content-length") return "1024";
              return null;
            }),
          },
          arrayBuffer: vi.fn().mockResolvedValue(mockBuffer.buffer),
        };
        (global.fetch as unknown as Mock<AnyFn>).mockResolvedValue(mockResponse);
        mockApis.botUploadContent.mockResolvedValue("mxc://example.com/bot-uploaded");
        mockApis.adminUpsertUser.mockResolvedValue(undefined);

        await updater.updateAvatar("@user:example.com", httpUrl);

        // Should use bot upload, not user intent upload
        expect(mockApis.botUploadContent).toHaveBeenCalled();
        expect(mockMatrixClient.uploadContent).not.toHaveBeenCalled();
        // Then update via admin API
        expect(mockApis.adminUpsertUser).toHaveBeenCalledWith("@user:example.com", {
          avatar_url: "mxc://example.com/bot-uploaded",
        });
      });
    });

    describe("FALLBACK mode", () => {
      let updater: MatrixProfileUpdater;

      beforeEach(() => {
        updater = new MatrixProfileUpdater(mockApis, SynapseAdminRetryMode.FALLBACK, mockLogger, {
          maxSizeBytes: 5 * 1024 * 1024,
          fetchTimeoutMs: 10_000,
        });
      });

      it("should fall back to admin API on M_FORBIDDEN", async () => {
        const mxcUrl = "mxc://example.com/abc123";
        const error = {
          errcode: "M_FORBIDDEN",
          message: "Forbidden",
        };
        mockIntent.setAvatarUrl.mockRejectedValue(error);
        mockApis.adminUpsertUser.mockResolvedValue(undefined);

        await updater.updateAvatar("@user:example.com", mxcUrl);

        expect(mockIntent.setAvatarUrl).toHaveBeenCalledWith(mxcUrl);
        expect(mockApis.adminUpsertUser).toHaveBeenCalledWith("@user:example.com", {
          avatar_url: mxcUrl,
        });
        expect(mockLogger.info).toHaveBeenCalledWith("Falling back to admin API for avatar @user:example.com");
      });

      it("should throw on non-M_FORBIDDEN errors", async () => {
        const mxcUrl = "mxc://example.com/abc123";
        const error = {
          errcode: "M_UNKNOWN",
          message: "Unknown error",
        };
        mockIntent.setAvatarUrl.mockRejectedValue(error);

        await expect(updater.updateAvatar("@user:example.com", mxcUrl)).rejects.toMatchObject({
          errcode: "M_UNKNOWN",
        });

        expect(mockApis.adminUpsertUser).not.toHaveBeenCalled();
      });

      it("should fall back to bot upload on M_FORBIDDEN for HTTP URL", async () => {
        const httpUrl = "https://example.com/avatar.png";
        const mockBuffer = Buffer.from("fake image data");
        const mockResponse = {
          ok: true,
          headers: {
            get: vi.fn((header: string) => {
              if (header === "content-type") return "image/png";
              if (header === "content-length") return "1024";
              return null;
            }),
          },
          arrayBuffer: vi.fn().mockResolvedValue(mockBuffer.buffer),
        };
        (global.fetch as unknown as Mock<AnyFn>).mockResolvedValue(mockResponse);

        // User upload fails with M_FORBIDDEN
        const error = {
          errcode: "M_FORBIDDEN",
          message: "Forbidden",
        };
        mockMatrixClient.uploadContent.mockRejectedValue(error);
        mockApis.botUploadContent.mockResolvedValue("mxc://example.com/bot-uploaded");
        // setAvatarUrl also fails with M_FORBIDDEN (user cannot set their own avatar)
        mockIntent.setAvatarUrl.mockRejectedValue(error);
        mockApis.adminUpsertUser.mockResolvedValue(undefined);

        await updater.updateAvatar("@user:example.com", httpUrl);

        // Should try user upload first, then fall back to bot upload
        expect(mockMatrixClient.uploadContent).toHaveBeenCalled();
        expect(mockApis.botUploadContent).toHaveBeenCalled();
        // Then setAvatarUrl fails, falls back to admin API
        expect(mockIntent.setAvatarUrl).toHaveBeenCalledWith("mxc://example.com/bot-uploaded");
        expect(mockApis.adminUpsertUser).toHaveBeenCalledWith("@user:example.com", {
          avatar_url: "mxc://example.com/bot-uploaded",
        });
      });
    });
  });

  describe("processChanges", () => {
    let updater: MatrixProfileUpdater;

    beforeEach(() => {
      updater = new MatrixProfileUpdater(mockApis, SynapseAdminRetryMode.DISABLED, mockLogger, {
        maxSizeBytes: 5 * 1024 * 1024,
        fetchTimeoutMs: 10_000,
      });
      mockIntent.setDisplayName.mockResolvedValue(undefined);
      mockIntent.setAvatarUrl.mockResolvedValue(undefined);
    });

    const createPayload = (overrides?: Partial<ISettingsPayload>): ISettingsPayload => ({
      language: "en",
      timezone: "UTC",
      avatar: "mxc://example.com/avatar",
      last_name: "Doe",
      first_name: "John",
      email: "john@example.com",
      phone: "+1234567890",
      matrix_id: "@john:example.com",
      display_name: "John Doe",
      ...overrides,
    });

    it("should write both display name and avatar", async () => {
      await updater.processChanges(
        "@user:example.com",
        createPayload({
          display_name: "New User",
          avatar: "mxc://example.com/avatar",
        }),
      );

      expect(mockIntent.setDisplayName).toHaveBeenCalledWith("New User");
      expect(mockIntent.setAvatarUrl).toHaveBeenCalledWith("mxc://example.com/avatar");
    });

    it("should write only the display name when the avatar is empty", async () => {
      await updater.processChanges(
        "@user:example.com",
        createPayload({
          display_name: "New User",
          avatar: "",
        }),
      );

      expect(mockIntent.setDisplayName).toHaveBeenCalledWith("New User");
      expect(mockIntent.setAvatarUrl).not.toHaveBeenCalled();
    });

    it("should write only the avatar when the display name is empty", async () => {
      await updater.processChanges(
        "@user:example.com",
        createPayload({
          display_name: "",
          avatar: "mxc://example.com/avatar",
        }),
      );

      expect(mockIntent.setDisplayName).not.toHaveBeenCalled();
      expect(mockIntent.setAvatarUrl).toHaveBeenCalledWith("mxc://example.com/avatar");
    });
  });

  // reconcile: the profile is read from Matrix, the avatar served and uploaded
  const latest: ISettingsPayload = {
    matrix_id: "@user:example.com",
    display_name: "Jane Doe",
    avatar: "mxc://example.com/jane",
  };
  const httpAvatar = "https://workspace.example.com/avatar/jane.png";
  const reconciler = (): MatrixProfileUpdater => {
    (global.fetch as unknown as Mock<AnyFn>).mockResolvedValue({
      ok: true,
      headers: {
        get: (header: string) => (header === "content-type" ? "image/png" : null),
      },
      arrayBuffer: () => Promise.resolve(Buffer.from("image").buffer),
    });
    mockMatrixClient.uploadContent.mockResolvedValue("mxc://example.com/uploaded");
    return new MatrixProfileUpdater(mockApis, SynapseAdminRetryMode.DISABLED, mockLogger);
  };

  it("writes what the Matrix profile does not show", async () => {
    mockApis.getProfile.mockResolvedValue({
      displayname: "Older Name",
      avatar_url: "mxc://example.com/older",
    });

    await reconciler().reconcile("@user:example.com", latest, null);

    expect(mockIntent.setDisplayName).toHaveBeenCalledWith("Jane Doe");
    expect(mockIntent.setAvatarUrl).toHaveBeenCalledWith("mxc://example.com/jane");
  });

  it("writes nothing the Matrix profile already shows", async () => {
    mockApis.getProfile.mockResolvedValue({
      displayname: "Jane Doe",
      avatar_url: "mxc://example.com/jane",
    });

    await reconciler().reconcile("@user:example.com", latest, null);

    expect(mockIntent.setDisplayName).not.toHaveBeenCalled();
    expect(mockIntent.setAvatarUrl).not.toHaveBeenCalled();
  });

  it("does not download an http avatar again while the profile shows its last upload", async () => {
    mockApis.getProfile.mockResolvedValue({
      displayname: "Jane Doe",
      avatar_url: "mxc://example.com/uploaded",
    });

    const uploaded = await reconciler().reconcile(
      "@user:example.com",
      {
        ...latest,
        avatar: httpAvatar,
      },
      {
        source: httpAvatar,
        mxc: "mxc://example.com/uploaded",
      },
    );

    expect(uploaded).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("uploads an http avatar the profile does not show, and returns its mxc URL", async () => {
    mockApis.getProfile.mockResolvedValue({
      displayname: "Jane Doe",
      avatar_url: "mxc://example.com/older",
    });

    const uploaded = await reconciler().reconcile(
      "@user:example.com",
      {
        ...latest,
        avatar: httpAvatar,
      },
      {
        source: "https://workspace.example.com/avatar/older.png",
        mxc: "mxc://example.com/older",
      },
    );

    expect(uploaded).toEqual({
      source: httpAvatar,
      mxc: "mxc://example.com/uploaded",
    });
    expect(mockIntent.setAvatarUrl).toHaveBeenCalledWith("mxc://example.com/uploaded");
  });

  const reconcileHttpAvatarAnswering = (response: Response) => {
    mockApis.getProfile.mockResolvedValue({
      displayname: "Older Name",
      avatar_url: "mxc://example.com/older",
    });
    const updater = reconciler();
    (global.fetch as unknown as Mock<AnyFn>).mockResolvedValue(response);
    return updater.reconcile(
      "@user:example.com",
      {
        ...latest,
        avatar: httpAvatar,
      },
      null,
    );
  };

  it("keeps the current avatar when the account is blocked", async () => {
    const blocked = Response.json(
      [
        {
          status: "503",
          title: "Blocked",
          code: "UNKNOWN",
          detail: "The Twake is blocked for an unknown reason",
          source: {},
        },
      ],
      {
        status: 503,
      },
    );

    await expect(reconcileHttpAvatarAnswering(blocked)).resolves.toBeNull();
    expect(mockIntent.setDisplayName).toHaveBeenCalledWith("Jane Doe");
    expect(mockIntent.setAvatarUrl).not.toHaveBeenCalled();
  });

  it("keeps the current avatar when the account is blocked for payment", async () => {
    const unpaid = new Response("", {
      status: 402,
    });

    await expect(reconcileHttpAvatarAnswering(unpaid)).resolves.toBeNull();
    expect(mockIntent.setAvatarUrl).not.toHaveBeenCalled();
  });

  it.each([
    "<html>Service Unavailable</html>",
    '[{"status":"503","title":"Service Unavailable"}]',
  ])("fails on a 503 that is not a blocked account, so the message is retried: %s", async (body) => {
    const outage = new Response(body, {
      status: 503,
    });

    await expect(reconcileHttpAvatarAnswering(outage)).rejects.toThrow("HTTP 503");
  });

  it.each([
    "TOS Updated",
    "Twake has been moved",
  ])("keeps the current avatar when a blocked account answers with its warnings: %s", async (title) => {
    const blocked = Response.json(
      [
        {
          title,
        },
      ],
      {
        status: 503,
      },
    );

    await expect(reconcileHttpAvatarAnswering(blocked)).resolves.toBeNull();
    expect(mockIntent.setAvatarUrl).not.toHaveBeenCalled();
  });

  it("stops reading a 503 whose body is too large for an error", async () => {
    const cancel = vi.fn();
    const endless = new ReadableStream({
      pull: (controller) => controller.enqueue(new Uint8Array(16 * 1024)),
      cancel,
    });

    await expect(
      reconcileHttpAvatarAnswering(
        new Response(endless, {
          status: 503,
        }),
      ),
    ).rejects.toThrow("HTTP 503");
    expect(cancel).toHaveBeenCalled();
  });

  it("times out on a 503 whose body never ends", async () => {
    vi.useFakeTimers();
    try {
      const updater = reconciler();
      (global.fetch as unknown as Mock<AnyFn>).mockImplementation((_url, options) => {
        const body = new ReadableStream({
          start: (controller) => {
            options.signal.addEventListener("abort", () => controller.error(options.signal.reason));
          },
        });
        return Promise.resolve(
          new Response(body, {
            status: 503,
          }),
        );
      });

      const failed = expect(updater.updateAvatar("@user:example.com", httpAvatar)).rejects.toThrow("HTTP 503");
      await vi.advanceTimersByTimeAsync(10_000);
      await failed;
    } finally {
      vi.useRealTimers();
    }
  });

  it("creates the account of a user Matrix does not know yet, then writes its profile", async () => {
    mockIntent.ensureRegistered = vi.fn().mockResolvedValue("registered=true");
    mockApis.getProfile.mockRejectedValue(
      Object.assign(new Error("Profile not found"), {
        errcode: "M_NOT_FOUND",
      }),
    );

    await reconciler().reconcile("@user:example.com", latest, null);

    expect(mockIntent.ensureRegistered).toHaveBeenCalled();
    expect(mockIntent.setDisplayName).toHaveBeenCalledWith("Jane Doe");
  });

  it("creates the account of a user Synapse answers 404 M_UNKNOWN for, then writes its profile", async () => {
    mockIntent.ensureRegistered = vi.fn().mockResolvedValue("registered=true");
    mockApis.getProfile.mockRejectedValue(
      Object.assign(new Error("M_UNKNOWN: No row found (profiles)"), {
        statusCode: 404,
        errcode: "M_UNKNOWN",
      }),
    );

    await reconciler().reconcile("@user:example.com", latest, null);

    expect(mockIntent.ensureRegistered).toHaveBeenCalled();
    expect(mockIntent.setDisplayName).toHaveBeenCalledWith("Jane Doe");
  });

  it("creates the account through the admin API in EXCLUSIVE mode", async () => {
    mockApis.getProfile.mockRejectedValue(
      Object.assign(new Error("No row found"), {
        statusCode: 404,
      }),
    );
    mockApis.adminUpsertUser.mockResolvedValue(undefined);

    await new MatrixProfileUpdater(mockApis, SynapseAdminRetryMode.EXCLUSIVE, mockLogger).reconcile(
      "@user:example.com",
      {
        ...latest,
        avatar: "",
      },
      null,
    );

    expect(mockApis.adminUpsertUser.mock.calls).toEqual([
      [
        "@user:example.com",
        {},
      ],
      [
        "@user:example.com",
        {
          displayname: "Jane Doe",
        },
      ],
    ]);
  });

  it("creates the account through the admin API in FALLBACK mode when the appservice may not register it", async () => {
    mockIntent.ensureRegistered = vi.fn().mockRejectedValue(
      Object.assign(new Error("Exclusive"), {
        errcode: "M_EXCLUSIVE",
      }),
    );
    mockIntent.setDisplayName.mockResolvedValue(undefined);
    mockApis.getProfile.mockRejectedValue(
      Object.assign(new Error("No row found"), {
        statusCode: 404,
      }),
    );
    mockApis.adminUpsertUser.mockResolvedValue(undefined);

    await new MatrixProfileUpdater(mockApis, SynapseAdminRetryMode.FALLBACK, mockLogger).reconcile(
      "@user:example.com",
      {
        ...latest,
        avatar: "",
      },
      null,
    );

    expect(mockApis.adminUpsertUser).toHaveBeenCalledWith("@user:example.com", {});
  });

  it("fails when the Matrix profile cannot be read, so the message is retried", async () => {
    mockApis.getProfile.mockRejectedValue(new Error("connect ECONNREFUSED"));

    await expect(reconciler().reconcile("@user:example.com", latest, null)).rejects.toThrow("ECONNREFUSED");
    expect(mockIntent.setDisplayName).not.toHaveBeenCalled();
  });
});
