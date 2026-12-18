// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    Constants,
    type INimiManagedStorage,
    type IStorage,
    Logger,
    type NimiStorageStatusSnapshot,
    type RecentDocumentDTO,
} from "@chili3d/core";
import {
    getNimiShell,
    isNimiConnectionRequiredResult,
    type NimiAppScope,
    type NimiRequireRuntimeOptions,
    type NimiRequireRuntimeResult,
    type NimiShellElement,
    requireNimiRuntime,
    waitForNimiShell,
} from "@nimiplatform/app-shell";
import type { NimiJsonValue } from "@nimiplatform/sdk/contracts";
import { IndexedDBStorage } from "./indexedDBStorage";

export const GUEST_DB_NAME = "chili3d-guest";
export const NIMI_RECENTS_JSON_PATH = "chili3d-recents-v1.json";
export const NIMI_DOCUMENT_ASSET_PREFIX = "chili3d/v1/documents/";
export const NIMI_THUMBNAIL_ASSET_PREFIX = "chili3d/v1/thumbnails/";
const ASSET_WRITE_CHUNK_BYTES = 512 * 1024;
const PAGE_SIZE = 20;

interface StoredRecentRecord {
    readonly id: string;
    readonly name: string;
    readonly date: number;
    readonly thumbnailPath?: string;
}

interface StoredRecentsIndex {
    readonly format: "chili3d.recents/v1";
    readonly items: StoredRecentRecord[];
}

export interface NimiHybridStorageOptions {
    readonly guestStorage?: IStorage;
    readonly getShell?: () => NimiShellElement | null;
    readonly waitForShell?: () => Promise<NimiShellElement>;
    readonly requireRuntime?: (options?: NimiRequireRuntimeOptions) => Promise<NimiRequireRuntimeResult>;
    readonly autoAttachShell?: boolean;
}

function encodeAssetSegment(id: string): string {
    return encodeURIComponent(id).replace(/%/gu, "_");
}

export function documentAssetPath(id: string): string {
    return `${NIMI_DOCUMENT_ASSET_PREFIX}${encodeAssetSegment(id)}.chili.json`;
}

export function thumbnailAssetPath(id: string): string {
    return `${NIMI_THUMBNAIL_ASSET_PREFIX}${encodeAssetSegment(id)}.thumb.txt`;
}

/**
 * Normalizes any value to a strict `NimiJsonValue` (`undefined` optional fields stripped,
 * Dates serialized) before invoking `scope.client.storage.writeJson`.
 */
export function normalizeJsonPayload<T>(payload: T): NimiJsonValue {
    return JSON.parse(JSON.stringify(payload)) as NimiJsonValue;
}

/**
 * Detects missing-document / missing-asset errors from live Nimi Runtime `BridgeError`
 * (`code: 'not-found'`, `message: 'not-found'`, hyphenated with no `.status` property)
 * as well as standard 404/ENOENT errors.
 */
export function isNotFoundError(error: unknown): boolean {
    if (!error || typeof error !== "object") return false;
    const record = error as {
        code?: unknown;
        reasonCode?: unknown;
        status?: unknown;
        statusCode?: unknown;
        message?: unknown;
    };
    if (record.status === 404 || record.statusCode === 404) return true;
    const combined = [record.code, record.reasonCode, record.message]
        .filter((part) => typeof part === "string" || typeof part === "number")
        .map((part) => String(part).toLowerCase())
        .join(" ");
    return (
        combined.includes("not-found")
        || combined.includes("not_found")
        || combined.includes("not found")
        || combined.includes("enoent")
    );
}

function asChunkedStream(bytes: Uint8Array): AsyncIterable<Uint8Array> {
    return {
        async *[Symbol.asyncIterator]() {
            if (bytes.byteLength === 0) return;
            for (let offset = 0; offset < bytes.byteLength; offset += ASSET_WRITE_CHUNK_BYTES) {
                const end = Math.min(bytes.byteLength, offset + ASSET_WRITE_CHUNK_BYTES);
                yield bytes.subarray(offset, end);
            }
        },
    };
}

async function readAssetBytes(scope: NimiAppScope, relativePath: string): Promise<Uint8Array> {
    const result = await scope.client.storage.assets.read({ relativePath });
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of result.body) {
        chunks.push(chunk);
        total += chunk.byteLength;
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return merged;
}

