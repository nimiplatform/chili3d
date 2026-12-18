// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

export interface IStorage {
    createDBIfNeeded(database: string, tables: string[]): Promise<void>;
    get(database: string, table: string, id: string): Promise<any>;
    put(database: string, table: string, id: string, value: any): Promise<boolean>;
    delete(database: string, table: string, id: string): Promise<boolean>;
    page(database: string, table: string, page: number): Promise<any[]>;
}

export type NimiStorageMode = "guest" | "nimi-pc";

export interface NimiStorageStatusSnapshot {
    readonly mode: NimiStorageMode;
    readonly viewKey: string | null;
    readonly pendingGuestDraftCount: number;
}

export interface INimiManagedStorage extends IStorage {
    readonly isNimiManagedStorage: true;
    getStatus(): NimiStorageStatusSnapshot;
    subscribeStatus(listener: (status: NimiStorageStatusSnapshot) => void): () => void;
    connectNimiStorage(): Promise<boolean>;
    refreshPendingGuestDrafts(): Promise<number>;
    importGuestDraftsToNimiPC(): Promise<{ imported: number }>;
    dismissGuestDraftImport(): void;
    discardGuestDrafts(): Promise<void>;
}

export function isNimiManagedStorage(storage: IStorage | undefined): storage is INimiManagedStorage {
    return Boolean(
        storage && (storage as Partial<INimiManagedStorage>).isNimiManagedStorage === true,
    );
}
