// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { Constants, type IStorage } from "@chili3d/core";
import type { NimiAppScope, NimiShellElement } from "@nimiplatform/app-shell";
import { isNimiStorageNotFoundError } from "@nimiplatform/sdk/app";
import { rs } from "@rstest/core";
import {
    documentAssetPath,
    GUEST_DB_NAME,
    isExplicitScopeClear,
    NIMI_RECENTS_JSON_PATH,
    NimiHybridStorage,
    normalizeJsonPayload,
} from "../src/nimiStorage";

function createMemoryStorage(): IStorage & { dump(): Record<string, Record<string, unknown>> } {
    const stores = new Map<string, Map<string, unknown>>();
    const keyFor = (db: string, table: string) => `${db}::${table}`;
    return {
        async createDBIfNeeded(db: string, tables: string[]) {
            for (const t of tables) {
                if (!stores.has(keyFor(db, t))) stores.set(keyFor(db, t), new Map());
            }
        },
        async get(db: string, table: string, id: string) {
            return stores.get(keyFor(db, table))?.get(id);
        },
        async put(db: string, table: string, id: string, value: unknown) {
            const k = keyFor(db, table);
            if (!stores.has(k)) stores.set(k, new Map());
            stores.get(k)!.set(id, value);
            return true;
        },
        async delete(db: string, table: string, id: string) {
            stores.get(keyFor(db, table))?.delete(id);
            return true;
        },
        async page(db: string, table: string, page: number) {
            const items = Array.from(stores.get(keyFor(db, table))?.values() ?? []);
            return items.slice(page * 20, (page + 1) * 20);
        },
        dump() {
            const out: Record<string, Record<string, unknown>> = {};
            for (const [k, map] of stores) {
                out[k] = Object.fromEntries(map.entries());
            }
            return out;
        },
    };
}

function createBridgeNotFoundError(): Error & { code: string } {
    const err = new Error("not-found") as Error & { code: string };
    err.name = "BridgeError";
    err.code = "not-found";
    return err;
}

function createMockRuntimeScope(viewKey = "view-a") {
    const jsonStore = new Map<string, unknown>();
    const assetStore = new Map<string, Uint8Array>();
    const writeJsonSpy = rs.fn(async (relativePath: string, value: unknown) => {
        jsonStore.set(relativePath, value);
        return { value, sizeBytes: JSON.stringify(value).length };
    });
    const readJsonSpy = rs.fn(async (relativePath: string) => {
        if (!jsonStore.has(relativePath)) throw createBridgeNotFoundError();
        const value = jsonStore.get(relativePath);
        return { value, sizeBytes: JSON.stringify(value).length };
    });
    const controller = new AbortController();

    const scope: NimiAppScope = {
        viewKey,
        signal: controller.signal,
        features: {} as NimiAppScope["features"],
        client: {
            storage: {
                readJson: readJsonSpy,
                writeJson: writeJsonSpy,
                removeJson: rs.fn(async (relativePath: string) => {
                    jsonStore.delete(relativePath);
                    return { removed: true };
                }),
                assets: {
                    write: rs.fn(
                        async (input: {
                            relativePath: string;
                            body: Uint8Array | AsyncIterable<Uint8Array>;
                        }) => {
                            let bytes: Uint8Array;
                            if (input.body instanceof Uint8Array) {
                                bytes = input.body;
                            } else {
                                const chunks: Uint8Array[] = [];
                                let total = 0;
                                for await (const chunk of input.body) {
                                    chunks.push(chunk);
                                    total += chunk.byteLength;
                                }
                                bytes = new Uint8Array(total);
                                let offset = 0;
                                for (const chunk of chunks) {
                                    bytes.set(chunk, offset);
                                    offset += chunk.byteLength;
                                }
                            }
                            assetStore.set(input.relativePath, bytes);
                            return {
                                relativePath: input.relativePath,
                                sizeBytes: bytes.byteLength,
                                sha256: "sha256:test",
                                createdAt: new Date().toISOString(),
                                updatedAt: new Date().toISOString(),
                            };
                        },
                    ),
                    read: rs.fn(async (input: { relativePath: string }) => {
                        const bytes = assetStore.get(input.relativePath);
                        if (!bytes) throw createBridgeNotFoundError();
                        return {
                            asset: {
                                relativePath: input.relativePath,
                                sizeBytes: bytes.byteLength,
                                sha256: "sha256:test",
                                createdAt: new Date().toISOString(),
                                updatedAt: new Date().toISOString(),
                            },
                            range: { offset: 0, length: bytes.byteLength, totalSize: bytes.byteLength },
                            body: {
                                async *[Symbol.asyncIterator]() {
                                    yield bytes;
                                },
                            },
                        };
                    }),
                    remove: rs.fn(async (relativePath: string) => {
                        if (!assetStore.has(relativePath)) throw createBridgeNotFoundError();
                        assetStore.delete(relativePath);
                        return { removed: true };
                    }),
                },
            },
        } as unknown as NimiAppScope["client"],
    };

    return { scope, controller, jsonStore, assetStore, writeJsonSpy, readJsonSpy };
}

