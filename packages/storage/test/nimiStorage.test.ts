// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { Constants, type IStorage } from "@chili3d/core";
import type { NimiAppScope, NimiShellElement } from "@nimiplatform/app-shell";
import { rs } from "@rstest/core";
import {
    documentAssetPath,
    GUEST_DB_NAME,
    isNotFoundError,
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
    test("detects live Nimi Runtime hyphenated BridgeError not-found without status property", () => {
        const liveBridgeError = { name: "BridgeError", code: "not-found", message: "not-found" };
        expect(isNotFoundError(liveBridgeError)).toBe(true);
        expect(isNotFoundError({ status: 404 })).toBe(true);
        expect(isNotFoundError({ code: "ENOENT", message: "missing" })).toBe(true);
        expect(isNotFoundError({ code: "PERMISSION_DENIED", message: "forbidden" })).toBe(false);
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
        expect(storage.getStatus().mode).toBe("guest");

        await storage.put(Constants.DBName, Constants.DocumentTable, "d1", { id: "d1", name: "Guest Box" });
        await storage.put(Constants.DBName, Constants.RecentTable, "d1", {
            id: "d1",
            name: "Guest Box",
            date: 1000,
        });

        expect(await guest.get(GUEST_DB_NAME, Constants.DocumentTable, "d1")).toEqual({
            id: "d1",
            name: "Guest Box",
        });
        expect(await storage.page(Constants.DBName, Constants.RecentTable, 0)).toHaveLength(1);
    });

    test("handles missing Nimi PC recents/documents via BridgeError not-found and writes assets + normalized JSON", async () => {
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

    test("isolates guest drafts on connect and imports only after explicit user action", async () => {
        const guest = createMemoryStorage();
        const { scope, assetStore } = createMockRuntimeScope("view-a");
        const storage = new NimiHybridStorage({
            guestStorage: guest,
            getShell: () => null,
            autoAttachShell: false,
        });

        // Create a guest draft while disconnected.
        await storage.put(Constants.DBName, Constants.DocumentTable, "guest-1", {
            id: "guest-1",
            name: "Bracket Draft",
        });
        await storage.put(Constants.DBName, Constants.RecentTable, "guest-1", {
            id: "guest-1",
            name: "Bracket Draft",
            date: 1234,
        });

        // Connect to Nimi PC: must NOT silently merge guest drafts!
        storage.applyScope(scope);
        const pending = await storage.refreshPendingGuestDrafts();
        expect(pending).toBe(1);
        expect(storage.getStatus().pendingGuestDraftCount).toBe(1);
        expect(assetStore.has(documentAssetPath("guest-1"))).toBe(false);
        expect(await storage.page(Constants.DBName, Constants.RecentTable, 0)).toEqual([]);

        // User explicitly confirms import.
        const imported = await storage.importGuestDraftsToNimiPC();
        expect(imported).toEqual({ imported: 1 });
        expect(storage.getStatus().pendingGuestDraftCount).toBe(0);
        expect(assetStore.has(documentAssetPath("guest-1"))).toBe(true);
        expect(await storage.page(Constants.DBName, Constants.RecentTable, 0)).toHaveLength(1);
        // Guest draft removed from guest store after confirmed import.
        expect(await guest.page(GUEST_DB_NAME, Constants.RecentTable, 0)).toEqual([]);
    });

    test("clears cached authenticated data immediately on revocation, sign-out, or account switch", async () => {
        const guest = createMemoryStorage();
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
                detail: { scope: accountB.scope, viewKey: "view-account-b" },
            }),
        );
        expect(await storage.page(Constants.DBName, Constants.RecentTable, 0)).toEqual([]);

        // Revoke -> drops back to guest partition with empty guest storage.
        fakeShell.dispatchEvent(new CustomEvent("nimi:revoked", { detail: { reasonCode: "REVOKED" } }));
        expect(storage.getStatus().mode).toBe("guest");
        expect(await storage.page(Constants.DBName, Constants.RecentTable, 0)).toEqual([]);
    });
});
