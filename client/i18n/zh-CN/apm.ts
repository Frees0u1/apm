// zh-CN: the APM part. Keys of the prefixes engine., runs. and agents. Empty until its child fills it.
import type { MessageKey } from "../index.ts";
import type { Message } from "../catalogs/en.ts";

const apm: Partial<Record<MessageKey, Message>> = {};

export default apm;
