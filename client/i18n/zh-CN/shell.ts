// zh-CN: the shell part. Keys of the prefixes stats., shell., sidebar., docs., board. and the client kit. keys. Empty until its child fills it.
import type { MessageKey } from "../index.ts";
import type { Message } from "../catalogs/en.ts";

const shell: Partial<Record<MessageKey, Message>> = {};

export default shell;
