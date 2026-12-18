import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
    buildDevInjectedHeadHtml,
    createDevShellAssetMiddleware,
    DEV_PREVIEW_SANDBOX_PATH,
    injectHeadTagsIntoHtml,
    parseAppManifestV2,
    projectShellBootstrapFromManifest,
} from "@nimiplatform/app-tools/vite";
import { hostedWebViteConfig } from "@nimiplatform/app-tools/web/release";
import { createNimiLocalWebDevServer, readLocalWebDevelopment } from "@nimiplatform/app-tools/web/server";
import rspack from "@rspack/core";
import { TsCheckerRspackPlugin } from "ts-checker-rspack-plugin";
import packages from "./package.json" with { type: "json" };

const configDir = import.meta.dirname;
const developmentServiceWorker = `
self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", (event) => {
    event.waitUntil((async () => {
        const names = await caches.keys();
        await Promise.all(names.filter((name) => name.startsWith("chili3d-")).map((name) => caches.delete(name)));
        await self.registration.unregister();
        const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        await Promise.all(clients.map((client) => client.navigate(client.url)));
    })());
});
`;

function apiNotFoundMiddleware(req: { url?: string }, res: any, next: () => void) {
    const pathname = (req.url || "/").split("?")[0];
    if (pathname === "/api" || pathname.startsWith("/api/")) {
        res.writeHead(404, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        });
        res.end(JSON.stringify({ reasonCode: "NOT_FOUND", message: "Not found." }));
        return;
    }
    next();
}

