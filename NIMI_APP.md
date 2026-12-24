# Chili3D

Chili3D is a browser-native parametric 3D CAD studio for Nimi Desktop and Hosted Web, powered by OpenCascade (OCCT) WebAssembly and Three.js. Design 2D constrained sketches, build parametric solid bodies with extrude, revolve, loft, sweep, fillet, chamfer, shell, boolean, and offset operations, import and export CAD formats (STEP, IGES, BREP, STL, and `.cd` project files), and collaborate with the built-in AI CAD Copilot directly inside the 3D viewport.

## First steps

1. Click **New** on the Chili3D Home screen to open a fresh 3D CAD document, or click **Open** to import an existing `.cd`, `.step`, `.iges`, `.brep`, or `.stl` file.
2. Start sketching, modeling solids, editing parameters, and exporting files immediately—even before connecting your Nimi PC.
3. To generate or modify 3D geometry with natural language, ask the **AI CAD Copilot** in the right-hand panel (for example, describe a phone stand, enclosure box, or mounting bracket with bolt holes). Invoking AI prompts Nimi Center on demand so you can sign in and select your model.

## Models and configuration

All AI model routing, local/cloud provider choices, and credentials are owned by Nimi Center on your Nimi PC. Chili3D never requests or stores third-party provider API keys.

- **AI CAD Copilot (`cad_assistant`, required for AI):** Drives the built-in 3D CAD assistant (`run_program`, parametric body operations, transform/property/material/variable edits, viewport inspection, and shape explanations). Click the inline model pill in the AI CAD Copilot panel at any time to switch models or open Nimi Center.

## Data handling and storage

- **Local mode (before connecting Nimi):** Saved documents stay inside an isolated browser IndexedDB database (`chili3d-guest`) and are **not** synced to your Nimi PC. You can export `.cd` documents or CAD meshes locally at any time.
- **Connected Nimi PC mode:** Saving a document stores the full serialized CAD document in your Nimi PC Runtime managed storage (`assets`) and maintains a lightweight recents index in Runtime JSON storage.
- **Strict partition isolation:** Local browser projects and authenticated Nimi PC projects are never silently merged. Use **Save to File** / **Open** (`.cd`) whenever you want to copy a project explicitly between local files and Nimi PC.
- **Transient disconnect vs sign-out:** A transient connection drop aborts in-flight AI streams without wiping your open 3D CAD document or local projects. Explicit sign-out, revocation, or account switch immediately clears private in-memory Nimi PC recents caches.

## Known limitations

- **Browser-session execution:** All OpenCascade WASM geometry computations and AI tool calls run inside the active browser tab. Closing or reloading the tab stops any in-flight AI generation; save your document before leaving.
- **Separate Desktop and Web partitions:** Desktop (`managed-web`) and Hosted Web (`web`) use separate Nimi Runtime app storage partitions. Use **Save to File** (`.cd`) or STEP/BREP export to move a project copy between them.
- **Offline edits:** If your Nimi PC disconnects mid-session, saving fails explicitly or stays in isolated guest storage rather than claiming a confirmed Nimi PC save.

## Help and source

- Adapted repository: https://github.com/nimiplatform/chili3d
- Upstream project (AGPL-3.0): https://github.com/xiangechen/chili3d
- Issue tracker and support: [Nimi Issues](https://github.com/nimiplatform/nimi/issues)
