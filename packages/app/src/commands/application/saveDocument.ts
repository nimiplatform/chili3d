// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    command,
    errorText,
    I18n,
    type I18nKeys,
    type IDocument,
    isNimiManagedStorage,
    PubSub,
} from "@chili3d/core";
import { DocumentTaskCommand } from "./documentTaskCommand";

@command({
    key: "doc.save",
    icon: "icon-save",
    // Saving outranks everything — see `CommandService`: a command refused because another
    // one is running (or because no view is open) is refused silently, which is what made a
    // save click appear to do nothing at all.
    alwaysAvailable: true,
})
export class SaveDocument extends DocumentTaskCommand {
    protected readonly message: I18nKeys = "command.doc.save";

    protected async run(document: IDocument): Promise<void> {
        const storage = document.application.storage;
        const modeBefore = isNimiManagedStorage(storage) ? storage.getStatus().mode : undefined;
        try {
            await document.save();
        } catch (error) {
            PubSub.default.pub(
                "displayError",
                I18n.translate("toast.document.saveFailed{0}", errorText(error)),
            );
            return;
        }
        if (modeBefore === "nimi-pc") {
            PubSub.default.pub("showToast", "toast.document.savedNimi");
        } else if (modeBefore === "guest") {
            PubSub.default.pub("showToast", "toast.document.savedGuest");
        } else {
            PubSub.default.pub("showToast", "toast.document.saved");
        }
    }
}