describe("NimiHybridStorage", () => {
    test("uses official isNimiStorageNotFoundError predicate across BridgeError, SDK, and gRPC shapes", () => {
        const liveBridgeError = { name: "BridgeError", code: "not-found", message: "not-found" };
        expect(isNimiStorageNotFoundError(liveBridgeError)).toBe(true);
        expect(isNimiStorageNotFoundError({ reasonCode: "APP_STORAGE_ENTRY_NOT_FOUND" })).toBe(true);
        expect(isNimiStorageNotFoundError({ grpcCode: 5 })).toBe(true);
        expect(isNimiStorageNotFoundError({ code: "PERMISSION_DENIED", message: "forbidden" })).toBe(false);
    });

    test("classifies transient vs explicit scope clears from retained/reason detail", () => {
        expect(
            isExplicitScopeClear({ scope: null, viewKey: "v1", retained: true, reason: "transient-disconnect" }),
        ).toBe(false);
        expect(isExplicitScopeClear({ scope: null, reason: "transient-disconnect" })).toBe(false);
        expect(isExplicitScopeClear({ scope: null })).toBe(false);
        expect(
            isExplicitScopeClear({ scope: null, viewKey: null, retained: false, reason: "signed-out" }),
        ).toBe(true);
        expect(isExplicitScopeClear({ scope: null, viewKey: null, retained: false, reason: "revoked" })).toBe(
            true,
        );
        expect(isExplicitScopeClear({ scope: null, reason: "manual-disconnect" })).toBe(true);
    });

    test("normalizes JSON payloads stripping undefined optional properties and serializing Dates", () => {
        const normalized = normalizeJsonPayload({
            id: "doc-1",
            optional: undefined,
            createdAt: new Date("2026-01-01T00:00:00.000Z"),
        }) as Record<string, unknown>;
        expect("optional" in normalized).toBe(false);
        expect(normalized["createdAt"]).toBe("2026-01-01T00:00:00.000Z");
    });

    test("starts passively in isolated guest IndexedDB without calling requireNimiRuntime", async () => {
        const guest = createMemoryStorage();
        const requireSpy = rs.fn(async () => ({
            ok: false as const,
            reason: "signed-out" as const,
            reasonCode: "NIMI_CONNECTION_REQUIRED" as const,
            prompted: true,
        }));
        const storage = new NimiHybridStorage({
            guestStorage: guest,
            requireRuntime: requireSpy,
            getShell: () => null,
        });

        expect(requireSpy).not.toHaveBeenCalled();
        expect(storage.getStatus()).toEqual({ mode: "guest", viewKey: null });

        await storage.put(Constants.DBName, Constants.DocumentTable, "d1", { id: "d1", name: "Local Box" });
        await storage.put(Constants.DBName, Constants.RecentTable, "d1", {
            id: "d1",
            name: "Local Box",
            date: 1000,
        });

        expect(await guest.get(GUEST_DB_NAME, Constants.DocumentTable, "d1")).toEqual({
            id: "d1",
            name: "Local Box",
        });
        expect(await storage.page(Constants.DBName, Constants.RecentTable, 0)).toHaveLength(1);
    });

    test("connectNimiStorage gates via requireNimiRuntime and returns false quietly on connection-required", async () => {
        const guest = createMemoryStorage();
        const requireSpy = rs.fn(async () => ({
            ok: false as const,
            reason: "disconnected" as const,
            reasonCode: "NIMI_CONNECTION_REQUIRED" as const,
            prompted: true,
        }));
        const storage = new NimiHybridStorage({
            guestStorage: guest,
            requireRuntime: requireSpy,
            getShell: () => null,
            autoAttachShell: false,
        });

        const connected = await storage.connectNimiStorage();
        expect(connected).toBe(false);
        expect(requireSpy).toHaveBeenCalledWith({
            feature: "Nimi PC Storage",
            action: "storage",
        });
        expect(storage.getStatus().mode).toBe("guest");
    });

    test("handles missing Nimi PC recents/documents via isNimiStorageNotFoundError and writes assets + normalized JSON", async () => {
        const guest = createMemoryStorage();
        const { scope, assetStore, writeJsonSpy } = createMockRuntimeScope("view-a");
        const storage = new NimiHybridStorage({
            guestStorage: guest,
            getShell: () => null,
            autoAttachShell: false,
        });
        storage.applyScope(scope);

        // Fresh Nimi PC partition throws BridgeError('not-found') -> returns empty/undefined cleanly.
        expect(await storage.page(Constants.DBName, Constants.RecentTable, 0)).toEqual([]);
        expect(await storage.get(Constants.DBName, Constants.DocumentTable, "missing")).toBeUndefined();
        expect(await storage.delete(Constants.DBName, Constants.DocumentTable, "missing")).toBe(true);

        // Write a CAD document + recent entry with thumbnail.
        await storage.put(Constants.DBName, Constants.DocumentTable, "cad-1", {
            id: "cad-1",
            name: "Phone Stand",
            extra: undefined,
        });
        await storage.put(Constants.DBName, Constants.RecentTable, "cad-1", {
            id: "cad-1",
            name: "Phone Stand",
            date: 2000,
            image: "data:image/png;base64,AAAA",
        });

        expect(assetStore.has(documentAssetPath("cad-1"))).toBe(true);
        expect(writeJsonSpy).toHaveBeenCalledWith(
            NIMI_RECENTS_JSON_PATH,
            expect.objectContaining({
                format: "chili3d.recents/v1",
                items: [
                    expect.objectContaining({
                        id: "cad-1",
                        name: "Phone Stand",
                        date: 2000,
                    }),
                ],
            }),
        );

        const loadedDoc = await storage.get(Constants.DBName, Constants.DocumentTable, "cad-1");
        expect(loadedDoc).toEqual({ id: "cad-1", name: "Phone Stand" });
        const recents = await storage.page(Constants.DBName, Constants.RecentTable, 0);
        expect(recents).toEqual([
            {
                id: "cad-1",
                name: "Phone Stand",
                date: 2000,
                image: "data:image/png;base64,AAAA",
            },
        ]);

        // Guest DB must remain completely untouched while connected!
        expect(await guest.page(GUEST_DB_NAME, Constants.RecentTable, 0)).toEqual([]);
    });

    test("preserves local projects and retained recents on transient nimi:scope-change without auto-merging guest data", async () => {
        const guest = createMemoryStorage();
        await guest.createDBIfNeeded(GUEST_DB_NAME, [Constants.DocumentTable, Constants.RecentTable]);
        await guest.put(GUEST_DB_NAME, Constants.DocumentTable, "local-1", {
            id: "local-1",
            name: "Local Bracket",
        });
        await guest.put(GUEST_DB_NAME, Constants.RecentTable, "local-1", {
            id: "local-1",
            name: "Local Bracket",
            date: 1000,
        });

        const accountA = createMockRuntimeScope("view-account-a");
        const fakeShell = Object.assign(new EventTarget(), {
            scope: accountA.scope,
        }) as unknown as NimiShellElement;

        const storage = new NimiHybridStorage({
            guestStorage: guest,
            getShell: () => fakeShell,
        });

        await storage.put(Constants.DBName, Constants.RecentTable, "doc-a", {
            id: "doc-a",
            name: "Account A Model",
            date: 5000,
            image: "data:image/png;base64,BBBB",
        });
        expect(accountA.assetStore.has(documentAssetPath("local-1"))).toBe(false);

        const statusSpy = rs.fn();
        storage.subscribeStatus(statusSpy);

        // Transient disconnect: abort old scope signal + dispatch retained scope-change.
        accountA.controller.abort();
        fakeShell.dispatchEvent(
            new CustomEvent("nimi:scope-change", {
                detail: {
                    scope: null,
                    viewKey: "view-account-a",
                    retained: true,
                    reason: "transient-disconnect",
                },
            }),
        );
        fakeShell.dispatchEvent(
            new CustomEvent("nimi:disconnected", {
                detail: { manual: false, retained: true },
            }),
        );

        // Must NOT emit destructive UI reset or wipe retained recents cache or local guest projects!
        expect(statusSpy).not.toHaveBeenCalled();
        expect(await storage.page(Constants.DBName, Constants.RecentTable, 0)).toEqual([
            {
                id: "doc-a",
                name: "Account A Model",
                date: 5000,
                image: "data:image/png;base64,BBBB",
            },
        ]);
        expect(await guest.get(GUEST_DB_NAME, Constants.DocumentTable, "local-1")).toEqual({
            id: "local-1",
            name: "Local Bracket",
        });
    });

    test("clears private Nimi PC recents cache only on explicit sign-out, revocation, or account switch while keeping local projects", async () => {
        const guest = createMemoryStorage();
        await guest.createDBIfNeeded(GUEST_DB_NAME, [Constants.DocumentTable, Constants.RecentTable]);
        await guest.put(GUEST_DB_NAME, Constants.DocumentTable, "local-1", {
            id: "local-1",
            name: "Local Bracket",
        });
        await guest.put(GUEST_DB_NAME, Constants.RecentTable, "local-1", {
            id: "local-1",
            name: "Local Bracket",
            date: 1000,
        });

        const accountA = createMockRuntimeScope("view-account-a");
        const accountB = createMockRuntimeScope("view-account-b");

        const fakeShell = Object.assign(new EventTarget(), {
            scope: accountA.scope,
        }) as unknown as NimiShellElement;

        const storage = new NimiHybridStorage({
            guestStorage: guest,
            getShell: () => fakeShell,
        });

        await storage.put(Constants.DBName, Constants.RecentTable, "doc-a", {
            id: "doc-a",
            name: "Account A Model",
            date: 5000,
        });
        expect((await storage.page(Constants.DBName, Constants.RecentTable, 0))[0]?.id).toBe("doc-a");

        // Switch to account B -> account A's cached recents MUST NOT appear!
        fakeShell.dispatchEvent(
            new CustomEvent("nimi:scope-change", {
                detail: {
                    scope: accountB.scope,
                    viewKey: "view-account-b",
                    retained: false,
                    reason: "session-changed",
                },
            }),
        );
        expect(await storage.page(Constants.DBName, Constants.RecentTable, 0)).toEqual([]);

        // Explicit sign-out -> clears private Nimi PC cache and restores local guest partition untouched.
        fakeShell.dispatchEvent(
            new CustomEvent("nimi:scope-change", {
                detail: {
                    scope: null,
                    viewKey: null,
                    retained: false,
                    reason: "signed-out",
                },
            }),
        );
        expect(storage.getStatus()).toEqual({ mode: "guest", viewKey: null });
        const localRecents = await storage.page(Constants.DBName, Constants.RecentTable, 0);
        expect(localRecents.map((item) => item.id)).toEqual(["local-1"]);

        // Reconnect and revoke -> drops private Nimi PC cache immediately.
        fakeShell.dispatchEvent(
            new CustomEvent("nimi:scope-change", {
                detail: {
                    scope: accountA.scope,
                    viewKey: "view-account-a",
                    retained: false,
                    reason: "connected",
                },
            }),
        );
        expect((await storage.page(Constants.DBName, Constants.RecentTable, 0))[0]?.id).toBe("doc-a");

        fakeShell.dispatchEvent(new CustomEvent("nimi:revoked", { detail: { reasonCode: "REVOKED" } }));
        expect(storage.getStatus()).toEqual({ mode: "guest", viewKey: null });
        expect((await storage.page(Constants.DBName, Constants.RecentTable, 0)).map((item) => item.id)).toEqual(
            ["local-1"],
        );
    });
});
