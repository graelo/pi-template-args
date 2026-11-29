import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerTemplateHandler } from "./args.js";

export default function (pi: ExtensionAPI): void {
  registerTemplateHandler(pi);
}