export default async function (_env: Record<string, unknown> = {}, argv: Record<string, unknown> = {}) {
    const isServe = Boolean(
        argv?.env && (argv.env as Record<string, unknown>).WEBPACK_SERVE
        || process.argv.includes("serve")
        || process.argv.includes("dev"),
    );
    const isProduction = !isServe && (process.env.NODE_ENV === "production" || argv?.mode === "production");
    const buildTarget = process.env.NIMI_BUILD_TARGET
        || (process.env.NIMI_APP_CARRIER === "web" ? "web" : "desktop");
    const isWebCarrier = buildTarget === "web" || buildTarget === "web-release" || process.env.NIMI_APP_CARRIER === "web";
    const isWebRelease = !isServe && buildTarget === "web-release";

    const manifest = parseAppManifestV2(readFileSync(resolve(configDir, "nimi.app.yaml"), "utf8"));
    const isLocalWebDev = isServe && process.env.NIMI_WEB_LOCAL_DEV === "1";

    let localWebDevServer: Awaited<ReturnType<typeof createNimiLocalWebDevServer>> | null = null;
    let localWebInfo: ReturnType<typeof readLocalWebDevelopment> | null = null;
    let webConfigDefine: Record<string, string> = {};
    let shellBootstrap: Record<string, unknown>;
    let publicPath = "./";
    const outDir = resolve(configDir, isWebCarrier ? "dist-web" : "dist/renderer");

    if (isLocalWebDev) {
        localWebInfo = readLocalWebDevelopment(manifest, { root: configDir, env: process.env });
        localWebDevServer = await createNimiLocalWebDevServer({
            root: configDir,
            publicDir: resolve(configDir, "public"),
        });
        shellBootstrap = projectShellBootstrapFromManifest(manifest, {
            clientId: localWebInfo.config.clientId,
            officialWebBaseUrl: localWebInfo.config.officialWebBaseUrl,
            realmEnvironmentId: localWebInfo.config.realmEnvironmentId,
            realmBaseUrl: localWebInfo.config.realmBaseUrl,
            redirectUri: localWebInfo.config.redirectUri,
            credentialMode: localWebInfo.config.credentialMode,
            localDev: true,
            carrier: "hosted-web",
            shellVersion: "dev",
            previewSandboxUrl: DEV_PREVIEW_SANDBOX_PATH,
        });
        webConfigDefine = {
            __NIMI_APP_WEB_CONFIG__: JSON.stringify(localWebInfo.config),
        };
        publicPath = "/";
    } else if (isServe) {
        shellBootstrap = projectShellBootstrapFromManifest(manifest, {
            carrier: isWebCarrier ? "hosted-web" : "managed-web",
            shellVersion: "dev",
            previewSandboxUrl: DEV_PREVIEW_SANDBOX_PATH,
        });
        publicPath = "/";
    } else if (isWebRelease) {
        const hosted = hostedWebViteConfig(manifest, process.env, "same-origin-cookie", {
            root: configDir,
            outDir,
        });
        publicPath = hosted.base || "/";
        webConfigDefine = {
            __NIMI_APP_WEB_CONFIG__: hosted.define.__NIMI_APP_WEB_CONFIG__,
        };
        shellBootstrap = JSON.parse(hosted.define.__NIMI_APP_SHELL_BOOTSTRAP__) as Record<string, unknown>;
    } else {
        shellBootstrap = projectShellBootstrapFromManifest(manifest, {
            carrier: isWebCarrier ? "hosted-web" : "managed-web",
        });
        publicPath = "./";
    }

    const rawIndexHtml = readFileSync(resolve(configDir, "public/index.html"), "utf8");
    const htmlTemplateContent = isServe
        ? injectHeadTagsIntoHtml(rawIndexHtml, buildDevInjectedHeadHtml(shellBootstrap, { includeShellModule: true }))
        : rawIndexHtml;

    const devShellMiddleware = isServe && !isLocalWebDev
        ? createDevShellAssetMiddleware(configDir, undefined, {
            crossOriginIsolation: manifest.cross_origin_isolation === true,
        })
        : null;

    return {
        mode: isProduction ? "production" : "development",
        devtool: isProduction ? false : "source-map",
        entry: {
            main: "./packages/web/src/index.ts",
        },
        experiments: {
            css: true,
        },
        devServer: {
            host: "127.0.0.1",
            port: localWebDevServer ? localWebDevServer.port : 4418,
            ...(localWebInfo
                ? { allowedHosts: [localWebInfo.site.hostname, "127.0.0.1", "localhost"] }
                : { allowedHosts: "all" }),
            headers: isProduction ? {} : { "X-Chili3D-Development": "true" },
            setupMiddlewares: (middlewares: any[], server: any) => {
                if (localWebDevServer) {
                    middlewares.unshift({
                        name: "nimi-local-web-dev",
                        middleware: localWebDevServer.middleware,
                    });
                } else if (devShellMiddleware) {
                    middlewares.unshift({
                        name: "nimi-dev-shell-assets",
                        middleware: devShellMiddleware,
                    });
                }
                if (!isProduction) {
                    server.app?.use("/sw.js", (_request: unknown, response: any) => {
                        response.setHeader("Content-Type", "application/javascript; charset=utf-8");
                        response.end(developmentServiceWorker);
                    });
                }
                middlewares.push({
                    name: "nimi-api-fail-closed-404",
                    middleware: apiNotFoundMiddleware,
                });
                return middlewares;
            },
        },
        module: {
            parser: {
                "css/auto": {
                    namedExports: false,
                    dashedIdents: false,
                },
            },
            rules: [
                {
                    test: /\.css$/,
                    type: "css/auto",
                },
                {
                    test: /\.wasm$/,
                    type: "asset",
                },
                {
                    test: /\.cur$/,
                    type: "asset",
                },
                {
                    test: /\.jpg$/,
                    type: "asset",
                },
                {
                    test: /\.(j|t)s$/,
                    loader: "builtin:swc-loader",
                    options: {
                        jsc: {
                            parser: {
                                syntax: "typescript",
                                decorators: true,
                            },
                            target: "esnext",
                        },
                        collectTypeScriptInfo: {
                            exportedEnum: isProduction,
                        },
                    },
                },
            ],
        },
        resolve: {
            extensions: [".ts", ".js", ".json", ".wasm"],
        },
        plugins: [
            new TsCheckerRspackPlugin(),
            new rspack.CircularDependencyRspackPlugin({
                failOnError: true,
                exclude: /node_modules/,
            }),
            new rspack.CopyRspackPlugin({
                patterns: [
                    {
                        from: resolve(configDir, "public"),
                        globOptions: {
                            ignore: ["**/**/index.html", "**/sw.js", "**/manifest.webmanifest"],
                        },
                    },
                ],
            }),
            new rspack.DefinePlugin({
                __APP_VERSION__: JSON.stringify(packages.version),
                __DOCUMENT_VERSION__: JSON.stringify(packages.documentVersion),
                __IS_PRODUCTION__: JSON.stringify(isProduction),
                __NIMI_APP_SHELL_BOOTSTRAP__: JSON.stringify(shellBootstrap),
                ...webConfigDefine,
            }),
            new rspack.HtmlRspackPlugin({
                templateContent: htmlTemplateContent,
                inject: "body",
            }),
        ],
        optimization: {
            minimizer: [
                new rspack.SwcJsMinimizerRspackPlugin({
                    minimizerOptions: {
                        mangle: {
                            keep_classnames: true,
                            keep_fnames: true,
                        },
                    },
                }),
                new rspack.LightningCssMinimizerRspackPlugin(),
            ],
        },
        output: {
            path: outDir,
            publicPath,
            clean: true,
        },
        watchOptions: {
            ignored: [/[/\\](cpp|dist|dist-web|coverage|docs|types|\.nimi)[/\\]/],
        },
    };
}
