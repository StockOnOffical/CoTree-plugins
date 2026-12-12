import { definePlugin } from "@cotree/plugin-sdk";
import { createHandlers } from "./handlers.js";

export default definePlugin({
  tools: createHandlers()
});
