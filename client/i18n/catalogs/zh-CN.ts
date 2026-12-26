// The Simplified Chinese catalog: combines the five part files in client/i18n/zh-CN/.
// Shared `kit.*` messages are merged by client/i18n/catalogs/index.ts.
import type { Catalog } from "../index.ts";
import apm from "../zh-CN/apm.ts";
import forYou from "../zh-CN/for-you.ts";
import settings from "../zh-CN/settings.ts";
import shell from "../zh-CN/shell.ts";
import tasks from "../zh-CN/tasks.ts";

const zhCN: Catalog = {
  meta: { tag: "zh-CN", name: "简体中文" },
  messages: {
    ...settings,
    ...forYou,
    ...tasks,
    ...apm,
    ...shell,
  },
};

export default zhCN;
