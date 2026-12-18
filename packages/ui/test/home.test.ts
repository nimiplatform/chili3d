// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { describe, expect, rs, test } from "@rstest/core";

rs.mock("../src/home/home.module.css", () => ({
    root: "root",
    left: "left",
    top: "top",
    logo: "logo",
    logoText: "logoText",
    wordmark: "wordmark",
    version: "version",
    buttons: "buttons",
    button: "button",
    back: "back",
    settingsPanel: "settingsPanel",
    settingItem: "settingItem",
    settingLabel: "settingLabel",
    settingControl: "settingControl",
    wideControl: "wideControl",
    socialPanel: "socialPanel",
    socialItem: "socialItem",
    right: "right",
    page: "page",
    header: "header",
    welcome: "welcome",
    subtitle: "subtitle",
    sectionTitle: "sectionTitle",
    sectionVideo: "sectionVideo",
    contentRow: "contentRow",
    recentColumn: "recentColumn",
    empty: "empty",
    documents: "documents",
    document: "document",
    img: "img",
    description: "description",
    title: "title",
    date: "date",
    delete: "delete",
    videoColumn: "videoColumn",
    videoSectionHeader: "videoSectionHeader",
    moreLink: "moreLink",
    videoScroll: "videoScroll",
    videoSection: "videoSection",
    videos: "videos",
    video: "video",
    videoThumbnail: "videoThumbnail",
    videoImg: "videoImg",
    playOverlay: "playOverlay",
    playIcon: "playIcon",
    videoMeta: "videoMeta",
    videoItemTitle: "videoItemTitle",
    videoDate: "videoDate",
}));

rs.mock("../src/home/languageSelector", () => ({
    LanguageSelector: () => document.createElement("select"),
}));
rs.mock("../src/home/themeSelector", () => ({
    ThemeSelector: () => document.createElement("select"),
}));
rs.mock("../src/home/navigation3DSelector", () => ({
    Navigation3DSelector: () => document.createElement("select"),
}));
rs.mock("../src/home/orbitModeSelector", () => ({
    OrbitModeSelector: () => document.createElement("select"),
}));

import "./_helpers/mockElement";

import type { IApplication, INimiManagedStorage, NimiStorageStatusSnapshot } from "@chili3d/core";
import { Home } from "../src/home/home";

describe("Home non-intrusive Nimi layout", () => {
    test("renders recent projects without Nimi status bars, Guest Preview badges, or import banners", async () => {
        (globalThis as Record<string, unknown>)["__APP_VERSION__"] = "0.8.0";
        const originalFetch = globalThis.fetch;
        globalThis.fetch = rs.fn(async () => ({
            json: async () => ({ recent: { items: [] }, cases: { items: [] } }),
        })) as unknown as typeof fetch;

        const listeners = new Set<(status: NimiStorageStatusSnapshot) => void>();
        let mode: "guest" | "nimi-pc" = "guest";
        let recents = [{ id: "local-1", name: "Local Cube", date: 1000, image: "" }];
        const connectSpy = rs.fn(async () => false);

        const storage: INimiManagedStorage = {
            isNimiManagedStorage: true,
            getStatus: () => ({ mode, viewKey: mode === "nimi-pc" ? "view-a" : null }),
            subscribeStatus: (listener) => {
                listeners.add(listener);
                return () => listeners.delete(listener);
            },
            connectNimiStorage: connectSpy,
            createDBIfNeeded: async () => {},
            get: async () => undefined,
            put: async () => true,
            delete: async () => true,
            page: async () => recents,
        };

        const mainWindow = document.createElement("div");
        document.body.appendChild(mainWindow);

        try {
            const app = {
                documents: [],
                activeView: undefined,
                storage,
                mainWindow,
                openDocument: rs.fn(),
            } as unknown as IApplication;

            const home = new Home(app);
            await home.render();

            // Passive startup: zero connect attempts, zero Nimi chrome or Guest Preview badges.
            expect(connectSpy).not.toHaveBeenCalled();
            expect(home.textContent).not.toMatch(/Guest|Nimi PC|Connect Nimi|Import/iu);
            expect(home.querySelector("nimi-model-pill")).toBeNull();
            expect(home.textContent).toContain("Local Cube");

            // Switching to connected Nimi PC refreshes recent items silently without any import banner.
            mode = "nimi-pc";
            recents = [{ id: "cloud-1", name: "Nimi Bracket", date: 2000, image: "" }];
            for (const listener of listeners) listener(storage.getStatus());
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(home.textContent).toContain("Nimi Bracket");
            expect(home.textContent).not.toMatch(/Guest|Nimi PC|Import/iu);
        } finally {
            mainWindow.remove();
            globalThis.fetch = originalFetch;
        }
    });
});