async function writeAssetBytes(
    scope: NimiAppScope,
    relativePath: string,
    bytes: Uint8Array,
    mediaType: string,
): Promise<void> {
    await scope.client.storage.assets.write({
        relativePath,
        body: bytes.byteLength > ASSET_WRITE_CHUNK_BYTES ? asChunkedStream(bytes) : bytes,
        mediaType,
        overwrite: true,
    });
}

function parseRecentsIndex(raw: unknown): StoredRecentRecord[] {
    if (!raw || typeof raw !== "object") return [];
    const obj = raw as { items?: unknown };
    if (!Array.isArray(obj.items)) return [];
    const records: StoredRecentRecord[] = [];
    for (const entry of obj.items) {
        if (!entry || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        if (typeof rec["id"] !== "string" || typeof rec["name"] !== "string") continue;
        const date = typeof rec["date"] === "number" && Number.isFinite(rec["date"]) ? rec["date"] : 0;
        const thumbnailPath = typeof rec["thumbnailPath"] === "string" ? rec["thumbnailPath"] : undefined;
        records.push({
            id: rec["id"],
            name: rec["name"],
            date,
            ...(thumbnailPath ? { thumbnailPath } : {}),
        });
    }
    return records;
}

/**
 * Dual-partition storage adapter for Chili3D on Nimi Desktop (`managed-web`) and Hosted Web (`web`).
 *
 * - **Guest mode (`scope === null`)**: persists exclusively to an isolated local IndexedDB
 *   database (`chili3d-guest`). Never contacts Nimi Runtime or opens Nimi Center on startup.
 * - **Connected Nimi PC mode (`scope !== null`)**: persists full CAD documents to Nimi Runtime
 *   managed `assets` (supporting >256 KiB projects) and maintains a lightweight recents index
 *   in Runtime JSON storage (`chili3d-recents-v1.json`).
 * - **Strict account & guest isolation**: clears authenticated in-memory caches immediately on
 *   `nimi:scope-change` (`scope: null`), `nimi:revoked`, `nimi:disconnected`, or account switch,
 *   and never silently merges guest drafts into Nimi PC storage.
 */
export class NimiHybridStorage implements INimiManagedStorage {
    readonly isNimiManagedStorage = true as const;

    private readonly guestStorage: IStorage;
    private readonly getShellFn: () => NimiShellElement | null;
    private readonly waitForShellFn: () => Promise<NimiShellElement>;
    private readonly requireRuntimeFn: (
        options?: NimiRequireRuntimeOptions,
    ) => Promise<NimiRequireRuntimeResult>;

    private activeScope: NimiAppScope | null = null;
    private activeViewKey: string | null = null;
    private recentsCache: StoredRecentRecord[] | null = null;
    private pendingGuestDraftCount = 0;
    private readonly dismissedImportViewKeys = new Set<string>();
    private readonly listeners = new Set<(status: NimiStorageStatusSnapshot) => void>();
    private attachedShell: NimiShellElement | null = null;
    private guestInitialized = false;
    private disposed = false;

    constructor(options: NimiHybridStorageOptions = {}) {
        this.guestStorage = options.guestStorage ?? new IndexedDBStorage();
        this.getShellFn = options.getShell ?? (() => (typeof document !== "undefined" ? getNimiShell() : null));
        this.waitForShellFn = options.waitForShell ?? (() => waitForNimiShell({ timeoutMs: 10_000 }));
        this.requireRuntimeFn = options.requireRuntime ?? requireNimiRuntime;

        if (options.autoAttachShell !== false) {
            this.initPassiveShellLifecycle();
        }
    }

    getStatus(): NimiStorageStatusSnapshot {
        const connected = this.activeScope !== null && !this.activeScope.signal.aborted;
        return {
            mode: connected ? "nimi-pc" : "guest",
            viewKey: connected ? this.activeViewKey : null,
            pendingGuestDraftCount: connected ? this.pendingGuestDraftCount : 0,
        };
    }

    subscribeStatus(listener: (status: NimiStorageStatusSnapshot) => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    private emitStatus(): void {
        const snapshot = this.getStatus();
        for (const listener of this.listeners) {
            try {
                listener(snapshot);
            } catch (error) {
                Logger.warn("Nimi storage status listener failed", error);
            }
        }
    }

    private initPassiveShellLifecycle(): void {
        const immediate = this.getShellFn();
        if (immediate) {
            this.attachShell(immediate);
            return;
        }
        if (typeof document !== "undefined" && document.querySelector("nimi-shell")) {
            void this.waitForShellFn()
                .then((shell) => {
                    if (!this.disposed) this.attachShell(shell);
                })
                .catch(() => undefined);
        }
    }

    attachShell(shell: NimiShellElement): void {
        if (this.attachedShell === shell) return;
        this.detachShell();
        this.attachedShell = shell;
        shell.addEventListener("nimi:scope-change", this.handleScopeChangeEvent);
        shell.addEventListener("nimi:revoked", this.handleRevokedEvent);
        shell.addEventListener("nimi:disconnected", this.handleRevokedEvent);
        this.applyScope(shell.scope);
    }

    dispose(): void {
        this.disposed = true;
        this.detachShell();
        this.clearAuthenticatedState();
    }

    private detachShell(): void {
        if (!this.attachedShell) return;
        this.attachedShell.removeEventListener("nimi:scope-change", this.handleScopeChangeEvent);
        this.attachedShell.removeEventListener("nimi:revoked", this.handleRevokedEvent);
        this.attachedShell.removeEventListener("nimi:disconnected", this.handleRevokedEvent);
        this.attachedShell = null;
    }

    private readonly handleScopeChangeEvent = (ev: Event) => {
        const detail = (ev as CustomEvent<{ scope: NimiAppScope | null }>).detail;
        this.applyScope(detail?.scope ?? null);
    };

    private readonly handleRevokedEvent = () => {
        this.applyScope(null);
    };

    applyScope(scope: NimiAppScope | null): void {
        const nextValid = scope && !scope.signal.aborted ? scope : null;
        if (!nextValid) {
            const changed = this.activeScope !== null || this.activeViewKey !== null;
            this.clearAuthenticatedState();
            if (changed) this.emitStatus();
            return;
        }

        const previousViewKey = this.activeViewKey;
        const switchedAccount = previousViewKey !== null && previousViewKey !== nextValid.viewKey;
        if (switchedAccount || this.activeScope !== nextValid) {
            // Clear any cached private metadata from a prior account or prior scope.
            this.recentsCache = null;
        }
        this.activeScope = nextValid;
        this.activeViewKey = nextValid.viewKey;
        nextValid.signal.addEventListener(
            "abort",
            () => {
                if (this.activeScope === nextValid) {
                    this.clearAuthenticatedState();
                    this.emitStatus();
                }
            },
            { once: true },
        );

        void this.refreshPendingGuestDrafts().catch(() => undefined);
        this.emitStatus();
    }

    private clearAuthenticatedState(): void {
        this.activeScope = null;
        this.activeViewKey = null;
        this.recentsCache = null;
        this.pendingGuestDraftCount = 0;
    }

    async connectNimiStorage(): Promise<boolean> {
        const result = await this.requireRuntimeFn({
            feature: "Nimi PC Storage",
            action: "storage",
        });
        if (!result.ok) {
            if (isNimiConnectionRequiredResult(result)) return false;
            return false;
        }
        this.applyScope(result.scope);
        await this.refreshPendingGuestDrafts();
        return true;
    }

    private async ensureGuestDB(): Promise<void> {
        if (this.guestInitialized) return;
        await this.guestStorage.createDBIfNeeded(GUEST_DB_NAME, [
            Constants.DocumentTable,
            Constants.RecentTable,
        ]);
        this.guestInitialized = true;
    }

    private getLiveScopeOrThrow(): NimiAppScope | null {
        if (!this.activeScope) return null;
        if (this.activeScope.signal.aborted) {
            this.clearAuthenticatedState();
            this.emitStatus();
            throw new Error("Nimi PC session disconnected before storage operation completed.");
        }
        return this.activeScope;
    }

    async createDBIfNeeded(_database: string, tables: string[]): Promise<void> {
        await this.guestStorage.createDBIfNeeded(GUEST_DB_NAME, tables);
        this.guestInitialized = true;
    }

    async get(_database: string, table: string, id: string): Promise<any> {
        const scope = this.getLiveScopeOrThrow();
        if (!scope) {
            await this.ensureGuestDB();
            return this.guestStorage.get(GUEST_DB_NAME, table, id);
        }

        if (table === Constants.DocumentTable) {
            try {
                const bytes = await readAssetBytes(scope, documentAssetPath(id));
                return JSON.parse(new TextDecoder().decode(bytes));
            } catch (error) {
                if (isNotFoundError(error)) return undefined;
                throw error;
            }
        }

        if (table === Constants.RecentTable) {
            const records = await this.readRecentsIndex(scope);
            const found = records.find((item) => item.id === id);
            if (!found) return undefined;
            return this.hydrateRecentDto(scope, found);
        }

        try {
            const doc = await scope.client.storage.readJson(`chili3d-kv-${encodeAssetSegment(table)}-${encodeAssetSegment(id)}.json`);
            return doc.value;
        } catch (error) {
            if (isNotFoundError(error)) return undefined;
            throw error;
        }
    }

    async put(_database: string, table: string, id: string, value: any): Promise<boolean> {
        const scope = this.getLiveScopeOrThrow();
        if (!scope) {
            await this.ensureGuestDB();
            return this.guestStorage.put(GUEST_DB_NAME, table, id, value);
        }

        if (table === Constants.DocumentTable) {
            const normalized = normalizeJsonPayload(value);
            const bytes = new TextEncoder().encode(JSON.stringify(normalized));
            await writeAssetBytes(scope, documentAssetPath(id), bytes, "application/json");
            return true;
        }

        if (table === Constants.RecentTable) {
            const dto = value as Partial<RecentDocumentDTO>;
            let thumbnailPath: string | undefined;
            if (typeof dto.image === "string" && dto.image.length > 0) {
                thumbnailPath = thumbnailAssetPath(id);
                const thumbBytes = new TextEncoder().encode(dto.image);
                await writeAssetBytes(scope, thumbnailPath, thumbBytes, "text/plain");
            }
            const current = await this.readRecentsIndex(scope);
            const nextEntry: StoredRecentRecord = {
                id,
                name: typeof dto.name === "string" ? dto.name : id,
                date: typeof dto.date === "number" && Number.isFinite(dto.date) ? dto.date : Date.now(),
                ...(thumbnailPath ? { thumbnailPath } : {}),
            };
            const filtered = current.filter((item) => item.id !== id);
            filtered.unshift(nextEntry);
            await this.writeRecentsIndex(scope, filtered);
            return true;
        }

        await scope.client.storage.writeJson(
            `chili3d-kv-${encodeAssetSegment(table)}-${encodeAssetSegment(id)}.json`,
            normalizeJsonPayload(value),
        );
        return true;
    }

    async delete(_database: string, table: string, id: string): Promise<boolean> {
        const scope = this.getLiveScopeOrThrow();
        if (!scope) {
            await this.ensureGuestDB();
            return this.guestStorage.delete(GUEST_DB_NAME, table, id);
        }

        if (table === Constants.DocumentTable) {
            try {
                await scope.client.storage.assets.remove(documentAssetPath(id));
            } catch (error) {
                if (!isNotFoundError(error)) throw error;
            }
            return true;
        }

        if (table === Constants.RecentTable) {
            const current = await this.readRecentsIndex(scope);
            const next = current.filter((item) => item.id !== id);
            await this.writeRecentsIndex(scope, next);
            try {
                await scope.client.storage.assets.remove(thumbnailAssetPath(id));
            } catch (error) {
                if (!isNotFoundError(error)) throw error;
            }
            return true;
        }

        try {
            await scope.client.storage.removeJson(
                `chili3d-kv-${encodeAssetSegment(table)}-${encodeAssetSegment(id)}.json`,
            );
        } catch (error) {
            if (!isNotFoundError(error)) throw error;
        }
        return true;
    }

    async page(_database: string, table: string, page: number): Promise<any[]> {
        const scope = this.getLiveScopeOrThrow();
        if (!scope) {
            await this.ensureGuestDB();
            return this.guestStorage.page(GUEST_DB_NAME, table, page);
        }

        if (table === Constants.RecentTable) {
            const records = await this.readRecentsIndex(scope);
            const sorted = [...records].sort((a, b) => b.date - a.date);
            const start = Math.max(0, page) * PAGE_SIZE;
            const slice = sorted.slice(start, start + PAGE_SIZE);
            return Promise.all(slice.map((entry) => this.hydrateRecentDto(scope, entry)));
        }

        return [];
    }

    private async readRecentsIndex(scope: NimiAppScope): Promise<StoredRecentRecord[]> {
        if (this.recentsCache !== null && this.activeScope === scope) {
            return [...this.recentsCache];
        }
        try {
            const doc = await scope.client.storage.readJson(NIMI_RECENTS_JSON_PATH);
            const items = parseRecentsIndex(doc.value);
            if (this.activeScope === scope) {
                this.recentsCache = items;
            }
            return [...items];
        } catch (error) {
            if (isNotFoundError(error)) {
                if (this.activeScope === scope) {
                    this.recentsCache = [];
                }
                return [];
            }
            throw error;
        }
    }

    private async writeRecentsIndex(scope: NimiAppScope, items: StoredRecentRecord[]): Promise<void> {
        const payload: StoredRecentsIndex = {
            format: "chili3d.recents/v1",
            items,
        };
        await scope.client.storage.writeJson(NIMI_RECENTS_JSON_PATH, normalizeJsonPayload(payload));
        if (this.activeScope === scope) {
            this.recentsCache = [...items];
        }
    }

    private async hydrateRecentDto(
        scope: NimiAppScope,
        record: StoredRecentRecord,
    ): Promise<RecentDocumentDTO> {
        let image: string | undefined;
        if (record.thumbnailPath) {
            try {
                const bytes = await readAssetBytes(scope, record.thumbnailPath);
                image = new TextDecoder().decode(bytes);
            } catch (error) {
                if (!isNotFoundError(error)) {
                    Logger.warn(`Failed to load thumbnail for ${record.id}`, error);
                }
            }
        }
        return {
            id: record.id,
            name: record.name,
            date: record.date,
            image: image ?? "",
        };
    }

    private async listAllGuestRecents(): Promise<RecentDocumentDTO[]> {
        await this.ensureGuestDB();
        const all: RecentDocumentDTO[] = [];
        for (let pageIndex = 0; ; pageIndex++) {
            const batch = (await this.guestStorage.page(
                GUEST_DB_NAME,
                Constants.RecentTable,
                pageIndex,
            )) as RecentDocumentDTO[];
            all.push(...batch);
            if (batch.length < PAGE_SIZE) break;
        }
        return all;
    }

    async refreshPendingGuestDrafts(): Promise<number> {
        if (!this.activeScope || this.activeScope.signal.aborted) {
            this.pendingGuestDraftCount = 0;
            return 0;
        }
        if (this.activeViewKey && this.dismissedImportViewKeys.has(this.activeViewKey)) {
            this.pendingGuestDraftCount = 0;
            return 0;
        }
        try {
            const drafts = await this.listAllGuestRecents();
            this.pendingGuestDraftCount = drafts.length;
            this.emitStatus();
            return drafts.length;
        } catch {
            this.pendingGuestDraftCount = 0;
            return 0;
        }
    }

    async importGuestDraftsToNimiPC(): Promise<{ imported: number }> {
        const scope = this.getLiveScopeOrThrow();
        if (!scope) {
            throw new Error("Connect your Nimi PC before importing guest drafts.");
        }
        const drafts = await this.listAllGuestRecents();
        let imported = 0;
        for (const draft of drafts) {
            const docData = await this.guestStorage.get(GUEST_DB_NAME, Constants.DocumentTable, draft.id);
            if (docData !== undefined) {
                await this.put(Constants.DBName, Constants.DocumentTable, draft.id, docData);
                await this.put(Constants.DBName, Constants.RecentTable, draft.id, draft);
                await this.guestStorage.delete(GUEST_DB_NAME, Constants.DocumentTable, draft.id);
                await this.guestStorage.delete(GUEST_DB_NAME, Constants.RecentTable, draft.id);
                imported++;
            } else {
                await this.guestStorage.delete(GUEST_DB_NAME, Constants.RecentTable, draft.id);
            }
        }
        this.pendingGuestDraftCount = 0;
        this.emitStatus();
        return { imported };
    }

    dismissGuestDraftImport(): void {
        if (this.activeViewKey) {
            this.dismissedImportViewKeys.add(this.activeViewKey);
        }
        this.pendingGuestDraftCount = 0;
        this.emitStatus();
    }

    async discardGuestDrafts(): Promise<void> {
        const drafts = await this.listAllGuestRecents();
        for (const draft of drafts) {
            await this.guestStorage.delete(GUEST_DB_NAME, Constants.DocumentTable, draft.id);
            await this.guestStorage.delete(GUEST_DB_NAME, Constants.RecentTable, draft.id);
        }
        this.pendingGuestDraftCount = 0;
        this.emitStatus();
    }
}
