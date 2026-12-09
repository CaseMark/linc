import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { createConferTool, getConferConfig } from "../confer.ts";

const conferExtension: ExtensionFactory = (pi) => {
	const config = getConferConfig();
	if (!config) return;
	pi.registerTool(createConferTool(config));
};

export default conferExtension;
